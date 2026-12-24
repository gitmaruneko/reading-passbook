"""Local reading log server. Run with python server.py."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import http.cookiejar
import json
import logging
import functools
import os
import re
import shutil
import socket
import ssl
import secrets
import subprocess
import urllib.request
import urllib.parse
import urllib.error
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from html.parser import HTMLParser
from http.cookies import SimpleCookie
from pathlib import Path
from library_store import LibraryStore, ConflictError, image_type

ROOT = Path(__file__).resolve().parent
os.chdir(ROOT)


@functools.lru_cache(maxsize=1)
def get_store():
    return LibraryStore(os.environ.get('READING_DATA_DIR', ROOT / 'data'))


def cover_image(isbn):
    """Fetch only fixed ISBN-based public image endpoints; cache actual images."""
    isbn = canonical_isbn(isbn)
    store = get_store()
    cached = store.get_cover(isbn)
    if cached:
        return cached
    urls = []
    if isbn.startswith('978'):
        stem = isbn[3:12]
        urls.append(f'https://cdnec.sanmin.com.tw/product_images/{stem[:3]}/{stem}.jpg')
    urls.append(f'https://covers.openlibrary.org/b/isbn/{isbn}-M.jpg?default=false')
    for url in urls:
        try:
            request = urllib.request.Request(url, headers={'User-Agent': 'ReadingPassbook/1.0'})
            with urllib.request.urlopen(request, timeout=6) as response:
                body = response.read(1024 * 1024 + 1)
            mime = image_type(body)
            if mime and 300 < len(body) <= 1024 * 1024:
                store.cache_cover(isbn, mime, body)
                return mime, body
        except urllib.error.HTTPError as error:
            error.close()
        except (OSError, ValueError):
            pass
    return None

def fetch(url, timeout=12):
    req = urllib.request.Request(url, headers={'User-Agent': 'ReadingPassbook/1.0', 'Accept': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as response:
        return json.load(response)


def canonical_isbn(value):
    value = re.sub(r'[\s-]', '', value).upper()
    if re.fullmatch(r'\d{9}[\dX]', value):
        base = '978' + value[:9]
        check = (-sum(int(c) * (1 if i % 2 == 0 else 3) for i, c in enumerate(base))) % 10
        return base + str(check)
    return value


class NclPage(HTMLParser):
    """Read labelled table cells and record links from the public NCL catalogue."""
    def __init__(self, content):
        super().__init__()
        self.rows = []
        self.links = []
        self.row = None
        self.cell = None
        self.feed(content)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'a' and 'href' in attrs:
            self.links.append(attrs['href'])
        elif tag == 'tr':
            self.row = []
        elif tag in ('td', 'th') and self.row is not None:
            self.cell = {'label': attrs.get('aria-label', attrs.get('data-th', '')), 'text': '', 'image': ''}
        elif tag == 'img' and self.cell is not None:
            self.cell['image'] = attrs.get('src', '')

    def handle_data(self, data):
        if self.cell is not None:
            self.cell['text'] += data

    def handle_endtag(self, tag):
        if tag in ('td', 'th') and self.cell is not None:
            self.cell['text'] = ' '.join(self.cell['text'].split())
            self.row.append(self.cell)
            self.cell = None
        elif tag == 'tr' and self.row is not None:
            self.rows.append(self.row)
            self.row = None


def parse_ncl_record(content, isbn):
    page = NclPage(content)
    fields = {}
    editions = []
    for row in page.rows:
        if len(row) == 2 and row[0]['label'] in ('書名', '作者', '出版機構', '副書名', '副標題', '主題', '分類', '主題詞', '建議上架分類', '簡介', '內容簡介'):
            fields[row[0]['label']] = row[1]['text']
    for row in page.rows:
        cells = {cell['label']: cell for cell in row if cell['label']}
        binding = cells.get('ISBN(裝訂方式)', {}).get('text', '')
        identifiers = re.findall(r'97[89][\d-]{10,16}|\d[\d-]{8,12}[\dX]', binding)
        number = next((canonical_isbn(i) for i in identifiers if re.fullmatch(r'97[89]\d{10}', canonical_isbn(i))), '')
        if not number or (isbn and number != canonical_isbn(isbn)):
            continue
        if not fields.get('書名'):
            raise ValueError('NCL record layout changed: title missing')
        volume = re.search(r'第\s*\d+\s*冊', binding)
        title = fields['書名']
        if volume and volume.group() not in title:
            title += ' ' + volume.group()
        date = cells.get('出版年月', {}).get('text', '')
        match = re.fullmatch(r'(\d{2,3})/(\d{1,2})', date)
        if match:
            date = f'{int(match[1]) + 1911}-{int(match[2]):02d}'
        price = re.fullmatch(r'NT\$\s*([\d,]+(?:\.\d+)?)', cells.get('定價', {}).get('text', ''))
        cover = cells.get('封面', {}).get('image', '')
        book = {'subtitle': fields.get('副書名') or fields.get('副標題', ''),
                'subjects': [fields[k] for k in ('主題', '分類', '主題詞', '建議上架分類') if fields.get(k)],
                'description': fields.get('內容簡介') or fields.get('簡介', ''),
                'title': title, 'authors': fields.get('作者', ''),
                'publisher': fields.get('出版機構', ''), 'date': date,
                'price': float(price[1].replace(',', '')) if price else '', 'currency': 'TWD',
                'cover': urllib.parse.urljoin('https://isbn.ncl.edu.tw/NEW_ISBNNet/', cover) if cover and 'no_cover' not in cover else '',
                'source': '國家圖書館',
                'source_url': 'https://isbn.ncl.edu.tw/NEW_ISBNNet/H30_SearchBooks.php?' + urllib.parse.urlencode({'Pact': 'Search', 'Pval': number})}
        if re.search(r'EPUB|PDF|電子書|電子資源', binding, re.I):
            book['format'] = '電子書'
        elif re.search(r'平裝|精裝|線裝|硬頁', binding):
            book['format'] = '實體書'
        if isbn:
            return book
        editions.append(dict(book, isbn=number))
    return {} if isbn else editions


def lookup_ncl(isbn, *, title=False):
    base = 'https://isbn.ncl.edu.tw/NEW_ISBNNet/'
    # NCL uses a legacy certificate chain. Keep trust-chain and hostname checks;
    # only relax Python 3.13+'s optional strict X.509 structural checks for NCL.
    context = ssl.create_default_context()
    context.verify_flags &= ~ssl.VERIFY_X509_STRICT
    opener = urllib.request.build_opener(
        urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
        urllib.request.HTTPSHandler(context=context))

    def read(path):
        url = urllib.parse.urljoin(base, path)
        if urllib.parse.urlparse(url).netloc != 'isbn.ncl.edu.tw':
            raise ValueError('Unexpected NCL record host')
        req = urllib.request.Request(url, headers={'User-Agent': 'ReadingPassbook/1.0'})
        with opener.open(req, timeout=6 if title else 12) as response:
            return response.read().decode('utf-8')

    search = read('H30_SearchBooks.php?' + urllib.parse.urlencode({'Pact': 'Search', 'Pval': isbn if title else canonical_isbn(isbn)}))
    links = list(dict.fromkeys(link for link in NclPage(search).links
                              if urllib.parse.urlparse(link).path == 'main_DisplayRecord.php'))
    if not links and not re.search(r'找到\s*0\s*筆', search):
        raise ValueError('NCL search layout changed')
    if title:
        def details(link):
            try:
                return parse_ncl_record(read(link), None)
            except (OSError, ValueError):
                return []
        with ThreadPoolExecutor(max_workers=5) as pool:
            books = [book for group in pool.map(details, links[:5]) for book in group]
        if links and not books:
            raise ValueError('NCL editions unavailable')
        return books[:20]
    for link in links[:3]:
        book = parse_ncl_record(read(link), isbn)
        if book:
            return book
    return {}


def google_books(query):
    params = {'q': query}
    if os.environ.get('GOOGLE_BOOKS_API_KEY'):
        params['key'] = os.environ['GOOGLE_BOOKS_API_KEY']
    url = 'https://www.googleapis.com/books/v1/volumes?' + urllib.parse.urlencode(params)
    data = fetch(url, timeout=4) if query.startswith('intitle:') else fetch(url)
    return data.get('items', [])


def google_record(item):
    v = item['volumeInfo']
    sale = item.get('saleInfo', {}).get('listPrice', {})
    book = dict(subtitle=v.get('subtitle'), subjects=v.get('categories'),
                description=(v.get('description') or '')[:4000], title=v.get('title', ''),
                authors=', '.join(v.get('authors', [])), publisher=v.get('publisher', ''),
                date=v.get('publishedDate', ''), source='Google Books',
                cover=v.get('imageLinks', {}).get('thumbnail', '').replace('http:', 'https:'),
                price=sale.get('amount', ''), currency=sale.get('currencyCode', 'TWD'))
    if item.get('saleInfo', {}).get('isEbook'):
        book['format'] = '電子書'
    return book


def search_titles(title):
    books = []
    try:
        items = google_books('intitle:' + title)
    except (OSError, ValueError):
        return lookup_ncl(title, title=True)
    for item in items:
        v = item.get('volumeInfo', {})
        if not v.get('title'):
            continue
        book = google_record(item)
        ids = (canonical_isbn(x.get('identifier', '')) for x in v.get('industryIdentifiers', []))
        book['isbn'] = next((i for i in ids if re.fullmatch(r'97[89]\d{10}', i)), '')
        books.append(book)
    return books or lookup_ncl(title, title=True)


def lookup(isbn):
    result = {'isbn': isbn, 'title': '', 'authors': '', 'publisher': '', 'date': '', 'cover': '', 'price': '', 'currency': 'TWD', 'source': '', 'warnings': []}

    def failed(source, error):
        code = getattr(error, 'code', None)
        reason = 'quota' if code == 429 else 'http' if code else 'network' if isinstance(error, OSError) else 'response'
        result['warnings'].append({'source': source, 'reason': reason, 'code': code})
        logging.warning('Book lookup source %s failed: %s%s', source, reason, f' (HTTP {code})' if code else '')
        if isinstance(error, urllib.error.HTTPError):
            error.close()

    if canonical_isbn(isbn).startswith(('978957', '978986', '978626')):
        try:
            result.update(lookup_ncl(isbn))
        except Exception as error:
            failed('國家圖書館', error)
        if result['title']:
            result['cover'] = result['cover'] or '/api/cover?isbn=' + isbn
            result['lookup_status'] = 'found'
            return result
    try:
        for item in google_books('isbn:' + isbn):
            v = item.get('volumeInfo', {})
            if not any(canonical_isbn(x.get('identifier', '')) == canonical_isbn(isbn) for x in v.get('industryIdentifiers', [])):
                continue
            result.update(google_record(item))
            break
    except Exception as error:
        failed('Google Books', error)
    if not result['title']:
        try:
            key = 'ISBN:' + isbn
            data = fetch('https://openlibrary.org/api/books?' + urllib.parse.urlencode({'bibkeys': key, 'jscmd': 'data', 'format': 'json'})).get(key, {})
            if data:
                description = data.get('description') or next(iter(data.get('excerpts') or []), {})
                if isinstance(description, dict):
                    description = description.get('value') or description.get('text', '')
                result.update(subtitle=data.get('subtitle'), description=str(description)[:4000],
                              subjects=[x.get('name') if isinstance(x, dict) else x for x in data.get('subjects') or []])
                result.update(title=data.get('title', ''), authors=', '.join(x.get('name', '') for x in data.get('authors', [])), publisher=', '.join(x.get('name', '') for x in data.get('publishers', [])), date=data.get('publish_date', ''), cover=data.get('cover', {}).get('medium', ''), source='Open Library')
        except Exception as error:
            failed('Open Library', error)
    result['lookup_status'] = 'found' if result['title'] else 'incomplete' if result['warnings'] else 'not_found'
    result['cover'] = result['cover'] or '/api/cover?isbn=' + isbn
    return result

class Handler(SimpleHTTPRequestHandler):
    static_paths = frozenset({
        '/', '/index.html', '/app.js', '/style.css', '/vendor.js',
        '/assets/reading-passbook-logo.webp', '/assets/reading-tree.webp',
    })

    def respond_json(self, value, status=200):
        body = json.dumps(value, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authenticated(self):
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get('Cookie', ''))
            value = cookie['reading_session'].value if 'reading_session' in cookie else ''
            allowed = secrets.compare_digest(value, get_store().access_code)
        except (ValueError, TypeError):
            allowed = False
        if not allowed:
            self.respond_json({'error': '請輸入伺服器顯示的存取碼。'}, 401)
        return allowed

    def read_json(self):
        if self.headers.get_content_type() != 'application/json':
            raise ValueError('請使用 JSON 格式')
        length = int(self.headers.get('Content-Length', '0'))
        if not 0 < length <= 16 * 1024 * 1024:
            raise ValueError('請求內容過大或不完整')
        return json.loads(self.rfile.read(length).decode('utf-8'))

    def do_GET(self):
        path = urllib.parse.urlparse(self.path)
        if path.path == '/api/auth/config':
            self.respond_json({'provider': 'code'})
            return
        if path.path in ('/api/records', '/api/backup'):
            if not self.authenticated():
                return
            store = get_store()
            if path.path == '/api/records':
                self.respond_json({'records': store.list_records(), 'database_id': store.database_id})
            else:
                body = store.snapshot()
                self.send_response(200)
                self.send_header('Content-Type', 'application/vnd.sqlite3')
                self.send_header('Content-Disposition', 'attachment; filename="reading-passbook.sqlite3"')
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
        elif path.path == '/api/cover':
            if not self.authenticated():
                return
            isbn = urllib.parse.parse_qs(path.query).get('isbn', [''])[0]
            if not re.fullmatch(r'(?:97[89]\d{10}|\d{9}[\dX])', isbn):
                self.send_error(400, 'Invalid ISBN')
                return
            cover = cover_image(isbn)
            if not cover:
                self.send_error(404, 'Cover unavailable')
                return
            mime, body = cover
            self.send_response(200)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'private, no-store')
            self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.end_headers()
            self.wfile.write(body)
        elif path.path == '/api/books':
            if not self.authenticated():
                return
            title = urllib.parse.parse_qs(path.query).get('title', [''])[0].strip()
            if not title or len(title) > 160:
                self.respond_json({'error': '請輸入書名（最多 160 字）'}, 400)
                return
            try:
                books = search_titles(title)
            except (OSError, ValueError, TypeError, AttributeError):
                self.respond_json({'error': '書名搜尋暫時無法使用，請稍後再試或手動新增。'}, 503)
                return
            self.respond_json({'books': books})
        elif path.path == '/api/book':
            isbn = urllib.parse.parse_qs(path.query).get('isbn', [''])[0]
            if not re.fullmatch(r'(?:97[89]\d{10}|\d{9}[\dX])', isbn):
                self.send_error(400, 'Invalid ISBN')
                return
            body = json.dumps(lookup(isbn), ensure_ascii=False).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(body)
        elif path.path in self.static_paths:
            super().do_GET()
        else:
            self.send_error(404)

    def do_HEAD(self):
        if urllib.parse.urlparse(self.path).path in self.static_paths:
            super().do_HEAD()
        else:
            self.send_error(404)

    def mutate(self, method):
        path = urllib.parse.urlparse(self.path).path
        try:
            if path == '/api/login' and method == 'POST':
                value = self.read_json()
                code = value.get('code', '') if isinstance(value, dict) else ''
                if not isinstance(code, str) or not secrets.compare_digest(code.encode('utf-8'), get_store().access_code.encode('utf-8')):
                    self.respond_json({'error': '存取碼不正確，請查看電腦終端機。'}, 401)
                    return
                self.send_response(200)
                secure = '; Secure' if self.headers.get('X-Forwarded-Proto', '').lower() == 'https' else ''
                self.send_header('Set-Cookie', f'reading_session={code}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=31536000{secure}')
                self.send_header('Content-Type', 'application/json')
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                self.wfile.write(b'{"ok":true}')
                return
            record_id = path.removeprefix('/api/records/') if path.startswith('/api/records/') else None
            if path not in ('/api/records', '/api/records/import', '/api/covers/import', '/api/tombstones/import') and not record_id:
                self.respond_json({'error': '找不到此功能'}, 404)
                return
            if not self.authenticated():
                return
            value = self.read_json()
            store = get_store()
            if path == '/api/covers/import' and method == 'POST':
                store.import_covers(value.get('covers'))
                self.respond_json({'ok': True})
            elif path == '/api/tombstones/import' and method == 'POST':
                store.import_tombstones(value.get('deleted_records'))
                self.respond_json({'ok': True})
            elif path == '/api/records/import' and method == 'POST':
                imported = store.import_legacy(value.get('records'))
                self.respond_json({'records': store.list_records(), 'database_id': store.database_id, 'imported': imported})
            elif path == '/api/records' and method == 'POST':
                self.respond_json({'record': store.save(value)}, 201)
            elif record_id and method == 'PUT':
                self.respond_json({'record': store.save(value, record_id)})
            elif record_id and method == 'DELETE':
                store.delete(record_id, value.get('revision'))
                self.respond_json({'ok': True})
            else:
                self.respond_json({'error': '不支援的操作'}, 405)
        except ConflictError:
            self.respond_json({'error': '這筆紀錄已在其他裝置更新或刪除。請重新載入紀錄後再編輯。'}, 409)
        except (ValueError, TypeError, AttributeError) as error:
            self.respond_json({'error': str(error)}, 400)
        except Exception:
            logging.exception('Library operation failed')
            self.respond_json({'error': '資料庫操作失敗，請檢查電腦的可用空間並重試。'}, 500)

    def do_POST(self):
        self.mutate('POST')

    def do_PUT(self):
        self.mutate('PUT')

    def do_DELETE(self):
        self.mutate('DELETE')

def lan_addresses():
    try:
        return sorted({item[4][0] for item in socket.getaddrinfo(
            socket.gethostname(), None, socket.AF_INET, socket.SOCK_STREAM
        ) if not item[4][0].startswith('127.')})
    except OSError:
        return []


def main(argv=None):
    parser = argparse.ArgumentParser(description='Reading Passbook web server')
    parser.add_argument('--port', type=int, default=os.environ.get('PORT', '8000'))
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--mobile', action='store_true',
                        help='Create a public temporary HTTPS URL for phone camera access (requires cloudflared)')
    modes.add_argument('--ngrok', action='store_true',
                       help='Use the fixed HTTPS dev domain assigned to your ngrok account')
    parser.add_argument('--ngrok-domain', default=os.environ.get('NGROK_DOMAIN', ''),
                        help='Explicit account-assigned ngrok domain; remembered for future --ngrok starts')
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error('Port must be between 1 and 65535.')
    if args.ngrok_domain and not args.ngrok:
        parser.error('--ngrok-domain requires --ngrok')
    domain_path = Path(os.environ.get('READING_DATA_DIR', ROOT / 'data')) / 'ngrok-domain.txt'
    if args.ngrok:
        if not args.ngrok_domain and domain_path.is_file():
            args.ngrok_domain = domain_path.read_text(encoding='utf-8').strip()
        if args.ngrok_domain:
            url = urllib.parse.urlparse(args.ngrok_domain if '://' in args.ngrok_domain else 'https://' + args.ngrok_domain)
            if (url.scheme != 'https' or url.path not in ('', '/') or url.query or url.fragment
                    or not re.fullmatch(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}', url.netloc)):
                parser.error('Use the HTTPS domain shown in your ngrok account Domains page, without a path.')
            args.ngrok_domain = url.netloc
    cloudflared = shutil.which('cloudflared') if args.mobile else None
    if args.mobile and not cloudflared:
        parser.error('Install cloudflared first: winget install --id Cloudflare.cloudflared --exact')
    ngrok = None
    if args.ngrok:
        ngrok = shutil.which('ngrok')
        if not ngrok:
            parser.error('Install ngrok first: https://ngrok.com/download/windows ; then run: ngrok config add-authtoken YOUR_TOKEN')

    tunnel = None
    try:
        with ThreadingHTTPServer(('0.0.0.0', args.port), Handler) as httpd:
            store = get_store()
            print(f'Reading Passbook: http://localhost:{args.port}', flush=True)
            print(f'Library database: {store.path}', flush=True)
            print(f'Library access code (enter on your phone): {store.access_code}', flush=True)
            for address in lan_addresses():
                print(f'LAN (same Wi-Fi): http://{address}:{args.port}', flush=True)
            print('Phone camera requires HTTPS: --ngrok for a fixed URL, --mobile for a temporary URL.', flush=True)
            restart_command = 'python server.py --ngrok' if args.ngrok else 'python server.py --mobile'
            if args.mobile:
                print('Creating a public temporary HTTPS URL. Open the https://*.trycloudflare.com URL below on your phone.', flush=True)
                print('Keep this terminal open; press Ctrl+C to stop the server and tunnel.', flush=True)
                tunnel = subprocess.Popen([
                    cloudflared, 'tunnel', '--no-autoupdate',
                    '--url', f'http://127.0.0.1:{args.port}',
                ])
            elif args.ngrok:
                print('Starting ngrok with your account dev domain. Open the HTTPS URL in the logs on your phone.', flush=True)
                print('First-time setup: ngrok config add-authtoken YOUR_TOKEN (see README.md).', flush=True)
                print('This URL is public. Keep this terminal open; press Ctrl+C to stop the server and tunnel.', flush=True)
                command = [
                    ngrok, 'http', f'http://127.0.0.1:{args.port}', '--log', 'stdout',
                ]
                if args.ngrok_domain:
                    command.extend(['--url', 'https://' + args.ngrok_domain])
                tunnel = subprocess.Popen(command)
                if args.ngrok_domain:
                    domain_path.parent.mkdir(parents=True, exist_ok=True)
                    domain_path.write_text(args.ngrok_domain, encoding='utf-8')
                    print('Fixed phone URL: https://' + args.ngrok_domain, flush=True)
                else:
                    print('Using the default ngrok account domain. To pin it explicitly, use --ngrok-domain DOMAIN_FROM_YOUR_DASHBOARD.', flush=True)
            httpd.timeout = 0.5
            while True:
                if tunnel is not None and tunnel.poll() is not None:
                    print(f'HTTPS tunnel stopped. Check the tunnel messages above and restart with: {restart_command}', flush=True)
                    return 1
                httpd.handle_request()
    except KeyboardInterrupt:
        print('\nServer stopped.', flush=True)
    except OSError as error:
        print(f'Unable to start server: {error}', flush=True)
        return 1
    finally:
        if tunnel is not None and tunnel.poll() is None:
            tunnel.terminate()
            try:
                tunnel.wait(timeout=5)
            except subprocess.TimeoutExpired:
                tunnel.kill()
                tunnel.wait()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
