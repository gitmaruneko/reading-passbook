const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const app = fs.readFileSync(__dirname + '/app.js', 'utf8');

function setup({error, scannerMissing = false, getUserMedia, savedRecords = [], initialRemoteRecords = savedRecords, requireAccessCode = false} = {}) {
  const elements = new Map();
  const counts = {trackStops: 0, scannerStops: 0, mediaCalls: 0, fetchCalls: 0};
  const stream = {getTracks: () => [{stop() { counts.trackStops++; }}]};
  let resultCallback;
  let now = 10000;
  const timers = new Map();
  let timerId = 0;
  const storage = new Map([['reading-passbook-v1', JSON.stringify(savedRecords)]]);
  let remote = initialRemoteRecords.map(book => ({...book, revision:book.revision || 1}));
  let authorized = !requireAccessCode, failWrites = false, nextRecordId = 0;
  function element(tag = 'div') {
    return {tagName: tag.toUpperCase(), children: [], attributes: {}, listeners: {},
      value: '', hidden: false, disabled: false, textContent: '', open: false,
      addEventListener(name, handler) { this.listeners[name] = handler; },
      append(...items) { items.forEach(item => { item.parentNode = this; this.children.push(item); }); },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      setAttribute(name, value) { this.attributes[name] = value; },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(item => item !== this); },
      showModal() { this.open = true; }, close() { this.open = false; }, scrollIntoView() {},
      play: async () => {}, focus() {}};
  }
  const document = {
    getElementById(id) {
      if (!elements.has(id)) {
        const item = element();
        item.hidden = ['scanConfirm', 'cameraArea', 'editor', 'cover'].includes(id);
        elements.set(id, item);
      }
      return elements.get(id);
    },
    createElement: element,
    head: {append(script) { script.onerror(); }},
  };
  const context = vm.createContext({document, isSecureContext: true,
    localStorage: {getItem(key) { return storage.get(key); }, setItem(key, value) { storage.set(key, value); }},
    navigator: {mediaDevices: {getUserMedia: getUserMedia || (async () => {
      counts.mediaCalls++; if (error) throw error; return stream;
    })}},
    window: {addEventListener() {}},
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, {fn, ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
    confirm: () => true,
    Date: class extends Date { static now() { return now; } },
    console: {error() {}},
    fetch: async (url, options = {}) => {
      const reply = (value, status = 200) => ({ok: status < 400, status, json: async () => value});
      if (url.startsWith('/api/book?')) {
        counts.fetchCalls++;
        return reply({isbn: url.split('isbn=')[1], title: 'Test book'});
      }
      const value = options.body ? JSON.parse(options.body) : {};
      if (url === '/api/login') { authorized = value.code === 'test-code'; return reply(authorized ? {ok:true} : {error:'存取碼不正確'}, authorized ? 200 : 401); }
      if (!authorized) return reply({error:'請輸入存取碼'}, 401);
      if (url === '/api/records/import') {
        let imported = 0;
        value.records.forEach(book => { if (!remote.some(r => r.id === book.id)) { remote.push({...book, revision:1}); imported++; } });
        return reply({records:remote.map(book => ({...book})), database_id:'test-database', imported});
      }
      if (url === '/api/records' && !options.method) return reply({records:remote.map(book => ({...book})), database_id:'test-database'});
      if (failWrites) return reply({error:'測試連線失敗'}, 503);
      if (options.method === 'POST') {
        const record = {...value, id:'new-' + (++nextRecordId), revision:1}; remote.unshift(record); return reply({record}, 201);
      }
      const id = decodeURIComponent(url.split('/').pop());
      if (options.method === 'PUT') {
        const record = {...value, id, revision:value.revision + 1}; remote = remote.map(r => r.id === id ? record : r); return reply({record});
      }
      if (options.method === 'DELETE') { remote = remote.filter(r => r.id !== id); return reply({ok:true}); }
      return reply({error:'Not found'}, 404);
    },
    ZXingBrowser: scannerMissing ? undefined : {BarcodeFormat: {EAN_13: 7}, BrowserMultiFormatReader: class {
      async decodeFromVideoElement(video, callback) {
        resultCallback = callback;
        return {stop() { counts.scannerStops++; }};
      }
    }},
  });
  vm.runInContext(app, context);
  return {context, counts, stream, get: id => document.getElementById(id), ready:context.libraryReady,
    storedRecords: () => remote,
    legacyData: () => JSON.parse(storage.get('reading-passbook-v1')),
    failWrites() { failWrites = true; },
    fireTimeout(ms = 15000) {
      const entry = [...timers.entries()].find(([, timer]) => timer.ms === ms);
      assert.ok(entry, 'expected a pending timeout');
      timers.delete(entry[0]); entry[1].fn();
    },
    advance(ms) { now += ms; },
    miss: () => resultCallback(undefined),
    scan(value, format = 7, elapsed = 400) {
      now += elapsed;
      resultCallback({getText: () => value, getBarcodeFormat: () => format});
    }};
}

test('permission denial gives permission instructions and resets camera', async () => {
  const ui = setup({error: {name: 'NotAllowedError'}});
  await ui.get('camera').onclick();
  assert.match(ui.get('status').textContent, /相機權限被拒絕/);
  assert.equal(ui.get('camera').disabled, false);
  assert.equal(ui.get('cameraArea').hidden, true);
});

test('busy camera is distinguished from permission denial', async () => {
  const ui = setup({error: {name: 'NotReadableError'}});
  await ui.get('camera').onclick();
  assert.match(ui.get('status').textContent, /占用/);
});

test('local scanner load failure stops the acquired camera and reports its cause', async () => {
  const ui = setup({scannerMissing: true});
  await ui.get('camera').onclick();
  assert.match(ui.get('status').textContent, /掃描工具載入失敗/);
  assert.equal(ui.counts.trackStops, 1);
  assert.equal(ui.get('camera').disabled, false);
});

test('two matching reads automatically stop the camera and query the book', async () => {
  const ui = setup();
  await ui.get('camera').onclick();
  assert.equal(ui.counts.mediaCalls, 1);
  ui.scan('9789862942086');
  assert.equal(ui.get('scanConfirm').hidden, true);
  ui.scan('9789862942086');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.counts.trackStops, 1);
  assert.equal(ui.counts.scannerStops, 1);
  assert.equal(ui.get('isbn').value, '9789862942086');
  assert.equal(ui.get('title').value, 'Test book');
  assert.equal(ui.counts.fetchCalls, 1);
  assert.equal(ui.get('scanConfirm').hidden, true);
});

test('a transient valid but incorrect ISBN does not become the confirmed candidate', async () => {
  const ui = setup();
  await ui.get('camera').onclick();
  ui.scan('9789862342503');
  ui.scan('9789862942086');
  assert.equal(ui.counts.fetchCalls, 0);
  ui.scan('9789862942086');
  assert.equal(ui.get('isbn').value, '9789862942086');
  assert.equal(ui.counts.fetchCalls, 1);
});

test('blurry frames between successful reads no longer prevent completion', async () => {
  const ui = setup();
  await ui.get('camera').onclick();
  ui.scan('9789862942086'); ui.miss(); ui.miss();
  ui.scan('9789862942086');
  assert.equal(ui.counts.fetchCalls, 1);
  assert.equal(ui.get('cameraArea').hidden, true);
});

test('a stale successful read is not combined with a later one', async () => {
  const ui = setup();
  await ui.get('camera').onclick();
  ui.scan('9789862942086');
  ui.advance(2500); ui.scan('9789862942086');
  assert.equal(ui.counts.fetchCalls, 0);
  ui.scan('9789862942086');
  assert.equal(ui.counts.fetchCalls, 1);
});

test('multiple callbacks from the same instant are not sufficient', async () => {
  const ui = setup();
  await ui.get('camera').onclick();
  for (let i = 0; i < 5; i++) ui.scan('9789862942086', 7, 0);
  assert.equal(ui.get('scanConfirm').hidden, true);
  assert.equal(ui.counts.fetchCalls, 0);
  ui.scan('9789862942086', 7, 100);
  assert.equal(ui.counts.fetchCalls, 1);
});

test('other barcode formats and invalid checksums are not accepted as camera ISBNs', async () => {
  const ui = setup();
  await ui.get('camera').onclick();
  for (let i = 0; i < 3; i++) ui.scan('9789862942086', 4);
  for (let i = 0; i < 3; i++) ui.scan('9789862942087');
  assert.equal(ui.get('scanConfirm').hidden, true);
  assert.equal(ui.counts.fetchCalls, 0);
  ui.get('stop').onclick();
});

test('a scan timeout releases the camera instead of leaving it running', async () => {
  const ui = setup();
  await ui.get('camera').onclick();
  ui.advance(15000); ui.fireTimeout();
  assert.equal(ui.get('cameraArea').hidden, true);
  assert.equal(ui.get('camera').disabled, false);
  assert.equal(ui.counts.trackStops, 1);
  assert.equal(ui.counts.scannerStops, 1);
  assert.equal(ui.counts.fetchCalls, 0);
  assert.match(ui.get('status').textContent, /已停止相機/);
});

test('a recent single read at timeout can be corrected and queried manually', async () => {
  const ui = setup();
  await ui.get('camera').onclick();
  ui.advance(14600); ui.scan('9789862342503'); ui.fireTimeout();
  assert.equal(ui.get('scanConfirm').hidden, false);
  assert.equal(ui.counts.fetchCalls, 0);
  assert.equal(ui.get('scannedIsbn').value, '9789862342503');
  ui.get('scannedIsbn').value = '9789862942086';
  await ui.get('confirmScan').onclick();
  assert.equal(ui.get('isbn').value, '9789862942086');
  assert.equal(ui.counts.fetchCalls, 1);
});

test('rescan discards both the displayed ISBN and earlier scan agreement', async () => {
  const ui = setup();
  await ui.get('camera').onclick();
  ui.scan('9789862342503'); ui.fireTimeout();
  await ui.get('rescan').onclick();
  assert.equal(ui.get('scanConfirm').hidden, true);
  ui.scan('9789862342503');
  assert.equal(ui.get('scanConfirm').hidden, true);
  assert.equal(ui.counts.fetchCalls, 0);
  ui.get('stop').onclick();
});

test('stopping while permission is pending closes the late stream', async () => {
  let grant;
  const ui = setup({getUserMedia: () => new Promise(resolve => { grant = resolve; })});
  const starting = ui.get('camera').onclick();
  ui.get('stop').onclick();
  grant(ui.stream);
  await starting;
  assert.equal(ui.counts.trackStops, 1);
  assert.equal(ui.get('video').srcObject, null);
  assert.equal(ui.get('cameraArea').hidden, true);
});

test('HTTP access reports the HTTPS requirement before requesting camera permission', async () => {
  const ui = setup();
  ui.context.isSecureContext = false;
  await ui.get('camera').onclick();
  assert.match(ui.get('status').textContent, /HTTPS/);
  assert.equal(ui.counts.mediaCalls, 0);
});

test('API quota failures are shown separately from a missing book', async () => {
  const ui = setup();
  ui.context.fetch = async () => ({ok: true, json: async () => ({
    isbn: '9789862342503', title: '', lookup_status: 'incomplete',
    warnings: [{source: 'Google Books', reason: 'quota', code: 429}],
  })});
  await vm.runInContext("lookup('9789862342503')", ui.context);
  assert.match(ui.get('status').textContent, /額度已用完/);
  assert.match(ui.get('status').textContent, /429/);
  assert.equal(ui.get('editor').hidden, false);
});

test('the vendored reader can restrict decoding to EAN-13', () => {
  const zxing = require('./vendor.js');
  const reader = new zxing.BrowserMultiFormatReader(new Map());
  reader.possibleFormats = [zxing.BarcodeFormat.EAN_13];
  assert.equal(typeof reader.decodeFromVideoElement, 'function');
  assert.deepEqual([...reader.hints.values()], [[zxing.BarcodeFormat.EAN_13]]);
});

const exampleBook = {id: 'book-1', isbn: '9789862942086', title: '爸爸成為爸爸的一天',
  authors: '長野英子', publisher: '玉山社', date: '2018-08', price: '350', currency: 'TWD',
  reading: '待閱讀', notes: '詳細筆記只在點開後顯示', cover: 'https://example.com/cover.jpg'};
const contentText = element => element.textContent + element.children.map(contentText).join('');

test('book rows show a left thumbnail, title and price while keeping details behind a click', () => {
  const ui = setup({savedRecords: [exampleBook]});
  const row = ui.get('list').children[0];
  const button = row.children[0];
  assert.equal(row.tagName, 'LI');
  assert.equal(button.tagName, 'BUTTON');
  assert.equal(button.children[0].className, 'book-thumb');
  assert.equal(button.children[0].children[1].src, exampleBook.cover);
  assert.match(contentText(row), /爸爸成為爸爸的一天/);
  assert.match(contentText(row), /NT\$ 350/);
  assert.doesNotMatch(contentText(row), /長野英子|詳細筆記/);
  assert.equal(ui.get('bookDialog').open, false);
  button.onclick();
  assert.equal(ui.get('bookDialog').open, true);
  assert.match(contentText(ui.get('bookDetailFields')), /長野英子/);
  assert.match(contentText(ui.get('bookDetailFields')), /詳細筆記只在點開後顯示/);
  ui.get('closeBook').onclick();
  assert.equal(ui.get('bookDialog').open, false);
});

test('missing or failed covers retain a placeholder, and zero prices are displayed', () => {
  const ui = setup({savedRecords: [{...exampleBook, price: '0'}, {...exampleBook, id: 'no-cover', cover: '', price: ''}]});
  const [first, second] = ui.get('list').children;
  const holder = first.children[0].children[0];
  holder.children[1].onerror();
  holder.children[1].onerror();
  assert.equal(holder.children.length, 1);
  assert.equal(holder.children[0].className, 'cover-placeholder');
  assert.match(contentText(first), /NT\$ 0/);
  assert.equal(second.children[0].children[0].children[0].className, 'cover-placeholder');
  assert.match(contentText(second), /價格未填/);
});

test('editing from the detail dialog updates the existing record', async () => {
  const ui = setup({savedRecords: [exampleBook]});
  await ui.ready;
  ui.get('list').children[0].children[0].onclick();
  ui.get('editBook').onclick();
  assert.equal(ui.get('bookDialog').open, false);
  assert.equal(ui.get('editor').hidden, false);
  assert.equal(ui.get('title').value, exampleBook.title);
  ui.get('price').value = '300';
  await ui.get('editor').listeners.submit({preventDefault() {}});
  assert.equal(ui.storedRecords().length, 1);
  assert.equal(ui.storedRecords()[0].id, exampleBook.id);
  assert.equal(ui.storedRecords()[0].price, '300');
  assert.match(contentText(ui.get('list')), /NT\$ 300/);
});

test('deleting from the detail dialog closes it and updates the list', async () => {
  const ui = setup({savedRecords: [exampleBook]});
  await ui.ready;
  ui.get('list').children[0].children[0].onclick();
  await ui.get('deleteBook').onclick();
  assert.equal(ui.get('bookDialog').open, false);
  assert.equal(ui.storedRecords().length, 0);
  assert.match(contentText(ui.get('list')), /還沒有書籍/);
});

test('legacy records migrate into the server without erasing the browser backup', async () => {
  const ui = setup({savedRecords:[{...exampleBook, library:true}], initialRemoteRecords:[]});
  await ui.ready;
  assert.equal(ui.storedRecords().length, 1);
  assert.equal(ui.storedRecords()[0].id, exampleBook.id);
  assert.equal(ui.storedRecords()[0].library, true);
  assert.equal(ui.legacyData().length, 1);
  assert.equal(ui.get('saveBook').disabled, false);
  assert.match(ui.get('connectionStatus').textContent, /已連接/);
});

test('access code is required before library records load and can be entered once', async () => {
  const ui = setup({requireAccessCode:true, initialRemoteRecords:[exampleBook]});
  await ui.ready;
  assert.equal(ui.get('connectionPanel').hidden, false);
  assert.equal(ui.get('saveBook').disabled, true);
  ui.get('accessCode').value = 'test-code';
  await ui.get('connectForm').listeners.submit({preventDefault() {}});
  assert.equal(ui.get('connectionPanel').hidden, true);
  assert.match(contentText(ui.get('list')), /爸爸成為爸爸的一天/);
  assert.equal(ui.get('saveBook').disabled, false);
});

test('failed saves preserve the form and do not change stored records', async () => {
  const ui = setup({savedRecords:[exampleBook]});
  await ui.ready;
  ui.get('list').children[0].children[0].onclick(); ui.get('editBook').onclick();
  ui.get('notes').value = '尚未儲存的內容'; ui.failWrites();
  await ui.get('editor').listeners.submit({preventDefault() {}});
  assert.equal(ui.get('editor').hidden, false);
  assert.equal(ui.get('notes').value, '尚未儲存的內容');
  assert.equal(ui.storedRecords()[0].notes, exampleBook.notes);
  assert.match(ui.get('status').textContent, /尚未儲存/);
});

test('records missing a cover request an ISBN cover automatically', async () => {
  const ui = setup({savedRecords:[{...exampleBook, cover:''}]});
  await ui.ready;
  const holder = ui.get('list').children[0].children[0].children[0];
  assert.equal(holder.children[1].src, '/api/cover?isbn=' + exampleBook.isbn);
});

test('JSON backup import merges phone records without overwriting newer cloud data', async () => {
  const current = {...exampleBook,notes:'較新的雲端筆記'};
  const ui = setup({savedRecords:[],initialRemoteRecords:[current]});
  await ui.ready;
  const backup = {format:'reading-passbook-v2',records:[{...exampleBook,notes:'舊筆記'},{...exampleBook,id:'phone-book'}],covers:[]};
  ui.get('backupFile').files = [{size:1000,text:async () => JSON.stringify(backup)}];
  await ui.get('backupFile').listeners.change();
  assert.equal(ui.storedRecords().length,2);
  assert.equal(ui.storedRecords().find(book => book.id === current.id).notes,current.notes);
  assert.match(ui.get('status').textContent,/備份已匯入/);
  assert.equal(ui.get('importBackup').disabled,false);
  await ui.get('backupFile').listeners.change();
  assert.equal(ui.storedRecords().length,2);
});
