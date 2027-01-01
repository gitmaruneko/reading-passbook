import test from 'node:test';
import assert from 'node:assert/strict';
import {createStore} from '../beta/sheets.mjs';
import worker from './beta.mjs';

function google() {
  const files = [], rows = [];
  const mock = {files,rows, status:0};
  mock.fetch = async (url,{headers,method,body}) => {
    assert.equal(headers.Authorization,'Bearer memory-only');
    assert.ok(!url.includes('memory-only'));
    const data = body && JSON.parse(body);
    if (mock.status) return Response.json({error:{errors:[{reason:mock.reason}]}},{status:mock.status});
    if (url.startsWith('https://www.googleapis.com/drive/v3/files')) {
      if (method === 'PATCH') {
        assert.equal(new URL(url).pathname,'/drive/v3/files/private');
        assert.deepEqual(Object.keys(data),['appProperties']);
        assert.deepEqual(Object.keys(data.appProperties),['readingPassbookMode']);
        Object.assign(files[0].appProperties,data.appProperties);
        return Response.json(files[0]);
      }
      if (method === 'GET') {
        assert.match(new URL(url).searchParams.get('q'),/'me' in owners and appProperties/);
        return Response.json({files});
      }
      assert.equal(data.name,'閱讀存摺');
      assert.equal(data.appProperties.readingPassbookBeta,'v1');
      assert.equal(data.permissions,undefined);
      files.push({...data,id:'private'});
      return Response.json(files[0]);
    }
    if (url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/private?fields=')) {
      return Response.json({sheets:mock.tabs ?? [{properties:{sheetId:0,sheetType:'GRID',title:'工作表1'},
        data:rows.length ? [{rowData:rows.map(() => ({}))}] : [{}]}]});
    }
    assert.ok(url.startsWith('https://sheets.googleapis.com/v4/spreadsheets/private/values/'));
    if (method === 'GET') return Response.json({range:'工作表1!A1:Y1000',values:rows.length ? rows : undefined});
    assert.match(url,/valueInputOption=RAW/);
    if (method === 'PUT') assert.equal(rows.length,0);
    else assert.match(url,/:append/);
    rows.push(data.values[0]);
    if (mock.lose) { mock.lose = false; throw Error('memory-only'); }
    return Response.json({});
  };
  mock.device = () => createStore('memory-only',3600,mock.fetch);
  return mock;
}
const book = {id:'a',title:'=1+1',isbn:'0123456789',notes:'<b>note</b>',readers:['我','孩子'],
  reading:'已讀完',finishedDate:'2026',cover:'data:image/png;base64,AAAA'};

test('a private cover survives a lost upload or Sheets response and loads on another device',async () => {
  const g = google();
  const jpeg = new Blob([Uint8Array.of(255,216,255,217)],{type:'image/jpeg'});
  const photo = {blob:jpeg};
  let folder, uploaded, generated = 0, creates = 0;
  const fetcher = async (url,options) => {
    const target = new URL(url);
    assert.equal(options.headers.Authorization,'Bearer memory-only');
    if (target.pathname.endsWith('/generateIds')) {
      generated++;
      return Response.json({ids:['cover_123']});
    }
    if (target.pathname === '/upload/drive/v3/files') {
      creates++;
      assert.equal(target.searchParams.get('uploadType'),'multipart');
      assert.match(options.headers['Content-Type'],/^multipart\/related; boundary=/);
      const body = await options.body.text();
      assert.match(body,/"id":"cover_123"/);
      assert.match(body,/"parents":\["covers_folder"\]/);
      assert.match(body,/Content-Type: image\/jpeg/);
      assert.doesNotMatch(body,/"permissions"/);
      if (uploaded) return Response.json({error:{}},{status:409});
      uploaded = true;
      throw new Error('Upload accepted, response lost');
    }
    if (target.pathname.endsWith('/files/cover_123')) {
      if (target.searchParams.get('alt') === 'media') return new Response(jpeg);
      return Response.json({id:'cover_123',mimeType:'image/jpeg',parents:['covers_folder'],
        appProperties:{readingPassbookCover:'private'},trashed:false});
    }
    if (target.pathname === '/drive/v3/files' && options.method === 'GET' && target.searchParams.get('q').includes('readingPassbookCovers')) {
      return Response.json({files:folder ? [folder] : []});
    }
    if (target.pathname === '/drive/v3/files' && options.method === 'POST' && JSON.parse(options.body).mimeType === 'application/vnd.google-apps.folder') {
      folder = {...JSON.parse(options.body),id:'covers_folder',shared:false};
      return Response.json(folder);
    }
    return g.fetch(url,options);
  };
  const a = createStore('memory-only',3600,fetcher), b = createStore('memory-only',3600,fetcher);
  await a.open(() => true);
  await assert.rejects(a.save(book,undefined,photo),/連線中斷/);
  assert.equal(g.rows.length,1);
  g.lose = true;
  await assert.rejects(a.save(book,undefined,photo),/連線中斷/);
  const saved = await a.save(book,undefined,photo);
  assert.equal(saved.cover,'drive:cover_123');
  assert.equal(generated,1);
  assert.equal(creates,2);
  assert.equal(g.rows.length,2);
  assert.deepEqual(await b.open(assert.fail),[saved]);
  assert.equal((await b.save({...saved,notes:'updated'},saved)).cover,saved.cover);
  assert.deepEqual(new Uint8Array(await (await b.readCover(saved.cover)).arrayBuffer()),new Uint8Array(await jpeg.arrayBuffer()));
});

test('private creation, RAW text, lost response, repeat, other device, sort, conflict and deletion',async () => {
  const g = google(), a = g.device(), b = g.device();
  const open = a.open(() => true);
  await assert.rejects(a.open(() => true),/正在處理/);
  assert.deepEqual(await open,[]);
  g.lose = true;
  await assert.rejects(a.save(book),/連線中斷/);
  const first = await a.save(book);
  assert.equal(first.cover,'');
  assert.equal(first.notes,book.notes);
  assert.equal(first.title,book.title);
  assert.equal(first.isbn,book.isbn);
  assert.equal(g.rows.length,2);
  assert.deepEqual(await b.open(assert.fail),[first]);
  await a.save({...book,id:'b'});
  g.rows.push(g.rows.splice(1,1)[0]);
  const edit = await a.save({...first,title:'修改'},first);
  await assert.rejects(b.save({...first,title:'舊版'},first),/已變更/);
  await assert.rejects(b.remove(first),/已變更/);
  await a.remove(edit);
  await a.remove(edit);
  g.rows.splice(1,g.rows.length-1,...g.rows.slice(1).reverse());
  assert.deepEqual((await b.load()).map(r=>r.id),['b']);
  await assert.rejects(a.save(book),/已變更/);
  assert.equal(g.files.length,1);
  a.close();
  await assert.rejects(a.load(),/已到期/);
});

test('cancel, trash, ambiguity, malformed data, simultaneous edits and API errors fail closed',async () => {
  const g = google(), a = g.device();
  await assert.rejects(a.open(() => false),/取消/);
  assert.equal(g.files.length,0);
  await a.open(() => true);
  g.files[0].trashed = true;
  await assert.rejects(g.device().open(assert.fail),/垃圾桶/);
  g.files[0].trashed = false;
  g.files.push({...g.files[0],id:'copy'});
  await assert.rejects(g.device().open(assert.fail),/多份/);
  await assert.rejects(a.load(),/多份/);
  g.files.pop();
  await a.save(book);
  const fork = [...g.rows[1]];
  fork[3] = '衝突版本';
  g.rows.push(fork);
  await assert.rejects(a.load(),/衝突/);
  g.rows.length = 0;
  await assert.rejects(a.load(),/標題列/);
  for (const [status,reason,message] of [[401,'',/授權/],[404,'',/找不到/],[403,'storageQuotaExceeded',/空間不足/]]) {
    Object.assign(g,{status,reason});
    await assert.rejects(a.load(),message);
  }
});

test('interrupted setup resumes only on confirmed empty file, retaining its ID',async () => {
  const g = google();
  const interrupted = createStore('memory-only',3600,(url,options) =>
    options.method === 'PUT' ? Response.json({}, {status:403}) : g.fetch(url,options));
  await assert.rejects(interrupted.open(() => true),/403/);
  assert.equal(g.files.length,1);
  await assert.rejects(g.device().open(() => false),/取消補上/);
  assert.equal(g.rows.length,0);
  const device = g.device();
  assert.deepEqual(await device.open(message => /原檔補上標題列/.test(message)),[]);
  assert.equal(g.files.length,1);
  assert.equal(g.rows.length,1);
  const first = await device.save(book);
  assert.deepEqual(await g.device().open(assert.fail),[first]);
});

test('recovery refuses other tabs, hidden data, malformed headers and concurrent changes',async () => {
  const g = google();
  await g.device().open(() => true);
  g.rows.length = 0;
  const properties = {sheetId:0,sheetType:'GRID',title:'工作表1'};
  for (const tabs of [[{properties},{properties}],[{properties,data:[{rowData:[{values:[{note:'note'}]}]}]}]]) {
    g.tabs = tabs;
    await assert.rejects(g.device().open(assert.fail),/無法確認/);
  }
  delete g.tabs;
  await assert.rejects(g.device().open(() => { g.rows.push(['keep']); return true; }),/無法確認/);
  await assert.rejects(g.device().open(assert.fail),/標題列/);
  assert.deepEqual(g.rows,[['keep']]);
});

test('separate API setup failures from consent failures without exposing Google response text',async () => {
  for (const [reason,code,expected] of [
    ['accessNotConfigured','',/Drive API 尚未啟用/],
    ['forbidden','ACCESS_TOKEN_SCOPE_INSUFFICIENT',/drive.file/],
    ['domainPolicy','',/組織政策/],
    ['insufficientFilePermissions','',/檔案權限/],
    ['forbidden','',/Drive API（403）拒絕存取/],
    ['forbidden','SERVICE_DISABLED',/Sheets API 尚未啟用/]
  ]) {
    const g = google();
    const store = createStore('memory-only',3600,async (url,options) => {
      if (code === 'SERVICE_DISABLED' && !url.startsWith('https://sheets.googleapis.com/')) return g.fetch(url,options);
      return Response.json({error:{message:'memory-only',errors:[{reason}],details:[{reason:code}]}},{status:403});
    });
    await assert.rejects(store.open(() => true),error => {
      assert.match(error.message,expected);
      assert.doesNotMatch(error.message,/memory-only/);
      return true;
    });
  }
});

test('beta exposes no private routes or D1',async () => {
  for (const path of ['records','auth/config','cover','backup','login']) {
    assert.equal((await worker.fetch(new Request('https://example.org/api/'+path),{})).status,404);
  }
});

test('beta rejects excess public lookup requests before contacting book sources',async () => {
  const keys = [];
  const env = {BOOK_LOOKUP_LIMIT:{limit:async ({key}) => {
    keys.push(key);
    return {success:false};
  }}};
  const request = path => new Request('https://example.org'+path,{headers:{'CF-Connecting-IP':'192.0.2.5'}});
  for (const path of ['/api/book?isbn=9789862342503','/api/books?title=reading']) {
    const reply = await worker.fetch(request(path),env);
    assert.equal(reply.status,429);
    assert.equal(reply.headers.get('Retry-After'),'60');
    assert.match((await reply.json()).error,/手動新增/);
  }
  assert.equal((await worker.fetch(request('/api/book?isbn=invalid'),env)).status,400);
  assert.deepEqual(keys,['192.0.2.5','192.0.2.5']);
});

test('reading mode is private file metadata, new users default personal and old users retain family',async () => {
  const g = google(), a = g.device(), b = g.device();
  await a.open(() => true);
  assert.equal(a.familyMode,false);
  assert.equal(g.files[0].appProperties.readingPassbookMode,'personal');
  const saved = await a.save(book);
  const rowsBefore = JSON.stringify(g.rows);
  await b.open(assert.fail);
  assert.equal(b.familyMode,false);
  await a.setFamilyMode(true);
  assert.equal(g.files[0].appProperties.readingPassbookBeta,'v1');
  assert.deepEqual(await b.load(),[saved]);
  assert.equal(b.familyMode,true);
  await b.setFamilyMode(false);
  assert.equal(JSON.stringify(g.rows),rowsBefore);
  await a.load();
  assert.equal(a.familyMode,false);
  delete g.files[0].appProperties.readingPassbookMode;
  const legacy = g.device();
  assert.deepEqual(await legacy.open(assert.fail),[saved]);
  assert.equal(legacy.familyMode,true);
  assert.equal(JSON.stringify(g.rows),rowsBefore);
  g.status = 503;
  await assert.rejects(legacy.setFamilyMode(false));
  assert.equal(legacy.familyMode,true);
});
