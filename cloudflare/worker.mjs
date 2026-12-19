import {searchTitles, lookupBook, canonicalIsbn} from './books.mjs';
import {googleEnabled,googleChallenge,googleLogin,googleSession,googleLogout} from './google-auth.mjs';

const json = (data, status = 200, headers = {}) => Response.json(data, {status, headers:{'Cache-Control':'no-store', ...headers}});
const error = (message, status = 400) => Object.assign(new Error(message), {status});
const isbnPattern = /^(?:97[89]\d{10}|\d{9}[\dX])$/;
const maxBody = 16 * 1024 * 1024;
async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
export function imageType(bytes) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if ([137,80,78,71,13,10,26,10].every((n,i) => bytes[i] === n)) return 'image/png';
  if (String.fromCharCode(...bytes.slice(0,4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8,12)) === 'WEBP') return 'image/webp';
  return null;
}
function fromBase64(text) { return Uint8Array.from(atob(text), c => c.charCodeAt(0)); }
function base64(bytes) {
  let text = ''; for (let i = 0; i < bytes.length; i += 16384) text += String.fromCharCode(...bytes.slice(i,i + 16384));
  return btoa(text);
}
function withOptions(value) {
  const origin = value.origin ?? (value.library === true ? '圖書館' : '未指定');
  const format = value.format ?? '實體書';
  return {origin,format,library:origin === '圖書館',pen:format === '實體書' && value.pen === true,
    platform:format === '電子書' ? value.platform ?? '' : '',
    paid:String(value.paid ?? '').trim()};
}
export function validateRecord(value, id) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw error('紀錄格式不正確');
  const book = {};
  for (const key of ['isbn','title','authors','publisher','date','price','currency','reading','notes','cover','source','source_url']) {
    const item = value[key] ?? '';
    if (!['string','number'].includes(typeof item)) throw error('欄位格式不正確：' + key);
    book[key] = String(item).trim();
    if (book[key].length > (key === 'cover' ? 1400000 : 20000)) throw error('欄位內容過長：' + key);
  }
  if ((book.isbn && !isbnPattern.test(book.isbn)) || !book.title) throw error('書名必填，ISBN 可留空或填寫有效號碼');
  book.id = id || value.id || crypto.randomUUID();
  if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(book.id)) throw error('紀錄 ID 不正確');
  Object.assign(book,withOptions(value));
  if (!['未指定','自購','圖書館','贈書','其他'].includes(book.origin) || !['實體書','電子書'].includes(book.format)
      || !['','Kobo','博客來','Google Play 圖書'].includes(book.platform)
      || !/^(?:\d{1,10}(?:\.\d{1,2})?)?$/.test(book.paid)) throw error('書籍選項或實付金額不正確');
  book.currency ||= 'TWD'; book.reading ||= '待閱讀';
  const finished = value.finishedDate;
  if (book.reading === '已讀完' && finished != null && finished !== '') {
    if (typeof finished !== 'string' || !/^(?!0000)\d{4}(?:-\d{2}-\d{2})?$/.test(finished) ||
        (finished.length > 4 && (!Number.isFinite(Date.parse(finished)) || new Date(finished).toISOString().slice(0,10) !== finished))) {
      throw error('讀完日期不正確');
    }
    book.finishedDate = finished;
  }
  if (value.category != null && !['','繪本','其他書籍'].includes(value.category)) throw error('書籍分類不正確');
  if (value.readers != null && (!Array.isArray(value.readers) || value.readers.length > 2 || value.readers.some(reader => !['我','孩子'].includes(reader)))) throw error('閱讀者不正確');
  book.category = value.category || '';
  const categories = {adultCategory:['','科技','人文','生活','自然','教育','社會','其他'],childCategory:['','故事','知識','學習','其他']};
  for (const [key,choices] of Object.entries(categories)) {
    const at = key+'At';
    book[key] = value[key] ?? '';
    book[at] = value[at] ?? 0;
    if (!choices.includes(book[key]) || !Number.isSafeInteger(book[at]) || book[at] < 0) throw error('閱讀分類不正確');
  }
  book.readers = ['我','孩子'].filter(reader => (value.readers || []).includes(reader));
  if (book.cover.startsWith('data:')) {
    const match = /^data:(image\/(?:jpeg|png|webp|\*));base64,([A-Za-z0-9+/=]+)$/.exec(book.cover);
    if (!match) throw error('封面圖片格式不正確');
    let bytes;
    try { bytes = fromBase64(match[2]); } catch { throw error('封面圖片資料無效'); }
    if (bytes.length > 1024 * 1024) throw error('封面圖片超過 1 MiB');
    const mime = imageType(bytes);
    if (!mime || (match[1] !== 'image/*' && match[1] !== mime)) throw error('封面圖片格式不正確');
    // NCL sometimes labels inline covers as image/*.
    if (match[1] === 'image/*') book.cover = `data:${mime};base64,${match[2]}`;
  } else if (book.cover && !/^https?:\/\//.test(book.cover) && !/^\/api\/cover\?isbn=(?:97[89]\d{10}|\d{9}[\dX])$/.test(book.cover)) throw error('封面網址不正確');
  return book;
}
async function readJson(request) {
  if (!(request.headers.get('Content-Type') || '').startsWith('application/json')) throw error('請使用 JSON 格式');
  const reader = request.body?.getReader();
  if (!reader) throw error('請求內容不完整');
  const chunks = []; let size = 0;
  while (true) {
    const {done,value} = await reader.read(); if (done) break;
    size += value.length; if (size > maxBody) { await reader.cancel(); throw error('請求內容過大',413); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { throw error('JSON 格式不正確'); }
}
async function records(db) {
  const {results} = await db.prepare('SELECT payload, revision FROM records ORDER BY created_at DESC, rowid DESC').all();
  return results.map(row => {
    const book = JSON.parse(row.payload);
    return {...book,...withOptions(book),revision:row.revision};
  });
}
async function state(db) {
  const meta = await db.prepare("SELECT value FROM metadata WHERE key='database_id'").first();
  if (!meta) throw error('雲端資料庫尚未完成初始化',503);
  return {records:await records(db), database_id:meta.value, storage:'cloudflare-d1'};
}
async function importRecords(db, values) {
  if (!Array.isArray(values) || values.length > 20) throw error('每次最多搬移 20 筆紀錄');
  const books = values.map(value => validateRecord(value));
  // Same IDs and content make retries safe, including after an interrupted upload.
  const hash = await digest(JSON.stringify(books));
  const now = new Date().toISOString();
  const statements = books.slice().reverse().map(book => db.prepare(`
    INSERT OR IGNORE INTO records (id,payload,revision,created_at)
    SELECT ?,?,1,? WHERE NOT EXISTS (SELECT 1 FROM migrations WHERE digest=?)
    AND NOT EXISTS (SELECT 1 FROM deleted_records WHERE id=?)
  `).bind(book.id,JSON.stringify(book),now,hash,book.id));
  statements.push(db.prepare('INSERT OR IGNORE INTO migrations VALUES (?)').bind(hash));
  const result = await db.batch(statements);
  return result.slice(0,-1).reduce((sum,r) => sum + r.meta.changes,0);
}
function coverResponse(bytes, mime) {
  return new Response(bytes, {headers:{
    'Content-Type':mime, 'Cache-Control':'private, no-store',
    'Cross-Origin-Resource-Policy':'same-origin', 'X-Content-Type-Options':'nosniff',
  }});
}
async function cover(db, isbn) {
  isbn = canonicalIsbn(isbn);
  const cached = await db.prepare('SELECT mime,body FROM covers WHERE isbn=?').bind(isbn).first();
  if (cached) return coverResponse(new Uint8Array(cached.body), cached.mime);
  const urls = [];
  if (isbn.startsWith('978')) { const stem = isbn.slice(3,12); urls.push(`https://cdnec.sanmin.com.tw/product_images/${stem.slice(0,3)}/${stem}.jpg`); }
  urls.push(`https://covers.openlibrary.org/b/isbn/${isbn}-M.jpg?default=false`);
  for (const url of urls) {
    try {
      const response = await fetch(url,{headers:{'User-Agent':'ReadingPassbook/1.0'},signal:AbortSignal.timeout(6000)});
      if (!response.ok) { await response.body?.cancel(); continue; }
      if (Number(response.headers.get('Content-Length')) > 1024 * 1024) { await response.body?.cancel(); continue; }
      const bytes = new Uint8Array(await response.arrayBuffer()); const mime = imageType(bytes);
      if (!mime || bytes.length <= 300 || bytes.length > 1024 * 1024) continue;
      await db.prepare('INSERT OR REPLACE INTO covers VALUES (?,?,?)').bind(isbn,mime,bytes.buffer).run();
      return coverResponse(bytes, mime);
    } catch {}
  }
  return new Response('Cover unavailable',{status:404,headers:{'Cache-Control':'no-store'}});
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url); const path = url.pathname;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      if (!env.DB) throw error('D1 資料庫尚未連接',503);
      const useGoogle = googleEnabled(env);
      if (request.method === 'GET' && path === '/api/auth/config') return json({provider:useGoogle ? 'google' : 'code'});
      if (request.method === 'GET' && path === '/api/auth/google/challenge' && useGoogle) {
        const challenge = await googleChallenge(request,env);
        return json({nonce:challenge.nonce,client_id:challenge.client_id},200,{'Set-Cookie':challenge.cookie});
      }
      if (request.method === 'POST' && path === '/api/login/google' && useGoogle) {
        const value = await readJson(request);
        const login = await googleLogin(request,env,value?.credential);
        const response = json({ok:true});
        response.headers.append('Set-Cookie',login.sessionCookie);
        response.headers.append('Set-Cookie',login.clearChallenge);
        return response;
      }
      if (request.method === 'POST' && path === '/api/logout' && useGoogle) {
        if (request.headers.get('Origin') !== url.origin) throw error('請求來源無效',403);
        return json({ok:true},200,{'Set-Cookie':googleLogout(request)});
      }
      if (request.method === 'GET' && path === '/api/book') {
        const isbn = url.searchParams.get('isbn') || '';
        if (!isbnPattern.test(isbn)) throw error('Invalid ISBN');
        const canonical = canonicalIsbn(isbn);
        const cacheKey = new Request(url.origin + '/api/book?isbn=' + canonical);
        // Only public catalogue data is cached, never a user's reading records.
        let cached;
        try { cached = await caches.default.match(cacheKey); } catch {}
        if (cached) return json({...await cached.json(),isbn});
        const book = await lookupBook(canonical,env);
        if (book.title) {
          try { await caches.default.put(cacheKey,json(book,200,{'Cache-Control':'public, max-age=21600'})); } catch {}
        }
        return json({...book,isbn});
      }
      if (useGoogle) {
        if (!await googleSession(request,env)) return json({error:'請使用 Google 登入閱讀存摺'},401);
      } else {
        if (typeof env.ACCESS_CODE !== 'string' || env.ACCESS_CODE.length < 24) throw error('尚未設定雲端存取碼',503);
        const session = await digest('reading-session:v1:' + env.ACCESS_CODE);
        if (request.method === 'POST' && path === '/api/login') {
          const value = await readJson(request);
          if (!equal(value?.code,env.ACCESS_CODE)) return json({error:'存取碼不正確'},401);
          return json({ok:true},200,{'Set-Cookie':`reading_session=${session}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=31536000${url.protocol === 'https:' ? '; Secure' : ''}`});
        }
        const cookie = (request.headers.get('Cookie') || '').split(';').map(item => item.trim()).find(item => item.startsWith('reading_session='))?.slice(16) || '';
        if (!equal(cookie,session)) return json({error:'請輸入閱讀存摺的存取碼'},401);
      }
      if (request.method === 'GET' && path === '/api/books') {
        const title = (url.searchParams.get('title') || '').trim();
        if (!title || title.length > 160) throw error('請輸入書名（最多 160 字）');
        try { return json({books:await searchTitles(title,env)}); }
        catch { throw error('書名搜尋暫時無法使用，請稍後再試或手動新增。',503); }
      }
      // Imported covers and public catalogue images share the same ISBN table.
      if (request.method === 'GET' && path === '/api/cover') {
        const isbn = url.searchParams.get('isbn') || '';
        if (!isbnPattern.test(isbn)) throw error('Invalid ISBN');
        return await cover(env.DB,isbn);
      }
      if (request.method === 'GET' && path === '/api/records') return json(await state(env.DB));
      if (request.method === 'GET' && path === '/api/backup') {
        const data = await state(env.DB);
        const {results:covers} = await env.DB.prepare('SELECT isbn,mime,body FROM covers').all();
        const {results:deleted} = await env.DB.prepare('SELECT id FROM deleted_records').all();
        return json({format:'reading-passbook-v2',...data,covers:covers.map(c => ({isbn:c.isbn,mime:c.mime,base64:base64(new Uint8Array(c.body))})),deleted_records:deleted},200,{
          'Content-Disposition':'attachment; filename="reading-passbook.json"',
        });
      }
      if (request.method === 'POST' && path === '/api/records/import') {
        const value = await readJson(request);
        const imported = await importRecords(env.DB,value?.records);
        return json({...await state(env.DB), imported});
      }
      if (request.method === 'POST' && path === '/api/covers/import') {
        const value = await readJson(request);
        if (!Array.isArray(value?.covers) || value.covers.length > 20) throw error('每次最多搬移 20 張封面');
        const statements = value.covers.map(item => {
          if (!isbnPattern.test(item.isbn) || typeof item.base64 !== 'string' || item.base64.length > 1400000) throw error('封面資料不正確');
          const bytes = fromBase64(item.base64);
          if (!imageType(bytes) || imageType(bytes) !== item.mime || bytes.length > 1024 * 1024) throw error('封面圖片不正確');
          return env.DB.prepare('INSERT OR IGNORE INTO covers VALUES (?,?,?)').bind(item.isbn,item.mime,bytes.buffer);
        });
        if (statements.length) await env.DB.batch(statements);
        return json({ok:true});
      }
      if (request.method === 'POST' && path === '/api/tombstones/import') {
        const value = await readJson(request);
        if (!Array.isArray(value?.deleted_records) || value.deleted_records.length > 20) throw error('每次最多搬移 20 筆刪除標記');
        const statements = value.deleted_records.map(item => {
          if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(item?.id || '')) throw error('刪除標記不正確');
          return env.DB.prepare('INSERT OR IGNORE INTO deleted_records SELECT ? WHERE NOT EXISTS (SELECT 1 FROM records WHERE id=?)').bind(item.id,item.id);
        });
        if (statements.length) await env.DB.batch(statements);
        return json({ok:true});
      }
      const match = /^\/api\/records\/([A-Za-z0-9_.:-]{1,100})$/.exec(path);
      if ((path === '/api/records' && request.method === 'POST') || (match && request.method === 'PUT')) {
        const value = await readJson(request); const book = validateRecord(value,match?.[1]);
        let revision = 1;
        if (match) {
          if (!Number.isInteger(value.revision)) throw error('紀錄版本不正確');
          // Clients loaded before the category upgrade omit these keys on edit.
          const omitted = ['adultCategory','childCategory'].filter(key => !(key in value));
          if (omitted.length || !('format' in value) || !('paid' in value) || !('finishedDate' in value)) {
            const row = await env.DB.prepare('SELECT payload FROM records WHERE id=? AND revision=?').bind(book.id,value.revision).first();
            if (row) {
              const previous = JSON.parse(row.payload);
              if (!('reading' in value)) book.reading = previous.reading || book.reading;
              if (!('finishedDate' in value) && book.reading === '已讀完' && previous.finishedDate) {
                book.finishedDate = previous.finishedDate;
              }
              if (!('paid' in value)) book.paid = previous.paid ?? '';
              if (!('format' in value)) {
                const old = withOptions(previous);
                for (const key of ['format','platform','pen']) book[key] = old[key];
                if (!('origin' in value) && old.library === book.library) book.origin = old.origin;
              }
              for (const key of omitted) {
                book[key] = previous[key] || '';
                book[key+'At'] = previous[key+'At'] || 0;
              }
            }
          }
          revision = value.revision + 1;
          const result = await env.DB.prepare('UPDATE records SET payload=?,revision=revision+1 WHERE id=? AND revision=?').bind(JSON.stringify(book),book.id,value.revision).run();
          if (!result.meta.changes) throw error('這筆紀錄已在其他裝置更新或刪除，請重新載入後再編輯。',409);
        } else {
          const result = await env.DB.prepare('INSERT OR IGNORE INTO records VALUES (?,?,1,?)').bind(book.id,JSON.stringify(book),new Date().toISOString()).run();
          if (!result.meta.changes) throw error('紀錄 ID 已存在，請重新載入確認。',409);
        }
        return json({record:{...book,revision}},match ? 200 : 201);
      }
      if (match && request.method === 'DELETE') {
        const value = await readJson(request);
        if (!Number.isInteger(value?.revision)) throw error('紀錄版本不正確');
        const result = await env.DB.batch([
          env.DB.prepare('INSERT OR IGNORE INTO deleted_records SELECT id FROM records WHERE id=? AND revision=?').bind(match[1],value.revision),
          env.DB.prepare('DELETE FROM records WHERE id=? AND revision=?').bind(match[1],value.revision),
        ]);
        if (!result[1].meta.changes) throw error('紀錄已在其他裝置更新或刪除，請重新載入。',409);
        return json({ok:true});
      }
      return json({error:'找不到此功能'},404);
    } catch (failure) {
      if (!failure.status) console.error('Worker request failed',failure.name);
      return json({error:failure.status ? failure.message : '雲端服務暫時無法完成操作，資料尚未變更，請稍後重試。'}, failure.status || 500);
    }
  },
};
