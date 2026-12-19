import json
import io
import subprocess
import tempfile
import threading
import unittest
import urllib.request
import urllib.error
from contextlib import redirect_stdout, redirect_stderr
from unittest.mock import MagicMock, patch
from http.server import ThreadingHTTPServer
import server

NCL_RECORD = '''<table>
<tr><td aria-label="書名">書名</td><td>升級專家&nbsp;</td></tr>
<tr><td aria-label="作者">作者</td><td>暗魔師著</td></tr>
<tr><td aria-label="出版機構">出版機構</td><td>先創文化</td></tr>
</table><table>
<tr><td aria-label="ISBN(裝訂方式)">9789862342497 (第9冊：平裝)</td>
<td aria-label="定價">NT$150</td><td aria-label="出版年月">98/03</td></tr>
<tr><td aria-label="封面"><img src="new_page/img/no_cover.png"></td>
<td aria-label="ISBN(裝訂方式)">&nbsp;9789862342503 (第10冊：平裝)</td>
<td aria-label="定價">NT$170</td><td aria-label="出版年月">98/04</td></tr>
</table>'''


class NclTests(unittest.TestCase):
    def test_google_title_search(self):
        with patch.object(server, 'fetch', return_value={'items': [
                {'volumeInfo': {'title': '故事', 'industryIdentifiers': [{'identifier': '986573091X'}]},
                 'saleInfo': {'isEbook': True, 'listPrice': {'amount': 220}}},
                {'volumeInfo': {'title': '故事集'}}]}) as fetch:
            ebook, other = server.search_titles('故事')
        self.assertIn('intitle:故事', urllib.parse.unquote(fetch.call_args.args[0]))
        self.assertEqual((ebook['format'], ebook['isbn'], ebook['price']), ('電子書', '9789865730918', 220))
        self.assertEqual(other['isbn'], '')

    def test_title_search_fallback_keeps_distinct_editions(self):
        opener = MagicMock()
        opener.open.return_value.__enter__.return_value.read.side_effect = [
            b'<a href="main_DisplayRecord.php?Pstart=1">Book</a>',
            NCL_RECORD.replace('第10冊：平裝', '第10冊：EPUB').encode()]
        with patch.object(server, 'fetch', side_effect=OSError()), patch.object(
                server.urllib.request, 'build_opener', return_value=opener):
            books = server.search_titles('升級')
        self.assertEqual([(b['isbn'], b['format'], b['price']) for b in books],
                         [('9789862342497', '實體書', 150), ('9789862342503', '電子書', 170)])

    def test_exact_volume_fields_and_roc_date(self):
        book = server.parse_ncl_record(NCL_RECORD, '9789862342503')
        self.assertEqual(book['title'], '升級專家 第10冊')
        self.assertEqual(book['authors'], '暗魔師著')
        self.assertEqual(book['publisher'], '先創文化')
        self.assertEqual(book['date'], '2009-04')
        self.assertEqual(book['price'], 170)
        self.assertEqual(book['cover'], '')

    def test_does_not_use_nearby_isbn(self):
        self.assertEqual(server.parse_ncl_record(NCL_RECORD, '9789862342510'), {})

    def test_taiwan_book_uses_ncl_before_other_sources(self):
        with patch.object(server, 'lookup_ncl', return_value=server.parse_ncl_record(NCL_RECORD, '9789862342503')), \
                patch.object(server, 'fetch') as fetch:
            book = server.lookup('9789862342503')
        self.assertEqual(book['lookup_status'], 'found')
        self.assertEqual(book['source'], '國家圖書館')
        fetch.assert_not_called()

    def test_ncl_failure_falls_back_to_other_sources(self):
        with patch.object(server, 'lookup_ncl', side_effect=OSError()), \
                patch.object(server, 'fetch', side_effect=[{}, {'ISBN:9789862342503': {'title': 'Fallback'}}]):
            book = server.lookup('9789862342503')
        self.assertEqual(book['title'], 'Fallback')
        self.assertEqual(book['lookup_status'], 'found')
        self.assertEqual(book['warnings'][0]['source'], '國家圖書館')

    def test_session_is_reused_and_result_link_is_followed(self):
        opener = MagicMock()
        search = b'<a href="main_DisplayRecord.php?Pact=init&amp;Pstart=1">Book</a>'
        opener.open.return_value.__enter__.return_value.read.side_effect = [search, NCL_RECORD.encode('utf-8')]
        with patch.object(server.urllib.request, 'build_opener', return_value=opener):
            book = server.lookup_ncl('9789862342503')
        self.assertEqual(book['title'], '升級專家 第10冊')
        self.assertEqual(opener.open.call_count, 2)
        self.assertIn('Pstart=1', opener.open.call_args.args[0].full_url)


class LookupTests(unittest.TestCase):
    def test_google_quota_is_distinct_from_missing_book(self):
        error = urllib.error.HTTPError('https://www.googleapis.com', 429, 'Too Many Requests', {}, None)
        with patch.object(server, 'fetch', side_effect=[error, {}]):
            book = server.lookup('9780140328721')
        self.assertEqual(book['lookup_status'], 'incomplete')
        self.assertEqual(book['warnings'], [{'source': 'Google Books', 'reason': 'quota', 'code': 429}])

    def test_missing_book_with_healthy_sources(self):
        with patch.object(server, 'fetch', side_effect=[{}, {}]):
            book = server.lookup('9780140328721')
        self.assertEqual(book['lookup_status'], 'not_found')
        self.assertEqual(book['warnings'], [])

    def test_google_isbn10_and_isbn13_are_equivalent(self):
        data = {'items': [{'volumeInfo': {'title': 'Matilda', 'industryIdentifiers': [{'identifier': '0140328726'}]}}]}
        with patch.object(server, 'fetch', return_value=data):
            book = server.lookup('9780140328721')
        self.assertEqual(book['title'], 'Matilda')

    def test_google_book(self):
        data = {'items': [{'volumeInfo': {'title': 'Test', 'subtitle': '副標', 'categories': ['教育'], 'description': '親職', 'authors': ['Author'], 'industryIdentifiers': [{'identifier': '9780140328721'}]}, 'saleInfo': {'listPrice': {'amount': 120, 'currencyCode': 'TWD'}}}]}
        with patch.object(server, 'fetch', return_value=data):
            book = server.lookup('9780140328721')
        self.assertEqual(book['title'], 'Test')
        self.assertEqual(book['price'], 120)
        self.assertEqual((book['subtitle'], book['subjects'], book['description']), ('副標', ['教育'], '親職'))

    def test_fallback(self):
        data = {'ISBN:9780140328721': {'title': 'Fallback', 'authors': [{'name': 'Writer'}]}}
        with patch.object(server, 'fetch', side_effect=[OSError(), data]):
            self.assertEqual(server.lookup('9780140328721')['source'], 'Open Library')

    def test_offline(self):
        with patch.object(server, 'fetch', side_effect=OSError()):
            self.assertEqual(server.lookup('9780140328721')['title'], '')

    def test_http(self):
        httpd = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            base = f'http://127.0.0.1:{httpd.server_port}'
            with urllib.request.urlopen(base) as response:
                page = response.read().decode('utf-8')
                self.assertIn('閱讀存摺', page)
                self.assertIn('號碼正確，查詢書籍', page)
            with urllib.request.urlopen(base + '/app.js?v=20261215-6') as response:
                self.assertIn("script.src = '/vendor.js'", response.read().decode('utf-8'))
            with urllib.request.urlopen(base + '/vendor.js') as response:
                self.assertIn(b'ZXingBrowser', response.read())
            with patch.object(server, 'lookup', return_value={'title': 'Test'}):
                with urllib.request.urlopen(base + '/api/book?isbn=9780140328721') as response:
                    self.assertEqual(json.load(response)['title'], 'Test')
                    self.assertEqual(response.headers['Cache-Control'], 'no-store')
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join()

class StartupTests(unittest.TestCase):
    def setUp(self):
        mocked_store = patch.object(server, 'get_store')
        mocked_store.start()
        self.addCleanup(mocked_store.stop)

    def test_explicit_ngrok_domain_is_used_and_remembered(self):
        tunnel = MagicMock()
        tunnel.poll.return_value = None
        with tempfile.TemporaryDirectory() as directory, \
                patch.dict(server.os.environ, {'READING_DATA_DIR': directory, 'NGROK_DOMAIN': ''}), \
                patch.object(server.shutil, 'which', return_value='ngrok.exe'), \
                patch.object(server, 'ThreadingHTTPServer') as factory, \
                patch.object(server.subprocess, 'Popen', return_value=tunnel) as popen, \
                patch.object(server, 'lan_addresses', return_value=[]), \
                redirect_stdout(io.StringIO()):
            factory.return_value.__enter__.return_value.handle_request.side_effect = KeyboardInterrupt
            self.assertEqual(server.main(['--ngrok', '--ngrok-domain', 'https://assigned.ngrok-free.app']), 0)
            self.assertEqual(popen.call_args.args[0][-2:], ['--url', 'https://assigned.ngrok-free.app'])
            popen.reset_mock()
            self.assertEqual(server.main(['--ngrok']), 0)
            self.assertEqual(popen.call_args.args[0][-2:], ['--url', 'https://assigned.ngrok-free.app'])

    def test_ngrok_missing_does_not_start_server(self):
        with patch.object(server.shutil, 'which', return_value=None), \
                patch.object(server, 'ThreadingHTTPServer') as factory, \
                redirect_stderr(io.StringIO()) as output:
            with self.assertRaises(SystemExit) as error:
                server.main(['--ngrok'])
        self.assertEqual(error.exception.code, 2)
        self.assertIn('Install ngrok', output.getvalue())
        factory.assert_not_called()

    def test_ngrok_interrupt_stops_tunnel_and_uses_custom_port(self):
        tunnel = MagicMock()
        tunnel.poll.return_value = None
        with patch.object(server.shutil, 'which', return_value='ngrok.exe'), \
                patch.object(server, 'ThreadingHTTPServer') as factory, \
                patch.object(server.subprocess, 'Popen', return_value=tunnel) as popen, \
                patch.object(server, 'lan_addresses', return_value=[]), \
                redirect_stdout(io.StringIO()):
            factory.return_value.__enter__.return_value.handle_request.side_effect = KeyboardInterrupt
            self.assertEqual(server.main(['--ngrok', '--port', '8080']), 0)
        self.assertIn('http://127.0.0.1:8080', popen.call_args.args[0])
        self.assertEqual(popen.call_args.args[0][0], 'ngrok.exe')
        tunnel.terminate.assert_called_once()
        tunnel.wait.assert_called_once_with(timeout=5)
        factory.return_value.__exit__.assert_called_once()

    def test_ngrok_auth_failure_reports_correct_restart_command(self):
        tunnel = MagicMock()
        tunnel.poll.return_value = 1
        with patch.object(server.shutil, 'which', return_value='ngrok.exe'), \
                patch.object(server, 'ThreadingHTTPServer') as factory, \
                patch.object(server.subprocess, 'Popen', return_value=tunnel) as popen, \
                patch.object(server, 'lan_addresses', return_value=[]), \
                redirect_stdout(io.StringIO()) as output:
            self.assertEqual(server.main(['--ngrok']), 1)
        self.assertEqual(popen.call_args.args[0][0], 'ngrok.exe')
        self.assertIn('restart with: python server.py --ngrok', output.getvalue())
        factory.return_value.__exit__.assert_called_once()

    def test_tunnel_options_are_mutually_exclusive(self):
        with redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as error:
                server.main(['--ngrok', '--mobile'])
        self.assertEqual(error.exception.code, 2)

    def test_mobile_missing_cloudflared_does_not_start_server(self):
        with patch.object(server.shutil, 'which', return_value=None), \
                patch.object(server, 'ThreadingHTTPServer') as factory, \
                redirect_stderr(io.StringIO()) as output:
            with self.assertRaises(SystemExit) as error:
                server.main(['--mobile'])
        self.assertEqual(error.exception.code, 2)
        self.assertIn('winget install', output.getvalue())
        factory.assert_not_called()

    def test_mobile_interrupt_stops_tunnel_and_closes_server(self):
        httpd = MagicMock()
        httpd.handle_request.side_effect = KeyboardInterrupt
        tunnel = MagicMock()
        tunnel.poll.return_value = None
        # An unresponsive tunnel must still be cleaned up on exit.
        tunnel.wait.side_effect = [subprocess.TimeoutExpired('cloudflared', 5), 0]
        with patch.object(server.shutil, 'which', return_value='cloudflared.exe'), \
                patch.object(server, 'ThreadingHTTPServer') as factory, \
                patch.object(server.subprocess, 'Popen', return_value=tunnel) as popen, \
                patch.object(server, 'lan_addresses', return_value=[]), \
                redirect_stdout(io.StringIO()):
            factory.return_value.__enter__.return_value = httpd
            self.assertEqual(server.main(['--mobile', '--port', '8080']), 0)
        self.assertEqual(popen.call_args.args[0][-1], 'http://127.0.0.1:8080')
        factory.assert_called_once_with(('0.0.0.0', 8080), server.Handler)
        tunnel.terminate.assert_called_once()
        tunnel.kill.assert_called_once()
        factory.return_value.__exit__.assert_called_once()

    def test_failed_tunnel_reports_failure_and_closes_server(self):
        tunnel = MagicMock()
        tunnel.poll.return_value = 1
        with patch.object(server.shutil, 'which', return_value='cloudflared.exe'), \
                patch.object(server, 'ThreadingHTTPServer') as factory, \
                patch.object(server.subprocess, 'Popen', return_value=tunnel), \
                patch.object(server, 'lan_addresses', return_value=[]), \
                redirect_stdout(io.StringIO()) as output:
            self.assertEqual(server.main(['--mobile']), 1)
        self.assertIn('HTTPS tunnel stopped', output.getvalue())
        factory.return_value.__exit__.assert_called_once()

    def test_default_mode_uses_port_environment_without_tunnel(self):
        with patch.dict(server.os.environ, {'PORT': '8123'}), \
                patch.object(server, 'ThreadingHTTPServer') as factory, \
                patch.object(server.subprocess, 'Popen') as popen, \
                patch.object(server, 'lan_addresses', return_value=['192.168.1.20']), \
                redirect_stdout(io.StringIO()) as output:
            factory.return_value.__enter__.return_value.handle_request.side_effect = KeyboardInterrupt
            self.assertEqual(server.main([]), 0)
        self.assertIn('http://localhost:8123', output.getvalue())
        self.assertIn('http://192.168.1.20:8123', output.getvalue())
        popen.assert_not_called()


if __name__ == '__main__':
    unittest.main()
