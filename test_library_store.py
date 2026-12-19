import io
import base64
import json
import sqlite3
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch
from http.server import ThreadingHTTPServer

import server
from library_store import LibraryStore, ConflictError


BOOK = {'id': 'legacy-1', 'isbn': '9789865730918', 'title': '戰爭來的那天',
        'authors': '妮可拉．戴維斯', 'price': '340', 'library': True, 'notes': '閱讀筆記'}


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.store = LibraryStore(self.temporary.name)

    def test_completion_backup_and_old_client(self):
        self.store.import_legacy([dict(BOOK, reading='已讀完', finishedDate='2024-02-29')])
        self.store.save(dict(BOOK, revision=1, title='新書名'), BOOK['id'])
        restored = Path(self.temporary.name) / 'restored'
        restored.mkdir()
        (restored / self.store.path.name).write_bytes(self.store.snapshot())
        book, = LibraryStore(restored).list_records()
        self.assertEqual(book['finishedDate'], '2024-02-29')
        with self.assertRaises(ValueError):
            self.store.save(dict(book, finishedDate='2025-02-29'), book['id'])
        pending = self.store.save(dict(book, reading='尚未讀完'), book['id'])
        self.assertNotIn('finishedDate', pending)

    def test_year_only_and_unknown_dates_round_trip(self):
        self.store.import_legacy([dict(BOOK, reading='已讀完', finishedDate='2021')])
        restored = Path(self.temporary.name) / 'restored'
        restored.mkdir()
        (restored / self.store.path.name).write_bytes(self.store.snapshot())
        book, = LibraryStore(restored).list_records()
        self.assertEqual(book['finishedDate'], '2021')
        for invalid in ('0000', '202', '2024-12', '2024-02-30'):
            with self.assertRaises(ValueError):
                self.store.save(dict(book, finishedDate=invalid), book['id'])
        cleared = self.store.save(dict(book, finishedDate=''), book['id'])
        self.assertEqual(cleared['reading'], '已讀完')
        self.assertNotIn('finishedDate', cleared)

    def test_optional_isbn_restore_and_old_client(self):
        book = self.store.save(dict(title='小說', format='電子書', platform='Kobo', origin='圖書館', pen=True))
        self.assertEqual(book['isbn'], '')
        self.assertTrue(book['library'])
        self.assertFalse(book['pen'])
        other = self.store.save(dict(title='小說', pen=True, origin='自購', paid='199'))
        self.assertNotEqual(book['id'], other['id'])
        self.store.save(dict(title='修訂', library=True, revision=1), book['id'])
        restored = Path(self.temporary.name) / 'restore'
        restored.mkdir()
        (restored / self.store.path.name).write_bytes(self.store.snapshot())
        purchase, loan = LibraryStore(restored).list_records()
        self.assertEqual((loan['format'], loan['origin'], loan['platform']), ('電子書', '圖書館', 'Kobo'))
        self.assertEqual((purchase['paid'], purchase['pen']), ('199', True))
        for invalid in (dict(title=' '), dict(title='書', format='x'), dict(title='書', origin='自購', paid='-1')):
            with self.assertRaises(ValueError):
                self.store.save(invalid)

    def test_existing_payload_gets_defaults_without_rewrite(self):
        with self.store.connection() as db:
            for i in range(2):
                raw = dict(BOOK, id=str(i), library=bool(i))
                db.execute('INSERT INTO records VALUES (?,?,3,?)', (str(i), json.dumps(raw), str(i)))
        loan, unknown = self.store.list_records()
        self.assertEqual((loan['origin'], unknown['origin']), ('圖書館', '未指定'))
        self.assertEqual((unknown['revision'], unknown['format'], unknown['pen']), (3, '實體書', False))
        self.assertEqual(loan['notes'], BOOK['notes'])

    def test_reader_categories_survive_import_legacy_edit_and_backup(self):
        self.store.import_legacy([dict(BOOK, adultCategory='教育', childCategory='學習', adultCategoryAt=456)])
        self.store.save(dict(BOOK, revision=1), BOOK['id'])
        with sqlite3.connect(':memory:') as backup:
            backup.deserialize(self.store.snapshot())
            record = json.loads(backup.execute('SELECT payload FROM records').fetchone()[0])
        self.assertEqual((record['adultCategory'], record['childCategory'], record['adultCategoryAt']), ('教育', '學習', 456))
        for change in ({'childCategory': '教育'}, {'adultCategory': '故事'}):
            with self.assertRaises(ValueError):
                self.store.save(dict(BOOK, **change))

    def test_category_and_readers_persist_with_legacy_defaults(self):
        saved = self.store.save(dict(BOOK, category='繪本', readers=['孩子', '我']))
        reopened = LibraryStore(self.temporary.name)
        record = reopened.list_records()[0]
        self.assertEqual(record['category'], '繪本')
        self.assertEqual(record['readers'], ['我', '孩子'])
        self.store.import_legacy([dict(BOOK, id='old-book')])
        legacy = next(book for book in self.store.list_records() if book['id'] == 'old-book')
        self.assertEqual(legacy['category'], '')
        self.assertEqual(legacy['readers'], [])
        for change in ({'category': '未知分類'}, {'readers': '孩子'}, {'readers': ['別人']}):
            with self.assertRaises(ValueError):
                self.store.save(dict(BOOK, **change))

    def test_records_access_code_and_database_identity_survive_restart(self):
        self.store.save(BOOK)
        reopened = LibraryStore(self.temporary.name)
        self.assertEqual(reopened.access_code, self.store.access_code)
        self.assertEqual(reopened.database_id, self.store.database_id)
        self.assertEqual(reopened.list_records()[0]['title'], BOOK['title'])
        self.assertTrue(reopened.list_records()[0]['library'])

    def test_stale_updates_and_deletes_do_not_overwrite_changes(self):
        old = self.store.save(BOOK)
        updated = self.store.save(dict(old, notes='另一部手機的更新'), old['id'])
        with self.assertRaises(ConflictError):
            self.store.save(dict(old, notes='過期表單'), old['id'])
        with self.assertRaises(ConflictError):
            self.store.delete(old['id'], old['revision'])
        self.assertEqual(self.store.list_records()[0]['notes'], updated['notes'])

    def test_import_is_idempotent_and_does_not_overwrite_or_restore_deleted_records(self):
        self.assertEqual(self.store.import_legacy([BOOK]), 1)
        old = self.store.list_records()[0]
        saved = self.store.save(dict(old, notes='新筆記'), old['id'])
        self.assertEqual(self.store.import_legacy([BOOK]), 0)
        self.assertEqual(self.store.list_records()[0]['notes'], '新筆記')
        self.store.delete(saved['id'], saved['revision'])
        self.assertEqual(self.store.import_legacy([BOOK]), 0)
        self.assertEqual(self.store.import_legacy([dict(BOOK, notes='來自另一個網址')]), 0)
        self.assertEqual(self.store.list_records(), [])

    def test_invalid_import_does_not_partially_write_records(self):
        with self.assertRaises(ValueError):
            self.store.import_legacy([BOOK, dict(BOOK, id='other', title='')])
        self.assertEqual(self.store.list_records(), [])

    def test_backup_contains_records_and_cached_images(self):
        self.store.save(BOOK)
        self.store.cache_cover(BOOK['isbn'], 'image/jpeg', b'\xff\xd8\xff' + b'x' * 400)
        snapshot = self.store.snapshot()
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.deserialize(snapshot)
        self.assertEqual(db.execute('SELECT count(*) FROM records').fetchone()[0], 1)
        self.assertEqual(db.execute('SELECT count(*) FROM covers').fetchone()[0], 1)
        self.assertEqual(db.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
        self.assertEqual(len(list((Path(self.temporary.name) / 'backups').glob('*.sqlite3'))), 1)

    def test_manual_cover_is_saved_inside_the_database(self):
        cover = 'data:image/jpeg;base64,' + base64.b64encode(b'\xff\xd8\xff' + b'x' * 400).decode()
        self.store.save(dict(BOOK, cover=cover))
        reopened = LibraryStore(self.temporary.name)
        self.assertEqual(reopened.list_records()[0]['cover'], cover)

    def test_ncl_wildcard_cover_is_saved_with_its_detected_type(self):
        jpeg = base64.b64encode(b'\xff\xd8\xff\xe0').decode()
        self.store.save(dict(BOOK, cover='data:image/*;base64,' + jpeg))
        self.assertEqual(self.store.list_records()[0]['cover'], 'data:image/jpeg;base64,' + jpeg)

    def test_svg_and_mislabeled_image_uploads_are_rejected(self):
        for cover in ('data:image/svg+xml;base64,PHN2Zz4=', 'data:image/jpeg;base64,PGh0bWw+',
                      'data:image/*;base64,PHN2Zz4=', 'data:image/png;base64,/9j/4A=='):
            with self.assertRaises(ValueError):
                self.store.save(dict(BOOK, cover=cover))
        self.assertEqual(self.store.list_records(), [])


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.store = LibraryStore(self.temporary.name)
        mocked_store = patch.object(server, 'get_store', return_value=self.store)
        mocked_store.start()
        self.addCleanup(mocked_store.stop)
        self.httpd = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.close_server)
        self.base = f'http://127.0.0.1:{self.httpd.server_port}'
        self.cookie = ''

    def close_server(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join()

    def request(self, path, method='GET', value=None, raw=False):
        headers = {'Cookie': self.cookie}
        data = None
        if value is not None:
            headers['Content-Type'] = 'application/json'
            data = json.dumps(value).encode('utf-8')
        request = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        with urllib.request.urlopen(request) as response:
            cookie = response.headers.get('Set-Cookie')
            if cookie:
                self.cookie = cookie.split(';')[0]
                self.assertIn('HttpOnly', cookie)
                self.assertIn('SameSite=Strict', cookie)
            return response.read() if raw else json.load(response)

    def login(self):
        self.request('/api/login', 'POST', {'code': self.store.access_code})

    def test_personal_records_and_backups_require_access_code(self):
        for path in ('/api/records', '/api/backup', '/api/cover?isbn=' + BOOK['isbn']):
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.request(path)
            self.assertEqual(error.exception.code, 401)
            error.exception.close()
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request('/api/login', 'POST', {'code': '錯誤存取碼'})
        self.assertEqual(error.exception.code, 401)
        error.exception.close()

    def test_crud_migration_and_backup_end_to_end(self):
        self.login()
        self.assertEqual(self.request('/api/records')['records'], [])
        self.assertEqual(self.request('/api/records/import', 'POST', {'records': [BOOK]})['imported'], 1)
        book = self.request('/api/records')['records'][0]
        updated = self.request('/api/records/' + book['id'], 'PUT', dict(book, notes='已修改'))['record']
        self.assertEqual(updated['revision'], 2)
        self.assertEqual(updated['notes'], '已修改')
        new = self.request('/api/records', 'POST', dict(BOOK, id='new-record'))['record']
        self.assertTrue(new['library'])
        self.assertTrue(self.request('/api/backup', raw=True).startswith(b'SQLite format 3'))
        self.request('/api/records/' + book['id'], 'DELETE', {'revision': updated['revision']})
        self.assertEqual(len(self.request('/api/records')['records']), 1)

    def test_database_and_code_files_are_never_served(self):
        for path in ('/data/reading-passbook.sqlite3', '/data/access-code.txt'):
            for method in ('GET', 'HEAD'):
                with self.assertRaises(urllib.error.HTTPError) as error:
                    self.request(path, method)
                self.assertEqual(error.exception.code, 404)
                error.exception.close()

    def test_cover_is_cached_and_served_as_image(self):
        body = b'\xff\xd8\xff' + b'x' * 400
        response = io.BytesIO(body)
        with patch.object(server.urllib.request, 'urlopen', return_value=response):
            cover = server.cover_image(BOOK['isbn'])
        self.assertEqual(cover, ('image/jpeg', body))
        with patch.object(server.urllib.request, 'urlopen', side_effect=AssertionError('cache should be used')):
            self.assertEqual(server.cover_image(BOOK['isbn']), cover)
        path = '/api/cover?isbn=' + BOOK['isbn']
        with patch.object(server, 'cover_image') as lookup:
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.request(path)
            self.assertEqual(error.exception.code, 401)
            error.exception.close()
            lookup.assert_not_called()
        self.login()
        request = urllib.request.Request(self.base + path, headers={'Cookie': self.cookie})
        with urllib.request.urlopen(request) as result:
            self.assertEqual(result.headers['Cache-Control'], 'private, no-store')
            self.assertEqual(result.headers['Cross-Origin-Resource-Policy'], 'same-origin')
            self.assertEqual(result.read(), body)

