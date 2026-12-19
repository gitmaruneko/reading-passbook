"""Persistent personal reading library, independent of browser storage and URLs."""
import base64
import hashlib
import json
import logging
import re
import secrets
import sqlite3
import threading
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone, timedelta
from pathlib import Path


class ConflictError(Exception):
    pass


def timestamp():
    return datetime.now(timezone(timedelta(hours=8)))


def image_type(body):
    if body.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if body.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if body.startswith(b'RIFF') and body[8:12] == b'WEBP':
        return 'image/webp'
    return None


def with_options(value):
    origin = value.get('origin', '圖書館' if value.get('library') is True else '未指定')
    kind = value.get('format', '實體書')
    return dict(value, origin=origin, library=origin == '圖書館', format=kind,
                platform=value.get('platform', '') if kind == '電子書' else '',
                pen=kind == '實體書' and value.get('pen') is True,
                paid=str(value.get('paid', '')).strip())


def validate_record(value, record_id=None):
    if not isinstance(value, dict):
        raise ValueError('Record must be an object')
    record = {}
    for key in ('isbn', 'title', 'authors', 'publisher', 'date', 'price', 'currency', 'reading', 'notes', 'cover', 'source', 'source_url'):
        item = value.get(key, '')
        if not isinstance(item, (str, int, float)) or isinstance(item, bool):
            raise ValueError('Invalid record field: ' + key)
        record[key] = str(item).strip()
        if len(record[key]) > (1400000 if key == 'cover' else 20000):
            raise ValueError('Record field too large: ' + key)
    if record['isbn'] and not re.fullmatch(r'(?:97[89]\d{10}|\d{9}[\dX])', record['isbn']):
        raise ValueError('Invalid ISBN')
    if not record['title']:
        raise ValueError('A book title is required')
    options = with_options(value)
    if (options['origin'] not in ('未指定', '自購', '圖書館', '贈書', '其他')
            or options['format'] not in ('實體書', '電子書')
            or options['platform'] not in ('', 'Kobo', '博客來', 'Google Play 圖書')
            or not re.fullmatch(r'(?:[0-9]{1,10}(?:\.[0-9]{1,2})?)?', options['paid'])):
        raise ValueError('Invalid book options or payment')
    for key in ('library', 'origin', 'format', 'platform', 'pen', 'paid'):
        record[key] = options[key]
    record['currency'] = record['currency'] or 'TWD'
    record['reading'] = record['reading'] or '待閱讀'
    if record['reading'] == '已讀完' and value.get('finishedDate') not in (None, ''):
        finished = value['finishedDate']
        if not isinstance(finished, str) or not re.fullmatch(r'(?!0000)[0-9]{4}(?:-[0-9]{2}-[0-9]{2})?', finished):
            raise ValueError('Invalid completion date')
        if len(finished) > 4:
            datetime.fromisoformat(finished)
        record['finishedDate'] = finished
    category = value.get('category')
    if category is not None and category not in ('', '繪本', '其他書籍'):
        raise ValueError('Invalid book category')
    readers = value.get('readers')
    if readers is not None and (not isinstance(readers, list) or len(readers) > 2 or any(reader not in ('我', '孩子') for reader in readers)):
        raise ValueError('Invalid readers')
    record['category'] = category or ''
    categories = {'adultCategory': ('', '科技', '人文', '生活', '自然', '教育', '社會', '其他'),
                  'childCategory': ('', '故事', '知識', '學習', '其他')}
    for key, choices in categories.items():
        at = key + 'At'
        record[key] = value.get(key, '')
        record[at] = value.get(at, 0)
        if record[key] not in choices or type(record[at]) is not int or not 0 <= record[at] <= 2**53 - 1:
            raise ValueError('Invalid reader category')
    record['readers'] = [reader for reader in ('我', '孩子') if reader in (readers or [])]
    record['id'] = record_id or value.get('id') or str(uuid.uuid4())
    if not isinstance(record['id'], str) or not re.fullmatch(r'[A-Za-z0-9_.:-]{1,100}', record['id']):
        raise ValueError('Invalid record ID')
    cover = record['cover']
    if cover.startswith('data:'):
        match = re.fullmatch(r'data:(image/(?:jpeg|png|webp|\*));base64,([A-Za-z0-9+/=]+)', cover)
        if not match:
            raise ValueError('Unsupported cover image')
        try:
            body = base64.b64decode(match[2], validate=True)
        except ValueError as error:
            raise ValueError('Invalid cover image') from error
        if len(body) > 1024 * 1024:
            raise ValueError('Cover image exceeds 1 MiB')
        mime = image_type(body)
        if not mime or match[1] not in ('image/*', mime):
            raise ValueError('Invalid cover image')
        if match[1] == 'image/*':
            record['cover'] = f'data:{mime};base64,{match[2]}'
    elif cover and not (cover.startswith(('https://', 'http://')) or re.fullmatch(r'/api/cover\?isbn=(?:97[89]\d{10}|\d{9}[\dX])', cover)):
        raise ValueError('Invalid cover URL')
    return record


class LibraryStore:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.path = self.directory / 'reading-passbook.sqlite3'
        self.backup_lock = threading.Lock()
        token_path = self.directory / 'access-code.txt'
        try:
            with token_path.open('x', encoding='utf-8') as output:
                output.write(secrets.token_urlsafe(24))
        except FileExistsError:
            pass
        self.access_code = token_path.read_text(encoding='utf-8').strip()
        if len(self.access_code) < 24:
            raise ValueError('Invalid access-code.txt; restore its original contents')
        with self.connection() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS records (
                    id TEXT PRIMARY KEY, payload TEXT NOT NULL,
                    revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS migrations (digest TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS deleted_records (id TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS covers (isbn TEXT PRIMARY KEY, mime TEXT NOT NULL, body BLOB NOT NULL);
            ''')
            db.execute('INSERT OR IGNORE INTO metadata VALUES (?, ?)', ('database_id', str(uuid.uuid4())))
            self.database_id = db.execute('SELECT value FROM metadata WHERE key=?', ('database_id',)).fetchone()[0]

    @contextmanager
    def connection(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def list_records(self):
        with self.connection() as db:
            rows = db.execute('SELECT payload, revision FROM records ORDER BY created_at DESC, rowid DESC').fetchall()
        return [dict(with_options(json.loads(row['payload'])), revision=row['revision']) for row in rows]

    def save(self, value, record_id=None):
        record = validate_record(value, record_id)
        payload = json.dumps(record, ensure_ascii=False)
        with self.connection() as db:
            if record_id:
                revision = value.get('revision')
                if type(revision) is not int:
                    raise ValueError('A record revision is required')
                omitted = [key for key in ('adultCategory', 'childCategory') if key not in value]
                if omitted or 'format' not in value or 'paid' not in value or 'finishedDate' not in value:
                    row = db.execute('SELECT payload FROM records WHERE id=? AND revision=?', (record_id, revision)).fetchone()
                    if row:
                        previous = json.loads(row['payload'])
                        if 'reading' not in value:
                            record['reading'] = previous.get('reading', record['reading'])
                        if 'finishedDate' not in value and record['reading'] == '已讀完' and previous.get('finishedDate'):
                            record['finishedDate'] = previous['finishedDate']
                        if 'paid' not in value:
                            record['paid'] = previous.get('paid', '')
                        if 'format' not in value:
                            old = with_options(previous)
                            for key in ('format', 'platform', 'pen'):
                                record[key] = old[key]
                            if 'origin' not in value and old['library'] == record['library']:
                                record['origin'] = old['origin']
                        for key in omitted:
                            record[key] = previous.get(key, '')
                            record[key + 'At'] = previous.get(key + 'At', 0)
                        payload = json.dumps(record, ensure_ascii=False)
                changed = db.execute('UPDATE records SET payload=?, revision=revision+1 WHERE id=? AND revision=?',
                                     (payload, record_id, revision)).rowcount
                if not changed:
                    raise ConflictError('Record changed or was deleted on another device')
                revision += 1
            else:
                revision = 1
                try:
                    db.execute('INSERT INTO records VALUES (?, ?, ?, ?)',
                               (record['id'], payload, revision, timestamp().isoformat()))
                except sqlite3.IntegrityError as error:
                    raise ConflictError('Record ID already exists') from error
        self.backup_daily()
        return dict(record, revision=revision)

    def delete(self, record_id, revision):
        if type(revision) is not int:
            raise ValueError('A record revision is required')
        with self.connection() as db:
            if not db.execute('DELETE FROM records WHERE id=? AND revision=?', (record_id, revision)).rowcount:
                raise ConflictError('Record changed or was deleted on another device')
            db.execute('INSERT OR IGNORE INTO deleted_records VALUES (?)', (record_id,))
        self.backup_daily()

    def import_legacy(self, values):
        if not isinstance(values, list) or len(values) > 5000:
            raise ValueError('Invalid legacy records')
        records = [validate_record(value) for value in values]
        digest = hashlib.sha256(json.dumps(records, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        imported = 0
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            if not db.execute('SELECT 1 FROM migrations WHERE digest=?', (digest,)).fetchone():
                # The transaction and migration digest prevent a refresh or URL
                # change from restoring records that were subsequently deleted.
                for record in reversed(records):
                    if db.execute('SELECT 1 FROM deleted_records WHERE id=?', (record['id'],)).fetchone():
                        continue
                    imported += db.execute('INSERT OR IGNORE INTO records VALUES (?, ?, 1, ?)',
                                           (record['id'], json.dumps(record, ensure_ascii=False), timestamp().isoformat())).rowcount
                db.execute('INSERT INTO migrations VALUES (?)', (digest,))
        if imported:
            self.backup_daily()
        return imported

    def get_cover(self, isbn):
        with self.connection() as db:
            row = db.execute('SELECT mime, body FROM covers WHERE isbn=?', (isbn,)).fetchone()
        return (row['mime'], row['body']) if row else None

    def import_tombstones(self, values):
        if not isinstance(values, list) or len(values) > 20:
            raise ValueError('Invalid deleted-record markers')
        ids = [item.get('id', '') for item in values]
        if not all(isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_.:-]{1,100}', value) for value in ids):
            raise ValueError('Invalid deleted-record ID')
        with self.connection() as db:
            for record_id in ids:
                db.execute('INSERT OR IGNORE INTO deleted_records SELECT ? WHERE NOT EXISTS (SELECT 1 FROM records WHERE id=?)', (record_id, record_id))
        self.backup_daily()

    def import_covers(self, values):
        if not isinstance(values, list) or len(values) > 20:
            raise ValueError('Invalid cover list')
        images = []
        for item in values:
            isbn, mime, encoded = item.get('isbn', ''), item.get('mime'), item.get('base64', '')
            if not isinstance(isbn, str) or not re.fullmatch(r'(?:97[89]\d{10}|\d{9}[\dX])', isbn) or not isinstance(encoded, str) or len(encoded) > 1400000:
                raise ValueError('Invalid cover data')
            body = base64.b64decode(encoded, validate=True)
            if not image_type(body) or image_type(body) != mime or len(body) > 1024 * 1024:
                raise ValueError('Invalid cover image')
            images.append((isbn, mime, body))
        with self.connection() as db:
            db.executemany('INSERT OR IGNORE INTO covers VALUES (?,?,?)', images)
        self.backup_daily()

    def cache_cover(self, isbn, mime, body):
        with self.connection() as db:
            db.execute('INSERT OR REPLACE INTO covers VALUES (?, ?, ?)', (isbn, mime, body))
        self.backup_daily()

    def snapshot(self):
        with self.connection() as db:
            target = sqlite3.connect(':memory:')
            try:
                db.backup(target)
                return target.serialize()
            finally:
                target.close()

    def backup_daily(self):
        # Keep one complete, up-to-date snapshot per day, including covers.
        try:
            with self.backup_lock:
                directory = self.directory / 'backups'
                directory.mkdir(exist_ok=True)
                target = directory / (timestamp().strftime('%Y-%m-%d') + '.sqlite3')
                temporary = target.with_suffix('.tmp')
                temporary.write_bytes(self.snapshot())
                temporary.replace(target)
        except (OSError, sqlite3.Error):
            logging.exception('Library saved, but automatic backup failed')
