const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const app = fs.readFileSync(__dirname + '/app.js', 'utf8');

function categoryBoxes(ui,key) {
  return ui.get(key).children.map(label => label.children[0]);
}
function checkedCategory(ui,key) {
  const selected = categoryBoxes(ui,key).filter(box => box.checked);
  assert.ok(selected.length <= 1);
  return selected[0]?.value || '';
}
function toggleCategory(ui,key,name) {
  const box = categoryBoxes(ui,key).find(box => box.value === name);
  assert.equal(box.type,'checkbox');
  box.checked = !box.checked;
  box.listeners.change();
}

function setup({betaSetup, error, scannerMissing = false, getUserMedia, savedRecords = [], initialRemoteRecords = savedRecords, requireAccessCode = false, googleAuth = false, googleScriptMissing = false} = {}) {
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
      removeAttribute(name) { delete this.attributes[name]; delete this[name]; },
      reset() {}, prepend(item) { this.children.unshift(item); }, after() {},
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(item => item !== this); },
      showModal() { this.open = true; }, close() { this.open = false; }, scrollIntoView() {},
      play: async () => {}, focus() { document.activeElement = this; },
      getBoundingClientRect() { return {top:this.top ?? 0}; }};
  }
  const document = {
    getElementById(id) {
      if (!elements.has(id)) {
        const item = element();
        item.hidden = ['scanConfirm', 'cameraArea', 'editor', 'cover', 'entryPanel'].includes(id);
        elements.set(id, item);
      }
      return elements.get(id);
    },
    createElement: element,
    head: {append(script) { script.onerror(); }},
  };
  const context = vm.createContext({document, isSecureContext: true, AbortController,
    localStorage: {getItem(key) { return storage.get(key); }, setItem(key, value) { storage.set(key, value); }},
    navigator: {mediaDevices: {getUserMedia: getUserMedia || (async () => {
      counts.mediaCalls++; if (error) throw error; return stream;
    })}},
    window: {addEventListener() {},scrollBy(x,y) { this.deltaY = y; },google:googleScriptMissing ? undefined : {accounts:{id:{
      initialize(options) { context.googleOptions = options; },
      renderButton() {}, disableAutoSelect() {},
    }}}},
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, {fn, ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
    confirm: () => true,
    Date: class extends Date { static now() { return now; } },
    console: {error() {}},
    fetch: async (url, options = {}) => {
      const reply = (value, status = 200) => ({ok: status < 400, status, json: async () => value});
      if (url === '/api/auth/config') return reply({provider:googleAuth ? 'google' : 'code'});
      if (url === '/api/auth/google/challenge') return reply({client_id:'test.apps.googleusercontent.com',nonce:'test-nonce'});
      if (url === '/api/login/google') {
        authorized = JSON.parse(options.body).credential === 'valid-google-token';
        return reply(authorized ? {ok:true} : {error:'這個 Google 帳號沒有權限'},authorized ? 200 : 403);
      }
      if (url === '/api/logout') { authorized = false; return reply({ok:true}); }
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
  if (betaSetup) {
    context.crypto = require('node:crypto');
    context.window.passbookBeta = betaSetup(context.window,document);
  }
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

test('a newer scan aborts the previous request and ignores its late response', async () => {
  const ui = setup();
  await ui.ready;
  const requests = [];
  ui.context.fetch = (url,options) => new Promise(resolve => requests.push({url,options,resolve}));
  const first = vm.runInContext("lookup('9789862342503')",ui.context);
  const second = vm.runInContext("lookup('9789862942086')",ui.context);
  assert.equal(requests[0].options.signal.aborted,true);
  requests[1].resolve({ok:true,json:async () => ({isbn:'9789862942086',title:'新掃描的書'})});
  await second;
  requests[0].resolve({ok:true,json:async () => ({isbn:'9789862342503',title:'舊查詢'})});
  await first;
  assert.equal(ui.get('title').value,'新掃描的書');
});

test('a stalled lookup times out and still permits manual entry', async () => {
  const ui = setup();
  await ui.ready;
  ui.context.fetch = (url,{signal}) => new Promise((resolve,reject) => signal.addEventListener('abort',() => reject(new Error('aborted'))));
  const pending = vm.runInContext("lookup('9789862342503')",ui.context);
  ui.fireTimeout(15000);
  await pending;
  assert.match(ui.get('status').textContent,/查詢逾時/);
  assert.equal(ui.get('editor').hidden,false);
});

test('source timeouts and parser failures have specific messages', async () => {
  const ui = setup();
  await ui.ready;
  ui.context.fetch = async () => ({ok:true,json:async () => ({isbn:'9789862342503',lookup_status:'incomplete',
    warnings:[{source:'國家圖書館',reason:'timeout'},{source:'三民網路書店',reason:'response'}]})});
  await vm.runInContext("lookup('9789862342503')",ui.context);
  assert.match(ui.get('status').textContent,/國家圖書館連線逾時/);
  assert.match(ui.get('status').textContent,/三民網路書店資料格式異常/);
  assert.doesNotMatch(ui.get('status').textContent,/暫時無法連線/);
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

test('public demo scans, saves and exports sample data without accessing Google, camera or the Worker',async () => {
  const {createDemo} = await import('./beta/demo.mjs');
  let download, csv;
  const ui = setup({betaSetup(window,document) {
    const createElement = document.createElement;
    document.createElement = tag => {
      const element = createElement(tag);
      if (tag === 'a') element.click = () => { download = element.download; };
      return element;
    };
    return createDemo(window,document);
  }});
  ui.context.Blob = Blob;
  ui.context.URL = {createObjectURL(blob) { csv = blob; return 'blob:demo'; }};
  await ui.ready;
  const get = ui.get;
  assert.equal(get('count').textContent,2);
  assert.equal(get('priceTotal').textContent,'NT$ 590');
  assert.equal(get('childLedger').hidden,true);
  assert.doesNotMatch(contentText(get('list')),/小王子/);
  get('readingSettings').onclick();
  assert.equal(get('readingSettingsHeading').textContent,'開啟親子模式？');
  assert.equal(get('saveReadingSettings').textContent,'開啟親子模式');
  get('cancelReadingSettings').onclick();
  assert.equal(get('readingSettingsDialog').open,false);
  assert.equal(get('readingSettings').attributes['aria-checked'],'false');
  assert.equal(get('count').textContent,2);
  get('readingSettings').onclick();
  await get('saveReadingSettings').onclick();
  assert.equal(get('count').textContent,3);
  assert.equal(get('annualCount').textContent,'2026 年讀完 2 冊 · 書單');
  assert.match(contentText(get('annualList')),/湖濱散記.*小王子/);
  assert.doesNotMatch(contentText(get('annualList')),/祕密花園/);
  assert.equal(get('priceTotal').textContent,'NT$ 870');
  assert.equal(get('myPriceTotal').textContent,'NT$ 590');
  assert.equal(get('childPriceTotal').textContent,'NT$ 520');
  get('readingSettings').onclick();
  assert.equal(get('readingSettingsHeading').textContent,'關閉親子模式？');
  assert.match(get('readingSettingsDescription').textContent,/孩子的紀錄會保留/);
  await get('saveReadingSettings').onclick();
  assert.equal(get('count').textContent,2);
  await get('addBook').onclick();
  await get('camera').onclick();
  assert.equal(get('title').value,'窗邊的自然課');
  get('readerMe').checked = true;
  await get('editor').listeners.submit({preventDefault(){},submitter:get('saveBook')});
  get('openBookshelf').onclick();
  assert.match(contentText(get('shelfList')),/窗邊的自然課/);
  get('export').onclick();
  assert.equal(download,'reading-passbook-demo.csv');
  assert.match(await csv.text(),/窗邊的自然課/);
  assert.match(await csv.text(),/小王子/);
  assert.equal(ui.counts.fetchCalls,0);
  assert.equal(ui.counts.mediaCalls,0);
  const fresh = setup({betaSetup:createDemo});
  await fresh.ready;
  assert.equal(fresh.get('count').textContent,2);
  assert.equal(fresh.get('childLedger').hidden,true);
});

test('public app shows the browser message for social user agents and warns before deleting',async () => {
  const {createBeta} = await import('./beta/session.mjs');
  let authorize, confirmations = [], removed = 0;
  const ui = setup({betaSetup(window,document) {
    window.navigator = {userAgent:'Mozilla/5.0 Mobile [FBAN/FBIOS;FBAV/500.0]'};
    window.location = {hostname:'reading-passbook-public.yubanstudio.workers.dev'};
    document.querySelector = () => ({content:'beta.apps.googleusercontent.com'});
    window.google.accounts.oauth2 = {
      initTokenClient({callback}) { authorize = callback; return {requestAccessToken(){}}; },
      hasGrantedAllScopes:() => true
    };
    return createBeta(window,document,() => ({open:async () => [exampleBook],remove:async () => { removed++; }}));
  }});
  const get = ui.get;
  await ui.ready;
  assert.equal(get('browserNotice').hidden,false);
  assert.equal(get('browserHelp').hidden,true);
  assert.equal(get('oauthDomain').textContent,'yubanstudio.workers.dev');
  await get('retryGoogle').onclick();
  await authorize({access_token:'test',expires_in:3600});
  vm.runInContext("openBook('book-1')",ui.context);
  ui.context.confirm = message => {
    confirmations.push(message);
    return confirmations.length === 2;
  };
  await get('deleteBook').onclick();
  assert.match(confirmations[0],/舊紀錄和筆記仍會留在 Google 試算表；有檢視權的人仍可看到/);
  assert.match(confirmations[0],/封面也會保留在 Google Drive/);
  assert.equal(removed,0);
  assert.equal(get('count').textContent,1);
  await get('deleteBook').onclick();
  assert.equal(removed,1);
  assert.equal(get('count').textContent,0);

  const safari = setup({betaSetup(window,document) {
    window.navigator = {userAgent:'Mozilla/5.0 Mobile Safari/604.1'};
    return createBeta(window,document);
  }});
  await safari.ready;
  assert.equal(safari.get('browserNotice').hidden,true);
  assert.equal(safari.get('browserHelp').hidden,false);
});

test('beta consent, scan/save retry, logout, late refresh and switch account',async () => {
  const {createBeta} = await import('./beta/session.mjs');
  const accounts = {A:[exampleBook],B:[]};
  const attempts = [];
  let options,finishRefresh,closed = false;
  const ui = setup({savedRecords:[exampleBook],betaSetup(window,document) {
    document.querySelector = () => ({content:'beta.apps.googleusercontent.com'});
    window.google.accounts.oauth2 = {
      initTokenClient(config) { options = config; return {requestAccessToken(){}}; },
      hasGrantedAllScopes:() => true
    };
    return createBeta(window,document,account => ({
      open:async () => [...accounts[account]],
      save:async book => {
        attempts.push(book.id);
        if (attempts.length === 1) throw Error('中斷');
        return {...book,revision:1};
      },
      load:() => new Promise(resolve => { finishRefresh = () => resolve(accounts[account]); }),
      close() { closed = true; }
    }));
  }});
  await ui.ready;
  const get = ui.get;
  const connect = async account => {
    await get('retryGoogle').onclick();
    assert.equal(options.scope,'https://www.googleapis.com/auth/drive.file');
    assert.equal(options.include_granted_scopes,false);
    await options.callback({access_token:account,expires_in:3600});
  };
  await get('retryGoogle').onclick();
  options.error_callback({type:'popup_closed'});
  assert.match(get('connectionStatus').textContent,/取消/);
  await connect('A');
  assert.match(contentText(get('list')),/爸爸/);
  vm.runInContext("openBook('book-1')",ui.context);
  assert.equal(get('cover').src,exampleBook.cover);
  get('closeBook').onclick();
  const pending = get('refreshRecords').onclick();
  get('logout').onclick();
  assert.equal(closed,true);
  assert.equal(get('cover').src,undefined);
  assert.equal(get('bookDialog').open,false);
  await connect('B');
  finishRefresh();
  await pending;
  assert.equal(get('count').textContent,0);
  assert.doesNotMatch(contentText(get('list')),/爸爸/);
  await get('addBook').onclick();
  ui.scan('9789862342503');
  await ui.scan('9789862342503');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(get('title').value,'Test book');
  const save = () => get('editor').listeners.submit({preventDefault(){},submitter:get('saveBook')});
  await Promise.all([save(),save()]);
  assert.equal(attempts.length,1);
  await save();
  assert.equal(attempts[0],attempts[1]);
  assert.equal(get('count').textContent,1);
});

test('backfill keeps unknown dates within a batch and counts only the specified year',async () => {
  const ui = setup();
  await ui.ready;
  const get = ui.get;
  const save = submitter => get('editor').listeners.submit({preventDefault(){},submitter});
  await vm.runInContext("lookup('9789862342503')",ui.context);
  const today = get('finishedDate').value;
  get('unknownDate').checked = true;
  get('unknownDate').onchange();
  assert.equal(get('finishedDate').value,'');
  await save(get('saveNext'));
  assert.equal(ui.storedRecords()[0].reading,'已讀完');
  assert.ok(!ui.storedRecords()[0].finishedDate);
  assert.doesNotMatch(contentText(get('list')),/尚未讀完/);
  await vm.runInContext("lookup('9789865730918')",ui.context);
  assert.equal(get('unknownDate').checked,true);
  assert.equal(get('finishedDate').disabled,true);
  get('finishedYear').value = '0000';
  await save();
  assert.equal(ui.storedRecords().length,1);
  get('finishedYear').value = '2021';
  get('title').value = '以前讀的書';
  await save(get('saveNext'));
  assert.equal(ui.storedRecords()[0].finishedDate,'2021');
  assert.equal(get('annualList').children.length,0);
  await vm.runInContext("lookup('9789862942086')",ui.context);
  assert.equal(get('unknownDate').checked,true);
  assert.equal(get('finishedYear').value,'');
  get('closeEntry').onclick();
  await vm.runInContext("lookup('9789862942086')",ui.context);
  assert.equal(get('unknownDate').checked,false);
  assert.equal(get('finishedDate').value,today);
  get('closeEntry').onclick();
  get('readingYear').value = '2021';
  get('readingYear').oninput();
  assert.equal(get('annualList').children.length,1);
  assert.match(contentText(get('annualList')),/月日不詳.*以前讀的書/);
  get('annualList').children[0].children[0].onclick();
  assert.equal(get('unknownDate').checked,true);
  assert.equal(get('finishedYear').value,'2021');
  get('notes').value = '補登';
  await save();
  assert.equal(ui.storedRecords()[0].finishedDate,'2021');
  get('annualList').children[0].children[0].onclick();
  get('finishedYear').value = '';
  await save();
  assert.equal(get('annualList').children.length,0);
  assert.equal(ui.storedRecords()[0].reading,'已讀完');
  assert.equal(ui.storedRecords().length,2);
});

test('Taipei completion, continuous entry, shelf search and yearly reader totals use one record per book', async () => {
  const ui = setup({initialRemoteRecords:[{...exampleBook,reading:'已讀完',date:'1970-01-01'}]});
  await ui.ready;
  const get = ui.get;
  const save = submitter => get('editor').listeners.submit({preventDefault(){},submitter});
  assert.equal(get('readingYear').value,'1970');
  assert.equal(get('annualList').children.length,0);
  get('list').children[0].children[0].onclick();
  assert.equal(get('finishedDate').value,'');
  get('title').value = '舊書';
  await save();
  assert.ok(!ui.storedRecords()[0].finishedDate);
  ui.advance(Date.parse('2025-12-31T16:01:00Z') - 10000);
  await vm.runInContext("lookup('9789862342503')",ui.context);
  assert.equal(get('unfinished').checked,false);
  assert.equal(get('finishedDate').value,'2026-01-01');
  await save(get('saveNext'));
  assert.equal(ui.storedRecords()[0].finishedDate,'2026-01-01');
  await vm.runInContext("lookup('9789865730918')",ui.context);
  get('title').value = '家裡的小熊';
  get('unfinished').checked = true;
  get('unfinished').onchange();
  assert.equal(get('finishedDate').value,'');
  get('readerChild').checked = true;
  get('readerMe').checked = false;
  get('library').checked = true;
  await save();
  const original = ui.storedRecords()[0];
  assert.equal(original.reading,'尚未讀完');
  for (const id of ['list','shelfList']) {
    const button = get(id).children[0].children[0];
    const [name,badge] = button.children[1].children;
    assert.equal(name.textContent,'家裡的小熊');
    assert.equal(badge.className,'unfinished-badge');
    assert.equal(badge.textContent,'尚未讀完');
    assert.match(button.attributes['aria-label'],/家裡的小熊，尚未讀完/);
  }
  get('openBookshelf').onclick();
  const year = value => { get('readingYear').value = value; get('readingYear').oninput(); };
  year('2026');
  assert.equal(get('annualList').children.length,1);
  const search = value => { get('shelfSearch').value = value; get('shelfSearch').oninput(); };
  search('小熊');
  assert.match(contentText(get('shelfList')),/尚未讀完/);
  search('978-986 5730-91-8');
  assert.equal(get('shelfList').children.length,1);
  get('shelfList').children[0].children[0].onclick();
  ui.advance(86400000);
  get('unfinished').checked = false;
  get('unfinished').onchange();
  assert.equal(get('finishedDate').value,'2026-01-02');
  get('finishedDate').value = '2025-12-31';
  await save();
  assert.equal(ui.storedRecords().length,3);
  assert.equal(ui.storedRecords()[0].id,original.id);
  assert.equal(ui.storedRecords()[0].revision,2);
  assert.doesNotMatch(contentText(get('shelfList')),/尚未讀完/);
  search('');
  assert.equal(get('shelfList').children.length,3);
  year('2025');
  assert.match(contentText(get('annualList')),/小熊/);
  get('filterMe').onclick();
  assert.equal(get('annualList').children.length,0);
  get('filterChild').onclick();
  assert.equal(get('annualList').children.length,1);
  get('annualList').children[0].children[0].onclick();
  toggleCategory(ui,'childCategory','故事');
  await save();
  assert.equal(ui.storedRecords()[0].finishedDate,'2025-12-31');
});

test('camera detects an existing book and opens the correct original without querying a catalogue', async () => {
  const ui = setup({initialRemoteRecords:[{...exampleBook,readers:['孩子'],reading:'已讀完'}]});
  await ui.ready;
  await ui.get('camera').onclick();
  ui.scan(exampleBook.isbn); ui.scan(exampleBook.isbn);
  assert.equal(ui.get('duplicateDialog').open,true);
  assert.equal(ui.counts.fetchCalls,0);
  assert.equal(ui.counts.trackStops,1);
  const row = ui.get('duplicateList').children[0];
  assert.match(contentText(row),/爸爸成為爸爸的一天.*孩子/);
  row.children[2].onclick();
  assert.equal(ui.get('bookDialog').open,true);
  assert.equal(ui.get('title').value,exampleBook.title);
  assert.equal(ui.storedRecords().length,1);
});

test('equivalent ISBNs match all originals, cancellation and intentional new entries preserve reading history', async () => {
  const ui = setup({initialRemoteRecords:[
    {...exampleBook,isbn:'9789865730918',category:'繪本',readers:['我'],reading:'已讀完',library:true},
    {...exampleBook,id:'other',isbn:'986573091X',title:'第二筆'},
  ]});
  await ui.ready;
  const submit = () => ui.get('lookup').listeners.submit({preventDefault(){}});
  ui.get('isbn').value = '986-573-091-x';
  submit();
  assert.equal(ui.get('duplicateList').children.length,2);
  ui.get('cancelDuplicate').onclick();
  assert.equal(ui.get('duplicateDialog').open,false);
  assert.equal(ui.get('editor').hidden,true);
  submit(); ui.get('addDuplicate').onclick();
  assert.equal(ui.get('title').value,exampleBook.title);
  assert.equal(ui.get('notes').value,'');
  assert.equal(ui.get('readerMe').checked,false);
  assert.equal(ui.get('library').checked,false);
  assert.equal(ui.storedRecords().length,2);
  ui.get('readerChild').checked = true;
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.equal(ui.storedRecords().length,3);
  assert.equal(ui.storedRecords()[0].reading,'已讀完');
  assert.equal(ui.storedRecords()[0].category,undefined);
  assert.equal(ui.get('count').textContent,3);
  assert.equal(ui.storedRecords()[1].notes,exampleBook.notes);
  assert.equal(ui.get('childPriceTotal').textContent,'NT$ 350');
});

test('both lists show cover, title, publication date, readers and price in the same order', async () => {
  const ui = setup({savedRecords: [{...exampleBook,readers:['我','孩子']}]});
  await ui.ready;
  const row = ui.get('list').children[0];
  const button = row.children[0];
  assert.equal(row.tagName, 'LI');
  assert.equal(button.tagName, 'BUTTON');
  assert.equal(button.children[0].className, 'book-thumb');
  assert.equal(button.children[0].children[1].src, exampleBook.cover);
  assert.match(contentText(row), /爸爸成為爸爸的一天/);
  assert.match(contentText(row), /NT\$ 350/);
  for (const list of [ui.get('list'),ui.get('shelfList')]) {
    const cells = list.children[0].children[0].children;
    assert.deepEqual(cells.slice(0,5).map(cell => cell.className),['book-thumb','book-title','book-date','book-readers','book-price']);
    assert.equal(cells[2].textContent,'2018-08');
    assert.equal(cells[3].textContent,'我、孩子');
  }
  assert.doesNotMatch(contentText(row), /長野英子|詳細筆記/);
  assert.equal(ui.get('bookDialog').open, false);
  button.onclick();
  assert.equal(ui.get('bookDialog').open, true);
  assert.match(ui.get('authors').value, /長野英子/);
  assert.match(ui.get('notes').value, /詳細筆記只在點開後顯示/);
  ui.get('closeBook').onclick();
  assert.equal(ui.get('bookDialog').open, false);
});

test('missing or failed covers retain a placeholder, and zero prices are displayed', async () => {
  const ui = setup({savedRecords: [{...exampleBook, price: '0'}, {...exampleBook, id: 'no-cover', cover: '', price: ''}]});
  await ui.ready;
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
  assert.equal(ui.get('bookDialog').open, true);
  assert.equal(ui.get('editor').hidden, false);
  assert.equal(ui.get('title').value, exampleBook.title);
  assert.equal(ui.get('entryTitle').textContent,'編輯');
  assert.equal(ui.get('saveBook').textContent,'儲存');
  assert.equal(ui.get('saveBook').className,'');
  assert.equal(ui.get('saveBook').disabled,false);
  assert.equal(ui.get('editor').parentNode,ui.get('bookDialog'));
  ui.get('ebook').checked = true;
  ui.get('ebook').onchange();
  ui.get('platform').value = 'Kobo';
  ui.get('cover').onload();
  assert.equal(ui.get('coverMessage').textContent,'');
  ui.get('price').value = '300';
  await ui.get('editor').listeners.submit({preventDefault() {}});
  assert.equal(ui.storedRecords().length, 1);
  assert.equal(ui.storedRecords()[0].id, exampleBook.id);
  assert.equal(ui.storedRecords()[0].price, '300');
  assert.equal(ui.storedRecords()[0].platform,'Kobo');
  assert.equal(ui.get('bookDialog').open,false);
  assert.equal(ui.get('editor').parentNode,ui.get('entryPanel'));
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
  assert.equal(ui.get('connectionStatus').textContent,'');
  assert.equal(ui.get('connectionStatus').hidden,true);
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

test('TWD totals convert currencies, count shared books in both, and ignore missing or invalid prices', async () => {
  const prices = [
    {price:'350',readers:['我']}, {price:'100.25',readers:['孩子']},
    {price:200,readers:['我','孩子','我']}, {price:'10.50',currency:'USD',readers:['我']},
    {price:'0.1',currency:'CNY',readers:['孩子']}, {price:'0.2',currency:'RMB',readers:['孩子']},
    {price:'10',currency:'人民幣',readers:['我','孩子']}, {price:'100',currency:'HKD',readers:['孩子']},
    {price:'501',currency:'JPY',readers:['我','孩子']},
    {price:'0',readers:['孩子']}, {price:'',readers:['我','孩子']},
    {price:' ',readers:['我']}, {price:null,readers:['孩子']},
    {price:'invalid',readers:['我']}, {price:'Infinity',readers:['孩子']},
    {price:'-50',readers:['我','孩子']}, {price:900,readers:undefined},
  ];
  const ui = setup({savedRecords:prices.map((item,i) => ({...exampleBook,isbn:'',id:'total-' + i,...item}))});
  await ui.ready;
  assert.equal(ui.get('priceTotal').textContent,'NT$ 2,563');
  assert.equal(ui.get('myPriceTotal').textContent,'NT$ 1,062');
  assert.equal(ui.get('childPriceTotal').textContent,'NT$ 977');
  assert.equal(ui.get('shelfMyPriceTotal').textContent,ui.get('myPriceTotal').textContent);
  assert.equal(ui.get('shelfChildPriceTotal').textContent,ui.get('childPriceTotal').textContent);
  ui.get('openBookshelf').onclick();
  assert.equal(ui.get('rateNote').hidden,true);
  ui.get('filterChild').onclick();
  assert.equal(ui.get('shelfMyPriceTotal').textContent,'NT$ 1,062');
});

test('JPY fractional cents round up to whole TWD after addition and unknown currencies are flagged', async () => {
  const ui = setup({initialRemoteRecords:[
    {...exampleBook,id:'a',price:'0.01',currency:'JPY'},
    {...exampleBook,id:'b',price:'0.01',currency:'JPY'},
    {...exampleBook,id:'c',price:'99',currency:'EUR'}
  ]});
  await ui.ready;
  assert.equal(ui.get('priceTotal').textContent,'NT$ 1');
  assert.match(ui.get('rateNote').textContent,/EUR/);
  assert.match(ui.get('shelfRateNote').textContent,/EUR/);
  assert.match(contentText(ui.get('list')),/JPY 0.01/);
});

test('price totals recalculate after editing reader and price fields, deleting and reloading records', async () => {
  const ui = setup({savedRecords:[{...exampleBook,readers:['我']},{...exampleBook,id:'child-book',readers:['孩子']}]});
  await ui.ready;
  assert.equal(ui.get('myPriceTotal').textContent,'NT$ 350');
  assert.equal(ui.get('childPriceTotal').textContent,'NT$ 350');
  ui.get('list').children[0].children[0].onclick();
  ui.get('price').value = '120.50'; ui.get('readerChild').checked = true;
  await ui.get('editor').listeners.submit({preventDefault() {}});
  assert.equal(ui.get('myPriceTotal').textContent,'NT$ 121');
  assert.equal(ui.get('childPriceTotal').textContent,'NT$ 471');
  ui.get('list').children[0].children[0].onclick(); await ui.get('deleteBook').onclick();
  assert.equal(ui.get('myPriceTotal').textContent,'NT$ 0');
  assert.equal(ui.get('childPriceTotal').textContent,'NT$ 350');
  ui.storedRecords()[0].price = '500'; await ui.get('refreshRecords').onclick();
  assert.equal(ui.get('childPriceTotal').textContent,'NT$ 500');
});

test('a connection error remains visible after hiding the successful connection message', async () => {
  const ui = setup(); await ui.ready;
  assert.equal(ui.get('connectionStatus').hidden,true);
  ui.context.fetch = async () => ({ok:false,status:503,json:async () => ({error:'暫時無法重新載入'})});
  await ui.get('refreshRecords').onclick();
  assert.equal(ui.get('connectionStatus').hidden,false);
  assert.match(ui.get('connectionStatus').textContent,/暫時無法重新載入/);
});

test('failed saves preserve the form and do not change stored records', async () => {
  const ui = setup({savedRecords:[exampleBook]});
  await ui.ready;
  ui.get('list').children[0].children[0].onclick();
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
  assert.equal(holder.children[1].src, '/api/cover?isbn=' + exampleBook.isbn + '&private=1');
});

test('bookshelf combines category and reader filters without duplicating shared books', async () => {
  const books = [
    {...exampleBook,id:'shared',childCategory:'故事',readers:['我','孩子'],reading:'已讀完'},
    {...exampleBook,id:'child',title:'孩子的新書',category:'繪本',childCategory:'故事',readers:['孩子'],reading:'待閱讀'},
    {...exampleBook,id:'other',title:'我的其他書',adultCategory:'科技',readers:['我'],reading:'已讀完'},
    {...exampleBook,id:'legacy',title:'舊紀錄',category:undefined,readers:undefined},
  ];
  const ui = setup({savedRecords:books}); await ui.ready;
  ui.get('openBookshelf').onclick();
  assert.equal(ui.get('journalView').hidden,true);
  assert.equal(ui.get('bookshelfView').hidden,false);
  assert.equal(ui.get('shelfList').children.length,4);
  ui.get('filterMe').onclick();
  assert.equal(ui.get('shelfList').children.length,2);
  ui.get('filterChild').onclick();
  assert.equal(ui.get('shelfList').children.length,3);
  const selectTopic = name => ui.get('categoryStats').children.flatMap(group => group.children)
    .find(button => button.textContent.startsWith(name)).onclick();
  selectTopic('故事');
  assert.match(ui.get('shelfCount').textContent,/顯示 2 本/);
  selectTopic('科技');
  assert.equal(ui.get('shelfList').children.length,1);
  assert.match(contentText(ui.get('shelfList')),/我的其他書/);
  ui.get('clearShelfFilters').onclick();
  assert.equal(ui.get('shelfList').children.length,4);
  assert.match(contentText(ui.get('shelfList')),/舊紀錄/);
  ui.get('filterMe').onclick();
  selectTopic('教育');
  assert.match(contentText(ui.get('shelfList')),/沒有符合條件/);
  assert.equal(ui.get('openBookshelf').attributes['aria-expanded'],'true');
  ui.get('openBookshelf').onclick();
  assert.equal(ui.get('journalView').hidden,false);
  assert.equal(ui.get('bookshelfView').hidden,true);
  assert.equal(ui.get('openBookshelf').attributes['aria-expanded'],'false');
  ui.get('openBookshelf').onclick();
  assert.equal(ui.get('bookshelfView').hidden,false);
  assert.equal(ui.get('filterMe').attributes['aria-pressed'],'true');
});

test('editing from bookshelf saves category and both readers and updates the filtered list', async () => {
  const ui = setup({savedRecords:[{...exampleBook,category:'繪本',childCategory:'故事',readers:['孩子']}]}); await ui.ready;
  ui.get('openBookshelf').onclick();
  ui.get('filterChild').onclick();
  ui.get('categoryStats').children[0].children.find(b => b.textContent.startsWith('故事')).onclick();
  ui.get('shelfList').children[0].children[0].onclick();
  assert.equal(ui.get('bookDialog').open,true);
  assert.match(ui.get('childCategorySelect').value,/故事/);

  assert.equal(ui.get('journalView').hidden,true);
  assert.equal(checkedCategory(ui,'childCategory'),'故事');
  assert.equal(ui.get('readerMe').checked,false); assert.equal(ui.get('readerChild').checked,true);
  ui.get('childCategorySelect').value = '知識';
  ui.get('childCategorySelect').onchange();
  ui.get('readerMe').checked = true;
  ui.get('readerMe').listeners.change();
  ui.get('adultCategorySelect').value = '自然';
  ui.get('adultCategorySelect').onchange();
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.equal(ui.storedRecords()[0].category,'繪本');
  assert.equal(ui.storedRecords()[0].childCategory,'知識');
  assert.equal(ui.storedRecords()[0].adultCategory,'自然');
  assert.deepEqual(Array.from(ui.storedRecords()[0].readers),['我','孩子']);
  assert.match(contentText(ui.get('shelfList')),/沒有符合條件/);
});

test('closing or saving edits restores the clicked book in its original list',async () => {
  for (const listId of ['list','shelfList']) {
    const ui = setup({initialRemoteRecords:[exampleBook,{...exampleBook,id:'second'}]});
    await ui.ready;
    if (listId === 'shelfList') ui.get('openBookshelf').onclick();
    const row = () => ui.get(listId).children[1].children[0];
    for (const action of ['closeBook','save']) {
      row().top = 215;
      row().onclick();
      row().top = 590;
      if (action === 'save') await ui.get('editor').listeners.submit({preventDefault(){}});
      else ui.get(action).onclick();
      assert.equal(ui.get('journalView').hidden,listId === 'shelfList');
      assert.equal(ui.context.document.activeElement,row());
      assert.equal(ui.context.window.deltaY,action === 'save' ? -215 : 375);
    }
  }
});

test('bookshelf requires login before opening', async () => {
  const ui = setup({requireAccessCode:true}); await ui.ready;
  ui.get('openBookshelf').onclick();
  assert.equal(ui.get('bookshelfView').hidden,true);
  assert.match(ui.get('connectionStatus').textContent,/請先登入/);
});

test('Google sign-in replaces the code form, loads records and supports logout', async () => {
  const ui = setup({googleAuth:true,requireAccessCode:true,savedRecords:[exampleBook]});
  assert.doesNotMatch(contentText(ui.get('list')),/爸爸成為爸爸的一天/);
  await ui.ready;
  assert.equal(ui.get('downloadLegacy').hidden,true);
  assert.equal(ui.get('count').textContent,0);
  assert.equal(ui.get('connectForm').hidden,true);
  assert.equal(ui.get('googleLogin').hidden,false);
  assert.equal(ui.context.googleOptions.nonce,'test-nonce');
  await ui.context.googleOptions.callback({credential:'wrong-google-account'});
  assert.equal(ui.get('saveBook').disabled,true);
  assert.match(ui.get('connectionStatus').textContent,/沒有權限/);
  await ui.context.googleOptions.callback({credential:'valid-google-token'});
  assert.equal(ui.get('connectionPanel').hidden,true);
  assert.match(contentText(ui.get('list')),/爸爸成為爸爸的一天/);
  assert.equal(ui.get('logout').hidden,false);
  ui.get('list').children[0].children[0].onclick();
  assert.equal(ui.get('cover').src,exampleBook.cover);
  await ui.get('logout').onclick();
  assert.equal(ui.get('cover').src,undefined);
  assert.equal(ui.get('bookDialog').open,false);
  assert.equal(ui.get('downloadLegacy').hidden,true);
  assert.equal(ui.get('myPriceTotal').textContent,'NT$ 0');
  assert.equal(ui.get('childPriceTotal').textContent,'NT$ 0');
  assert.equal(ui.get('logout').hidden,true);
  assert.equal(ui.get('saveBook').disabled,true);
  assert.equal(ui.get('list').children.length,1);
  assert.doesNotMatch(contentText(ui.get('list')),/爸爸成為爸爸的一天/);
});

test('blocked Google script gives a retry message without exposing the code form', async () => {
  const ui = setup({googleAuth:true,googleScriptMissing:true,requireAccessCode:true});
  await ui.ready;
  assert.match(ui.get('connectionStatus').textContent,/無法載入 Google 登入/);
  assert.equal(ui.get('connectForm').hidden,true);
  assert.equal(ui.get('retryGoogle').disabled,false);
  assert.equal(ui.get('saveBook').disabled,true);
});

test('JSON backup import merges phone records without overwriting newer cloud data', async () => {
  const current = {...exampleBook,notes:'較新的雲端筆記'};
  const ui = setup({savedRecords:[],initialRemoteRecords:[current]});
  await ui.ready;
  ui.get('openBookshelf').onclick();
  const backup = {format:'reading-passbook-v2',records:[{...exampleBook,notes:'舊筆記'},{...exampleBook,id:'phone-book'}],covers:[]};
  ui.get('backupFile').files = [{size:1000,text:async () => JSON.stringify(backup)}];
  await ui.get('backupFile').listeners.change();
  assert.equal(ui.storedRecords().length,2);
  assert.equal(ui.storedRecords().find(book => book.id === current.id).notes,current.notes);
  assert.match(ui.get('shelfStatus').textContent,/備份已匯入/);
  assert.equal(ui.get('importBackup').disabled,false);
  await ui.get('backupFile').listeners.change();
  assert.equal(ui.storedRecords().length,2);
});

test('journal counts every record regardless of previous status and exposes source and entry controls', async () => {
  const ui = setup({savedRecords:[
    {...exampleBook,reading:'已讀完',library:true},
    {...exampleBook,id:'second',reading:'閱讀中',library:false,source:'國家圖書館'}
  ]});
  await ui.ready;
  assert.equal(ui.get('count').textContent,2);
  assert.equal(ui.get('list').children[0].children[0].children[5].textContent,'圖書館');
  assert.equal(ui.get('list').children[1].children[0].children[5].textContent,'國家圖書館');
  ui.get('entryPanel').hidden = true;
  ui.get('addBook').onclick();
  assert.equal(ui.get('entryPanel').hidden,false);
  assert.equal(ui.get('cameraArea').hidden,false);
  ui.get('addBook').onclick();
  assert.equal(ui.get('entryPanel').hidden,true);
  assert.equal(ui.get('cameraArea').hidden,true);
  ui.get('list').children[0].children[0].onclick();
  assert.equal(ui.get('bookDialog').open,true);
});

test('lookup recommends categories independently without selecting a reader', async () => {
  const ui = setup(); await ui.ready;
  for (const [metadata,key,expected] of [
    [{title:'軟體架構師的12項修練'},'adultCategory','科技'],
    [{title:'哲學與人生'},'adultCategory','人文'],
    [{title:'家常料理食譜'},'adultCategory','生活'],
    [{title:'經濟學原理'},'adultCategory','社會'],
    [{title:'天文100問'},'childCategory','知識'],
    [{title:'小兔子拿走了我的帽子'},'childCategory','故事'],
    [{title:'注音練習本'},'childCategory','學習'],
    [{title:'孩子',subtitle:'親職教養'},'adultCategory','教育'],
    [{title:'孩子'},'childCategory',''],
    [{title:'一本書',subjects:['Physics']},'adultCategory','自然'],
    [{title:'一本書',description:'這是一本繪本'},'childCategory','故事'],
  ]) {
    ui.context.fetch = async () => ({ok:true,json:async () => ({isbn:exampleBook.isbn,...metadata})});
    await vm.runInContext("lookup('9789862942086')",ui.context);
    assert.equal(checkedCategory(ui,key),expected);
    assert.equal(ui.get('readerMe').checked,false);
    assert.equal(ui.get('readerChild').checked,false);
  }
});

test('rescan prefers each reader’s latest correction, including edits to older entries', async () => {
  const ui = setup({initialRemoteRecords:[
    {...exampleBook,id:'new',isbn:'986573091X',adultCategory:'自然',childCategory:'學習',childCategoryAt:500},
    {...exampleBook,isbn:'9789865730918',childCategory:'知識',library:true,readers:['我','孩子']},
  ]});
  await ui.ready;
  vm.runInContext("openBook('book-1')",ui.context);

  assert.equal(checkedCategory(ui,'adultCategory'),'');
  toggleCategory(ui,'adultCategory','其他');
  await ui.get('editor').listeners.submit({preventDefault(){}});
  const saved = ui.storedRecords()[1];
  assert.equal(saved.price,'350'); assert.equal(saved.library,true); assert.equal(saved.reading,'待閱讀');
  const reload = setup({initialRemoteRecords:ui.storedRecords()}); await reload.ready;
  await vm.runInContext("lookup('986573091X')",reload.context);
  reload.get('addDuplicate').onclick();
  assert.equal(checkedCategory(reload,'adultCategory'),'其他');
  assert.equal(checkedCategory(reload,'childCategory'),'學習');
  assert.equal(reload.counts.fetchCalls,0);
});

test('category filters count shared books once per reader and include unclassified history', async () => {
  const ui = setup({initialRemoteRecords:[
    {...exampleBook,adultCategory:'人文',childCategory:'故事',readers:['我','孩子'],price:'101',currency:'JPY'},
    {...exampleBook,id:'legacy',readers:['我']},
  ]}); await ui.ready;
  ui.get('filterMe').onclick();
  const stats = ui.get('categoryStats');
  assert.match(contentText(stats),/人文 · 1 本NT\$ 26/);
  assert.match(contentText(stats),/未分類 · 1 本NT\$ 350/);
  assert.doesNotMatch(contentText(stats),/故事/);
  ui.get('filterChild').onclick();
  assert.match(contentText(stats),/故事 · 1 本NT\$ 26/);
  assert.equal(stats.children.length,2);
  assert.equal(stats.children[0].attributes['aria-label'],'我的分類');
  assert.equal(stats.children[1].attributes['aria-label'],'孩子的分類');
  stats.children[1].children.find(b => b.textContent.startsWith('故事')).onclick();
  assert.equal(ui.get('shelfList').children.length,1);
  ui.get('clearShelfFilters').onclick();
  assert.equal(ui.get('shelfList').children.length,2);
});

test('reader checkboxes allow one category each and remember a cleared recommendation', async () => {
  const ui = setup(); await ui.ready;
  vm.runInContext("fill({isbn:'9789862942086',title:'天文100問'})",ui.context);
  for (const id of ['readerMe','readerChild']) {
    ui.get(id).checked = true;
    ui.get(id).listeners.change();
  }
  assert.equal(categoryBoxes(ui,'adultCategory').length,7);
  assert.equal(categoryBoxes(ui,'childCategory').length,4);
  assert.equal(checkedCategory(ui,'adultCategory'),'自然');
  toggleCategory(ui,'adultCategory','科技');
  assert.equal(checkedCategory(ui,'adultCategory'),'科技');
  toggleCategory(ui,'adultCategory','科技');
  assert.equal(checkedCategory(ui,'adultCategory'),'');
  assert.equal(ui.get('adultCategoryHint').hidden,false);
  assert.equal(checkedCategory(ui,'childCategory'),'知識');
  await ui.get('editor').listeners.submit({preventDefault(){}});
  await vm.runInContext("lookup('9789862942086')",ui.context);
  ui.get('addDuplicate').onclick();
  assert.equal(checkedCategory(ui,'adultCategory'),'');
  assert.equal(checkedCategory(ui,'childCategory'),'知識');
});

test('asset buttons toggle readers, reset the topic and restore the full shelf', async () => {
  const ui = setup({initialRemoteRecords:[
    {...exampleBook,readers:['我'],adultCategory:'教育'},
    {...exampleBook,id:'child',readers:['孩子'],childCategory:'故事'},
    {...exampleBook,id:'legacy'},
  ]});
  await ui.ready;
  ui.get('openBookshelf').onclick();
  const me = ui.get('filterMe'), child = ui.get('filterChild'), clear = ui.get('clearShelfFilters');
  const count = () => ui.get('shelfList').children.length;
  assert.equal(clear.hidden,true);
  me.onclick();
  assert.equal(clear.hidden,false);
  assert.equal(me.attributes['aria-pressed'],'true');
  assert.equal(count(),1);
  ui.get('categoryStats').children[0].children.find(b => b.textContent.startsWith('教育')).onclick();
  child.onclick();
  assert.equal(count(),2);
  me.onclick();
  assert.equal(me.attributes['aria-pressed'],'false');
  assert.equal(child.attributes['aria-pressed'],'true');
  assert.equal(count(),1);
  assert.doesNotMatch(contentText(ui.get('categoryStats')),/教育/);
  child.onclick();
  assert.equal(count(),3);
  assert.equal(ui.get('categoryStats').hidden,true);
  assert.equal(clear.hidden,true);
  me.onclick(); child.onclick(); clear.onclick();
  assert.equal(count(),3);
  assert.equal(child.attributes['aria-pressed'],'false');
  assert.equal(me.attributes['aria-pressed'],'false');
});

test('camera-first entry continues after successful save, then finishes at home', async () => {
  const ui = setup(); await ui.ready;
  ui.get('entryPanel').hidden = true;
  await ui.get('addBook').onclick();
  for (const id of ['journalIntro','journalLedger','recentBooks','camera']) assert.equal(ui.get(id).hidden,true);
  for (const [isbn,button] of [['9789862942086','saveNext'],['9789862342503','saveBook']]) {
    assert.equal(ui.get('cameraArea').hidden,false);
    ui.scan(isbn); ui.scan(isbn);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui.get('scanTools').hidden,true);
    assert.equal(ui.get('editor').hidden,false);
    assert.equal(ui.get('saveNext').disabled,false);
    await ui.get('editor').listeners.submit({preventDefault(){},submitter:ui.get(button)});
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(ui.counts.mediaCalls,2);
  assert.equal(ui.counts.trackStops,2);
  assert.equal(ui.storedRecords().length,2);
  assert.equal(ui.get('entryPanel').hidden,true);
  assert.equal(ui.get('journalLedger').hidden,false);
});

test('manual continuation stays in ISBN mode and closing cancels a pending lookup', async () => {
  const ui = setup(); await ui.ready;
  ui.get('entryPanel').hidden = true;
  await ui.get('addBook').onclick();
  ui.get('isbn').listeners.focus();
  assert.equal(ui.get('cameraArea').hidden,true);
  await vm.runInContext("lookup('9789862942086')",ui.context);
  await ui.get('editor').listeners.submit({preventDefault(){},submitter:ui.get('saveNext')});
  assert.equal(ui.get('isbn').value,'');
  assert.equal(ui.get('scanTools').hidden,false);
  assert.equal(ui.counts.mediaCalls,1);
  let resolve;
  ui.context.fetch = () => new Promise(done => { resolve = done; });
  const pending = vm.runInContext("lookup('9789862342503')",ui.context);
  ui.get('closeEntry').onclick();
  resolve({ok:true,json:async () => ({title:'late',isbn:'9789862342503'})});
  await pending;
  assert.equal(ui.get('editor').hidden,true);
  assert.equal(ui.get('journalIntro').hidden,false);
});

test('failed save and continue retains the form without restarting the camera', async () => {
  const ui = setup(); await ui.ready; ui.failWrites();
  await vm.runInContext("lookup('9789862942086',true)",ui.context);
  ui.get('notes').value = '測試';
  await ui.get('editor').listeners.submit({preventDefault(){},submitter:ui.get('saveNext')});
  assert.equal(ui.get('editor').hidden,false);
  assert.equal(ui.get('notes').value,'測試');
  assert.match(ui.get('saveError').textContent,/尚未儲存/);
  assert.equal(ui.get('saveNext').disabled,false);
  assert.equal(ui.counts.mediaCalls,0);
});

test('manual entry remembers successful settings only and supports ISBN-free edits',async () => {
  const ui = setup(); await ui.ready;
  ui.get('manualMode').onclick();
  ui.get('title').value = '冒險故事';
  ui.get('title').oninput();
  assert.equal(checkedCategory(ui,'childCategory'),'故事');
  ui.get('readerChild').checked = true;
  ui.get('pen').checked = true;
  assert.equal(ui.get('library').checked,false);
  assert.equal(ui.get('ebook').checked,false);
  ui.get('price').value = '260';
  await ui.get('editor').listeners.submit({preventDefault(){},submitter:ui.get('saveNext')});
  assert.equal(ui.storedRecords()[0].isbn,'');
  assert.ok(ui.get('readerChild').checked && ui.get('pen').checked);
  assert.equal(ui.get('price').value,'');
  assert.equal(checkedCategory(ui,'childCategory'),'');
  assert.equal(ui.storedRecords()[0].origin,'自購');
  ui.get('list').children[0].children[0].onclick();
  ui.get('title').value = '新書名';
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.equal(ui.storedRecords().length,1);
  assert.equal(ui.storedRecords()[0].title,'新書名');
  assert.equal(ui.storedRecords()[0].price,'260');
  assert.equal(ui.storedRecords()[0].paid,undefined);
});

test('continuous ISBN entry resets the loan flag but keeps the ebook preference', async () => {
  const ui = setup();
  await ui.ready;
  await vm.runInContext("lookup('9789862342503')",ui.context);
  ui.get('library').checked = ui.get('ebook').checked = true;
  await ui.get('editor').listeners.submit({preventDefault(){},submitter:ui.get('saveNext')});
  await vm.runInContext("lookup('9789865730918')",ui.context);
  assert.equal(ui.get('library').checked,false);
  assert.equal(ui.get('ebook').checked,true);
  await ui.get('editor').listeners.submit({preventDefault(){}});
  const [purchase,loan] = ui.storedRecords();
  assert.equal(purchase.origin,'自購');
  assert.equal(purchase.library,false);
  assert.equal(loan.origin,'圖書館');
  assert.equal(loan.library,true);
});

test('editing a legacy book preserves unknown ownership until library is explicitly changed',async () => {
  const ui = setup({initialRemoteRecords:[{...exampleBook,library:false}]});
  await ui.ready;
  const edit = () => {
    ui.get('list').children[0].children[0].onclick();
  };
  edit();
  ui.get('notes').value = '更新';
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.equal(ui.storedRecords()[0].origin,'未指定');
  edit();
  ui.get('library').checked = true;
  ui.get('library').onchange();
  ui.get('library').checked = false;
  ui.get('library').onchange();
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.equal(ui.storedRecords()[0].origin,'自購');
});

test('title selection keeps the chosen edition and clears unrelated options',async () => {
  const ui = setup(); await ui.ready;
  const fetch = ui.context.fetch;
  ui.context.fetch = async (url,opts) => url.startsWith('/api/books?title=') ? {
    ok:true,json:async () => ({books:[exampleBook,{...exampleBook,title:'科學故事',isbn:'9789865730918',format:'電子書',price:189}]})
  } : fetch(url,opts);
  ui.get('titleMode').onclick(); ui.get('query').value = '科學';
  await ui.get('titleLookup').listeners.submit({preventDefault(){}});
  ui.get('candidates').children[1].onclick();
  assert.equal(ui.get('penField').hidden,true);
  assert.equal(checkedCategory(ui,'childCategory'),'知識');
  ui.get('library').checked = true;
  ui.get('platform').value = 'Kobo';
  await ui.get('editor').listeners.submit({preventDefault(){},submitter:ui.get('saveNext')});
  const b = ui.storedRecords()[0];
  assert.equal(b.isbn,'9789865730918');
  assert.equal(b.price,'189');
  assert.ok(b.library && !b.pen);
  assert.equal(ui.get('query').value,'');
  assert.equal(ui.get('candidates').children.length,0);
  ui.get('manualMode').onclick();
  assert.equal(ui.get('platform').value,'Kobo');
});

test('library marker keeps list price in family, reader, category and format totals', async () => {
  const ui = setup({initialRemoteRecords:[{...exampleBook,readers:['我','孩子'],childCategory:'故事'}]});
  await ui.ready;
  ui.get('list').children[0].children[0].onclick();
  ui.get('library').checked = true;
  ui.get('library').onchange();
  assert.equal(ui.get('price').value,'350');
  await ui.get('editor').listeners.submit({preventDefault(){}});
  await ui.get('refreshRecords').onclick();
  for (const id of ['priceTotal','myPriceTotal','childPriceTotal']) {
    assert.equal(ui.get(id).textContent,'NT$ 350');
  }
  ui.get('filterChild').onclick();
  const story = ui.get('categoryStats').children[0].children.find(b => b.textContent.startsWith('故事'));
  assert.match(contentText(story),/NT\$ 350/);
  assert.equal(ui.get('physicalTotal').textContent,'1 本 · NT$ 350');
  assert.equal(ui.get('loanTotal').textContent,'1 本 · NT$ 350');
});

test('a library ebook retains both flags and the ebook subtotal prefers a non-loan price for the same edition', async () => {
  const ui = setup({initialRemoteRecords:[{...exampleBook,format:'電子書',origin:'自購',price:'250'}]});
  await ui.ready;
  ui.get('manualMode').onclick();
  ui.get('title').value = exampleBook.title;
  ui.get('bookIsbn').value = exampleBook.isbn;
  ui.get('price').value = '180';
  ui.get('library').checked = ui.get('ebook').checked = true;
  ui.get('ebook').onchange();
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.equal(ui.storedRecords()[0].library,true);
  assert.equal(ui.storedRecords()[0].format,'電子書');
  assert.equal(ui.get('digitalTotal').textContent,'1 本 · NT$ 250');
  assert.equal(ui.get('loanTotal').textContent,'1 本 · NT$ 180');
});

test('Sheets book editor replaces the cover with a valid HTTPS image URL',async () => {
  const {createBeta} = await import('./beta/session.mjs');
  const writes = [];
  let authorize;
  const ui = setup({betaSetup(window,document) {
    document.querySelector = () => ({content:'beta.apps.googleusercontent.com'});
    window.google.accounts.oauth2 = {
      initTokenClient(config) { authorize = config.callback; return {requestAccessToken(){}}; },
      hasGrantedAllScopes:() => true
    };
    return createBeta(window,document,() => ({
      open:async () => [{...exampleBook,cover:''}],
      async save(book) { writes.push(book); return book; },
    }));
  }});
  await ui.ready;
  await ui.get('retryGoogle').onclick();
  await authorize({access_token:'test-account',expires_in:3600});
  ui.get('list').children[0].children[0].onclick();
  const coverField = ui.get('onlineCoverUrl');
  assert.equal(ui.get('coverControls').hidden, false);
  assert.equal(ui.get('onlineCoverField').hidden, false);
  assert.equal(coverField.value, '');
  assert.equal(ui.get('photoCoverActions').hidden, false);

  coverField.value = 'http://example.com/insecure.jpg';
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.match(ui.get('saveError').textContent, /HTTPS/);
  assert.equal(writes.length, 0);

  coverField.value = 'https://example.com/replacement.jpg';
  coverField.onchange();
  assert.equal(ui.get('cover').src, coverField.value);
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.equal(writes[0].cover, 'https://example.com/replacement.jpg');
});

test('Sheets saves ISBN results with a private cover fallback as books without a cover',async () => {
  const {onlineCover,driveCoverId} = await import('./beta/sheets.mjs');
  const writes = [];
  const ui = setup({betaSetup:() => ({
    start: view => view.show([]), onlineCover, driveCoverId,
    async save(book) { writes.push(book); return book; },
  })});
  await ui.ready;
  const isbn = '9789864178322';
  ui.context.fetch = async path => {
    assert.equal(path, '/api/book?isbn=' + isbn);
    return {ok:true,json:async () => ({isbn,title:'別讓鴿子開公車！',cover:'/api/cover?isbn=' + isbn})};
  };
  await vm.runInContext(`lookup('${isbn}')`,ui.context);
  assert.equal(ui.get('cover').src, '/placeholder.svg');
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.equal(ui.get('saveError').textContent, '');
  assert.equal(writes[0].cover, '');
});

test('Sheets uploads a cropped file only on save and keeps it available for retry',async () => {
  const {onlineCover,driveCoverId} = await import('./beta/sheets.mjs');
  const writes = [];
  const ui = setup({betaSetup:() => ({
    start: view => view.show([exampleBook]), onlineCover, driveCoverId,
    async save(book,original,photo) {
      writes.push({book,photo});
      if (writes.length === 1) throw Error('連線中斷');
      return photo ? {...book,cover:'drive:uploaded'} : book;
    },
    coverImage:async () => 'blob:saved-cover',
  })});
  await ui.ready;
  ui.get('list').children[0].children[0].onclick();
  const jpeg = 'data:image/jpeg;base64,/9j/2Q==';
  Object.assign(ui.context,{Blob,atob,Image:class {
    naturalWidth = 200;
    naturalHeight = 300;
    async decode() {}
  },URL:{createObjectURL:() => 'blob:local-cover',revokeObjectURL(){}}});
  const canvasContext = {drawImage(){},fillRect(){}};
  ui.get('cropImage').getContext = () => canvasContext;
  ui.get('cropStage').style = {setProperty(){}};
  ui.get('cropBox').style = {};
  const create = ui.context.document.createElement;
  ui.context.document.createElement = tag => tag === 'canvas'
    ? {getContext:() => canvasContext,toDataURL:() => jpeg} : create(tag);
  const input = ui.get('coverFile');
  input.files = [new Blob([Uint8Array.of(255,216,255,217)],{type:'image/jpeg'})];
  await input.listeners.change();
  assert.equal(ui.get('cropDialog').open,true);
  ui.get('confirmCrop').onclick();
  assert.equal(ui.get('cover').src,jpeg);
  assert.equal(writes.length,0);
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.equal(ui.get('cover').src,jpeg);
  assert.match(ui.get('saveError').textContent,/連線中斷/);
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.equal(writes[0].photo,writes[1].photo);
  assert.equal(writes[0].photo.blob.type,'image/jpeg');
  assert.equal(ui.get('bookDialog').open,false);
  ui.get('list').children[0].children[0].onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.get('cover').src,'blob:saved-cover');
  assert.equal(ui.get('onlineCoverUrl').value,'');
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.equal(writes[2].photo,null);
  assert.equal(writes[2].book.cover,'drive:uploaded');
  ui.get('list').children[0].children[0].onclick();
  ui.get('clearDriveCover').onclick();
  await ui.get('editor').listeners.submit({preventDefault(){}});
  assert.equal(writes[3].book.cover,'');
});

test('Sheets and private libraries display identical reader, edition, category and currency totals',async () => {
  const {onlineCover,driveCoverId} = await import('./beta/sheets.mjs');
  const shared = {...exampleBook,readers:['我','孩子'],childCategory:'故事',origin:'自購'};
  const books = [
    shared,
    {...shared,id:'older',price:'300',readers:['我']},
    {...shared,id:'loan',origin:'圖書館',format:'電子書',price:'180'},
    {...shared,id:'foreign',isbn:'',price:'10.50',currency:'USD',readers:['孩子']},
  ];
  const privateUI = setup({initialRemoteRecords:books});
  const sheetsUI = setup({betaSetup:() => ({
    start:ui => ui.show(books), onlineCover, driveCoverId
  })});
  await Promise.all([privateUI.ready,sheetsUI.ready]);
  assert.equal(sheetsUI.get('priceTotal').textContent,'NT$ 866');
  for (const id of ['priceTotal','myPriceTotal','childPriceTotal','shelfMyPriceTotal','shelfChildPriceTotal',
    'physicalTotal','digitalTotal','loanTotal']) {
    assert.equal(sheetsUI.get(id).textContent,privateUI.get(id).textContent,id);
  }
  for (const ui of [privateUI,sheetsUI]) ui.get('filterChild').onclick();
  assert.match(contentText(sheetsUI.get('categoryStats')), /故事 · 3 本NT\$ 866/);
  assert.equal(contentText(sheetsUI.get('categoryStats')),contentText(privateUI.get('categoryStats')));
});

test('family totals use edition identity, combined filters retain matching history',async () => {
  const shared = {...exampleBook,isbn:'9789865730918',readers:['孩子'],childCategory:'故事',origin:'自購',pen:true};
  const ui = setup({initialRemoteRecords:[
    {...shared,paid:'280'},
    {...shared,id:'again',isbn:'986573091X',readers:['我']},
    {...shared,id:'ebook',format:'電子書',platform:'Kobo',origin:'圖書館',pen:false,price:'180'},
    {...shared,id:'manual',isbn:'',price:'20',pen:false},
  ]});
  await ui.ready;
  assert.equal(ui.get('priceTotal').textContent,'NT$ 550');
  assert.equal(ui.get('physicalTotal').textContent,'2 本 · NT$ 370');
  assert.equal(ui.get('digitalTotal').textContent,'1 本 · NT$ 180');
  assert.equal(ui.get('loanTotal').textContent,'1 本 · NT$ 180');
  ui.get('list').children[0].children[0].onclick();
  assert.doesNotMatch(contentText(ui.get('bookDialog')),/實付金額|280/);
  ui.get('closeBook').onclick();
  assert.equal(ui.get('penTotal').textContent,'1 本');
  ui.get('filterTopic').value = 'childCategory:故事';
  ui.get('filterTopic').onchange();
  assert.equal(ui.get('shelfList').children.length,3);
  ui.get('clearShelfFilters').onclick();
  assert.equal(ui.get('list').children.length,4);
  ui.get('filterChild').onclick();
  for (const [key,val] of Object.entries({Origin:'圖書館',Format:'電子書',Platform:'Kobo',Pen:'no'})) {
    const field = ui.get('filter'+key); field.value = val; field.onchange();
  }
  ui.get('categoryStats').children[0].children.find(b=>b.textContent.startsWith('故事')).onclick();
  assert.equal(ui.get('shelfList').children.length,1);
  assert.equal(ui.get('digitalTotal').textContent,'1 本 · NT$ 180');
  assert.equal(ui.get('loanTotal').textContent,'1 本 · NT$ 180');
  ui.get('clearShelfFilters').onclick();
  assert.equal(ui.get('shelfList').children.length,4);
});

test('public personal mode hides child-only books, retains shared records, and toggles back without deleting',async () => {
  const {onlineCover,driveCoverId} = await import('./beta/sheets.mjs');
  const original = [
    {id:'shared',title:'共讀故事',readers:['我','孩子'],adultCategory:'人文',childCategory:'故事',childCategoryAt:'123',price:'200',reading:'已讀完',finishedDate:'2026'},
    {id:'child',title:'孩子自己的書',readers:['孩子'],childCategory:'知識',price:'300',reading:'已讀完',finishedDate:'2026'},
    {id:'adult',title:'自己閱讀',readers:['我'],adultCategory:'生活',price:'100',reading:'已讀完',finishedDate:'2026'},
    {id:'legacy',title:'未指定閱讀者',readers:[],price:'50',reading:'已讀完',finishedDate:'2026'},
  ];
  const writes = [];
  let enabled = true, fail = false;
  const ui = setup({betaSetup:() => ({
    start: view => view.show(original,enabled), onlineCover, driveCoverId,
    async setFamilyMode(value) { if (fail) throw Error('暫時無法儲存'); enabled = value; return value; },
    async save(book) { writes.push(book); return book; },
    get familyMode() { return enabled; },
    async load() { return original; },
  })});
  await ui.ready;
  const get = ui.get;
  get('readingYear').value = '2026';
  get('readingYear').oninput();
  assert.equal(get('count').textContent,4);
  get('filterChild').onclick();
  get('readingSettings').onclick();
  assert.equal(get('readingSettingsDialog').open,true);
  assert.equal(get('readingSettings').attributes['aria-checked'],'true');
  await get('saveReadingSettings').onclick();
  assert.equal(get('readingSettingsDialog').open,false);
  assert.equal(get('readingSettings').attributes['aria-checked'],'false');
  assert.equal(get('childLedger').hidden,true);
  assert.equal(get('readerTotals').hidden,true);
  assert.equal(get('count').textContent,3);
  assert.equal(get('priceTotal').textContent,'NT$ 350');
  assert.equal(get('annualCount').textContent,'2026 年讀完 3 冊 · 書單');
  assert.doesNotMatch(contentText(get('shelfList')),/孩子自己的書/);
  assert.match(contentText(get('shelfList')),/共讀故事/);
  assert.equal(get('filterChild').attributes['aria-pressed'],'false');
  assert.ok(get('filterTopic').children.every(x => !x.value.startsWith('childCategory:')));
  assert.equal(writes.length,0);
  vm.runInContext("openBook('shared')",ui.context);
  assert.equal(get('readerMe').checked,true);
  assert.equal(get('readerChildLabel').hidden,true);
  get('notes').value = '編輯共讀書籍';
  await get('editor').listeners.submit({preventDefault(){},submitter:get('saveBook')});
  assert.deepEqual(Array.from(writes[0].readers),['我','孩子']);
  assert.equal(writes[0].childCategory,'故事');
  assert.equal(writes[0].childCategoryAt,'123');
  get('readingSettings').onclick();
  fail = true;
  await get('saveReadingSettings').onclick();
  assert.match(get('readingSettingsError').textContent,/暫時無法儲存/);
  assert.equal(get('readingSettings').attributes['aria-checked'],'false');
  assert.equal(get('childLedger').hidden,true);
  fail = false;
  await get('saveReadingSettings').onclick();
  assert.equal(get('childLedger').hidden,false);
  assert.equal(get('count').textContent,4);
  assert.match(contentText(get('shelfList')),/孩子自己的書/);
  assert.equal(get('readingSettings').attributes['aria-checked'],'true');
});

test('new personal-mode book defaults to self without requiring reader selection',async () => {
  const {onlineCover,driveCoverId} = await import('./beta/sheets.mjs');
  let saved;
  const ui = setup({betaSetup:() => ({
    start: view => view.show([],false), onlineCover, driveCoverId,
    async save(book) { saved = book; return book; },
    async setFamilyMode(value) { return value; }
  })});
  await ui.ready;
  const get = ui.get;
  get('manualMode').onclick();
  get('title').value = '人工智慧';
  get('title').oninput();
  assert.equal(get('readerMeLabel').hidden,true);
  assert.equal(get('readerMe').checked,true);
  assert.equal(checkedCategory(ui,'adultCategory'),'科技');
  assert.equal(get('adultCategoryField').hidden,false);
  await get('editor').listeners.submit({preventDefault(){},submitter:get('saveBook')});
  assert.deepEqual(Array.from(saved.readers),['我']);
  assert.equal(saved.adultCategory,'科技');
  assert.equal(saved.childCategory,'');
});
