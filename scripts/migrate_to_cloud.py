"""Copy a local library to Workers without deleting or modifying the source."""
import argparse
import base64
import http.cookiejar
import json
import sqlite3
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load_library(path):
    if not path.is_file():
        raise ValueError('Source file does not exist')
    if path.suffix.lower() == '.json':
        data = json.loads(path.read_text(encoding='utf-8-sig'))
        if not isinstance(data, dict) or not isinstance(data.get('records'), list):
            raise ValueError('Invalid JSON backup')
        return data
    db = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)
    try:
        books = [dict(json.loads(payload), revision=revision) for payload, revision in db.execute('SELECT payload,revision FROM records ORDER BY created_at DESC,rowid DESC')]
        covers = [{'isbn': isbn, 'mime': mime, 'base64': base64.b64encode(body).decode()} for isbn, mime, body in db.execute('SELECT isbn,mime,body FROM covers')]
        deleted = [{'id': row[0]} for row in db.execute('SELECT id FROM deleted_records')]
        return {'format': 'reading-passbook-v2', 'records': books, 'covers': covers, 'deleted_records': deleted}
    finally:
        db.close()


def batches(items):
    batch, size = [], 0
    for item in items:
        encoded_size = len(json.dumps(item, ensure_ascii=False).encode('utf-8'))
        if batch and (len(batch) >= 20 or size + encoded_size > 8 * 1024 * 1024):
            yield batch
            batch, size = [], 0
        batch.append(item)
        size += encoded_size
    if batch:
        yield batch


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def migrate(destination, data, code):
    parsed = urllib.parse.urlparse(destination)
    if (parsed.scheme != 'https' and not (parsed.scheme == 'http' and parsed.hostname in ('localhost', '127.0.0.1'))
            or parsed.username or parsed.password or parsed.path not in ('', '/') or parsed.query or parsed.fragment):
        raise ValueError('Use the HTTPS website origin, without a path or credentials')
    origin = destination.rstrip('/')
    opener = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def post(path, value):
        body = json.dumps(value, ensure_ascii=False).encode('utf-8')
        request = urllib.request.Request(origin + path, data=body, headers={
            'Content-Type': 'application/json', 'User-Agent': 'ReadingPassbookMigration/1.0'}, method='POST')
        with opener.open(request, timeout=60) as response:
            return json.load(response)

    post('/api/login', {'code': code})
    imported = 0
    # Seed tombstones before copying records so deleted legacy IDs stay deleted.
    for batch in batches(data.get('deleted_records', [])):
        post('/api/tombstones/import', {'deleted_records': batch})
    for batch in batches(data['records']):
        imported += post('/api/records/import', {'records': batch})['imported']
    for batch in batches(data.get('covers', [])):
        post('/api/covers/import', {'covers': batch})
    return imported


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('destination', nargs='?', help='https://your-worker.your-account.workers.dev')
    parser.add_argument('--source', type=Path, default=ROOT / 'data' / 'reading-passbook.sqlite3')
    parser.add_argument('--access-code-file', type=Path, default=ROOT / 'data' / 'access-code.txt')
    parser.add_argument('--export', type=Path, help='Export a complete JSON backup instead of uploading')
    args = parser.parse_args()
    data = load_library(args.source)
    if args.export:
        with args.export.open('x', encoding='utf-8') as output:
            json.dump(data, output, ensure_ascii=False)
        print(f'Exported {len(data["records"])} records and {len(data.get("covers", []))} covers.')
    elif args.destination:
        imported = migrate(args.destination, data, args.access_code_file.read_text(encoding='utf-8').strip())
        print(f'Imported {imported} records; source files were kept unchanged.')
    else:
        parser.error('Specify a destination URL or --export FILE')


if __name__ == '__main__':
    main()
