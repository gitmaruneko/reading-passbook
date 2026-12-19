import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {searchTitles,parseNclRecord,parseSanminRecord,lookupSanmin,canonicalIsbn} from './books.mjs';
import {validateRecord} from './worker.mjs';

test('category and reader validation preserves legacy records and rejects unsupported values', () => {
  const book = {isbn:'9789865730918',title:'Book'};
  assert.equal(validateRecord(book).category,''); assert.deepEqual(validateRecord(book).readers,[]);
  assert.deepEqual(validateRecord({...book,category:'繪本',readers:['孩子','我']}).readers,['我','孩子']);
  assert.throws(() => validateRecord({...book,category:'未知分類'}));
  assert.throws(() => validateRecord({...book,readers:'我'}));
  assert.throws(() => validateRecord({...book,readers:['別人']}));
});

test('NCL wildcard covers are saved with their detected type without bypassing image checks', () => {
  const book = {isbn:'9789864597321',title:'Book'};
  const jpeg = Buffer.from([255,216,255,224]).toString('base64');
  const cover = `data:image/*;base64,${jpeg}`;
  assert.equal(validateRecord({...book,cover}).cover,`data:image/jpeg;base64,${jpeg}`);
  assert.throws(() => validateRecord({...book,cover:'data:image/*;base64,PHN2Zz4='}), /封面圖片格式/);
  assert.throws(() => validateRecord({...book,cover:`data:image/png;base64,${jpeg}`}), /封面圖片格式/);
  const oversized = Buffer.alloc(1024 * 1024 + 1, Buffer.from([255,216,255]));
  assert.throws(() => validateRecord({...book,cover:'data:image/*;base64,' + oversized.toString('base64')}), /超過 1 MiB/);
});

test('Google title search returns version-specific metadata including an ISBN-free candidate',async t => {
  t.mock.method(globalThis,'fetch',async url => {
    assert.equal(new URL(url).searchParams.get('q'),'intitle:故事');
    return Response.json({items:[
      {volumeInfo:{title:'故事',authors:['作者'],industryIdentifiers:[{identifier:'986573091X'}]},
        saleInfo:{isEbook:true,listPrice:{amount:200,currencyCode:'TWD'}}},
      {volumeInfo:{title:'故事集'}}
    ]});
  });
  const [ebook,other] = await searchTitles('故事');
  assert.equal(ebook.isbn,'9789865730918');
  assert.equal(ebook.format,'電子書');
  assert.equal(ebook.price,200);
  assert.equal(other.isbn,'');
  assert.equal(other.price,'');
});

test('Sanmin verifies the product ISBN and uses list price instead of sale price', async t => {
  const product = `<script type="application/ld+json">${JSON.stringify({
    '@type':'Book',isbn:'9789865730918',name:'戰爭來的那一天',author:[{name:'作者'}],
    genre:'故事',description:'兒童繪本',publisher:[{name:'水滴'}],datePublished:'2018-05-08',offers:{price:306}
  })}</script><div>定價</div>：NT$ 340 元`;
  const book = parseSanminRecord(product,'986573091X','https://www.sanmin.com.tw/product/index/123');
  assert.equal(book.title,'戰爭來的那一天'); assert.equal(book.price,340);
  assert.deepEqual(book.subjects,['故事']); assert.equal(book.description,'兒童繪本');
  assert.equal(book.authors,'作者'); assert.equal(book.publisher,'水滴');
  assert.deepEqual(parseSanminRecord(product,'9789862942086','unused'),{});
  const urls = [];
  t.mock.method(globalThis,'fetch',async url => {
    urls.push(String(url));
    return new Response(urls.length === 1 ? '<a href="/product/index/999">推薦書</a><div id="Prod123" class="sProduct">' : product);
  });
  assert.equal((await lookupSanmin('9789865730918')).price,340);
  assert.equal(urls.length,2); assert.match(urls[1],/\/123$/);
});

test('NCL parser keeps the exact ISBN volume, price, ROC date and author', () => {
  const html = `<table><tr><td aria-label="書名">書名</td><td>升級專家&nbsp;</td></tr>
  <tr><td aria-label="作者">作者</td><td>暗魔師著</td></tr><tr><td aria-label="出版機構">出版機構</td><td>先創文化</td></tr>
  <tr><td aria-label="ISBN(裝訂方式)">9789862342497 (第9冊：平裝)</td><td aria-label="定價">NT$150</td></tr>
  <tr><td aria-label="ISBN(裝訂方式)">9789862342503 (第10冊：平裝)</td><td aria-label="定價">NT$170</td><td aria-label="出版年月">98/04</td></tr></table>`;
  const versions = parseNclRecord(html.replace('第10冊：平裝','第10冊：EPUB'),null);
  assert.deepEqual(versions.map(b => [b.isbn,b.format,b.price]),[['9789862342497','實體書',150],['9789862342503','電子書',170]]);
  const book = parseNclRecord(html,'9789862342503');
  assert.equal(book.title,'升級專家 第10冊'); assert.equal(book.price,170);
  assert.equal(book.date,'2009-04'); assert.equal(book.authors,'暗魔師著');
  assert.deepEqual(parseNclRecord(html,'9789862342510'),{});
  assert.equal(canonicalIsbn('0140328726'),'9780140328721');
});

test('real Workers runtime and D1 preserve auth, CRUD, migration, covers and backup', async t => {
  const code = 'local-test-code-only-1234567890';
  const mf = new Miniflare(await convertV4MiniflareOptions({name:'app',modules:[
    {type:'ESModule',path:'cloudflare/worker.mjs'}, {type:'ESModule',path:'cloudflare/books.mjs'},
    {type:'ESModule',path:'cloudflare/google-auth.mjs'}],
    compatibilityDate:'2026-12-15', d1Databases:{DB:'test-library'},bindings:{ACCESS_CODE:code},cf:false}));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const sql = await readFile(new URL('migrations/0001_library.sql',import.meta.url),'utf8');
  for (const statement of sql.split(';').filter(s => s.trim())) await db.prepare(statement).run();
  let cookie = '';
  async function request(path,method = 'GET',value) {
    const response = await mf.dispatchFetch('https://test.example' + path,{method,headers:{Cookie:cookie,'Content-Type':'application/json'},
      ...(value === undefined ? {} : {body:JSON.stringify(value)})});
    if (response.headers.has('Set-Cookie')) cookie = response.headers.get('Set-Cookie').split(';')[0];
    return response;
  }
  const caches = await mf.getCaches();
  await caches.default.put('https://test.example/api/book?isbn=9789865730918',new Response(JSON.stringify({
    isbn:'9789865730918',title:'公開書目快取',lookup_status:'found',warnings:[],
  }),{headers:{'Content-Type':'application/json','Cache-Control':'public, max-age=21600'}}));
  const cachedBook = await (await request('/api/book?isbn=986573091X')).json();
  assert.equal(cachedBook.title,'公開書目快取');
  assert.equal(cachedBook.isbn,'986573091X');
  assert.equal((await request('/api/records')).status,401);
  assert.equal((await request('/api/backup')).status,401);
  assert.equal((await request('/api/cover?isbn=9789865730918')).status,401);
  assert.equal((await request('/api/login','POST',{code:'wrong'})).status,401);
  const login = await request('/api/login','POST',{code});
  assert.equal(login.status,200); assert.match(login.headers.get('Set-Cookie'),/HttpOnly/);
  assert.match(login.headers.get('Set-Cookie'),/Secure/);
  assert.doesNotMatch(cookie,new RegExp(code));
  const first = await (await request('/api/records')).json();
  assert.equal(first.storage,'cloudflare-d1'); assert.equal(first.records.length,0);
  const book = {id:'old-id',isbn:'9789865730918',title:'戰爭來的那天',library:true,price:'340',notes:'原始筆記',adultCategory:'人文',childCategory:'故事',childCategoryAt:123,category:'繪本',readers:['我','孩子'],
    reading:'已讀完',finishedDate:'2024-02-29'};
  assert.equal((await (await request('/api/records/import','POST',{records:[book]})).json()).imported,1);
  assert.equal((await (await request('/api/records/import','POST',{records:[book]})).json()).imported,0);
  const {adultCategory,childCategory,childCategoryAt,finishedDate,...legacy} = book;
  const saved = await (await request('/api/records/old-id','PUT',{...legacy,revision:1,notes:'已更新'})).json();
  assert.equal(saved.record.revision,2); assert.equal(saved.record.library,true);
  assert.equal(saved.record.category,'繪本'); assert.deepEqual(saved.record.readers,['我','孩子']);
  assert.equal((await request('/api/records/old-id','PUT',{...book,revision:1})).status,409);
  assert.equal((await request('/api/records/old-id','DELETE',{revision:1})).status,409);
  const image = new Uint8Array([255,216,255,...Array(400).fill(120)]);
  await db.prepare('INSERT INTO covers VALUES (?,?,?)').bind(book.isbn,'image/jpeg',image.buffer).run();
  const cover = await request('/api/cover?isbn=' + book.isbn);
  assert.equal(cover.status,200); assert.equal(cover.headers.get('Content-Type'),'image/jpeg');
  assert.equal(cover.headers.get('Cache-Control'),'private, no-store');
  assert.equal(cover.headers.get('Cross-Origin-Resource-Policy'),'same-origin');
  assert.equal((await cover.arrayBuffer()).byteLength,image.length);
  const backupResponse = await request('/api/backup');
  assert.match(backupResponse.headers.get('Content-Disposition'),/\.json/);
  const backup = await backupResponse.json();
  assert.equal(backup.records[0].finishedDate,'2024-02-29');
  assert.equal(validateRecord(backup.records[0]).finishedDate,'2024-02-29');
  assert.throws(() => validateRecord({...book,finishedDate:'2025-02-29'}));
  assert.equal(validateRecord({...book,reading:'尚未讀完'}).finishedDate,undefined);
  assert.equal(backup.records[0].notes,'已更新'); assert.equal(backup.covers.length,1);
  assert.equal(backup.records[0].adultCategory,adultCategory);
  assert.equal(backup.records[0].childCategory,childCategory);
  assert.equal(backup.records[0].childCategoryAt,childCategoryAt);
  assert.equal(backup.records[0].category,'繪本'); assert.deepEqual(backup.records[0].readers,['我','孩子']);
  assert.equal((await request('/api/records/old-id','DELETE',{revision:2})).status,200);
  await request('/api/records/import','POST',{records:[{...book,notes:'另一份舊備份'}]});
  assert.equal((await (await request('/api/records')).json()).records.length,0);
  assert.equal((await request('/api/tombstones/import','POST',{deleted_records:[{id:'already-deleted'}]})).status,200);
  assert.equal((await (await request('/api/records/import','POST',{records:[{...book,id:'already-deleted'}]})).json()).imported,0);
  assert.equal((await request('/api/covers/import','POST',{covers:[{isbn:'9789862942086',mime:'image/jpeg',base64:Buffer.from(image).toString('base64')}]})).status,200);
  assert.equal((await request('/api/cover?isbn=9789862942086')).status,200);
  assert.equal((await mf.dispatchFetch('https://test.example/api/cover?isbn=9789862942086')).status,401);
  const created = await (await request('/api/records','POST',{...book,id:'new-id'})).json();
  assert.equal(created.record.title,book.title);
  const again = await (await request('/api/records')).json();
  assert.equal(again.database_id,first.database_id);
  const input = {title:'無書號',format:'電子書',origin:'圖書館',platform:'Kobo',pen:true,reading:'已讀完',finishedDate:'2025-12-31'};
  const {record} = await (await request('/api/records','POST',input)).json();
  assert.ok(record.id);
  assert.equal(record.isbn,'');
  assert.equal(record.library,true);
  assert.equal(record.pen,false);
  const data = await (await request('/api/backup')).json();
  const restored = data.records.find(b => b.id === record.id);
  assert.equal(restored.finishedDate,'2025-12-31');
  assert.deepEqual(restored,record);
  const copy = {...restored,id:'restored'};
  await request('/api/records/import','POST',{records:[copy]});
  const result = await (await request('/api/records')).json();
  assert.deepEqual(result.records.find(b => b.id === copy.id),copy);
  for (const invalid of ['0000','202','2024-12','2024-02-30']) {
    assert.throws(() => validateRecord({...record,finishedDate:invalid}));
  }
  const edit = await (await request('/api/records/restored','PUT',{...copy,finishedDate:'2021'})).json();
  assert.equal(edit.record.finishedDate,'2021');
  const snapshot = await (await request('/api/backup')).json();
  const yearOnly = snapshot.records.find(b => b.id === copy.id);
  assert.equal(yearOnly.finishedDate,'2021');
  await request('/api/records/import','POST',{records:[{...yearOnly,id:'year-copy'}]});
  const reloaded = await (await request('/api/records')).json();
  assert.equal(reloaded.records.find(b => b.id === 'year-copy').finishedDate,'2021');
  const cleared = await (await request('/api/records/restored','PUT',{...yearOnly,finishedDate:''})).json();
  assert.equal(cleared.record.reading,'已讀完');
  assert.equal(cleared.record.finishedDate,undefined);
  assert.equal((await request('/api/records','POST',{title:' '})).status,400);
  assert.equal((await request('/api/records','POST',{title:'書',origin:'自購',paid:'-5'})).status,400);
});
