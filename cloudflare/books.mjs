export function canonicalIsbn(value) {
  const isbn = String(value || '').toUpperCase().replace(/[\s-]/g,'');
  if (!/^\d{9}[\dX]$/.test(isbn)) return isbn;
  const base = '978' + isbn.slice(0,9);
  const sum = [...base].reduce((total,c,i) => total + Number(c) * (i % 2 ? 3 : 1),0);
  return base + (10 - sum % 10) % 10;
}
const entities = {nbsp:' ',amp:'&',quot:'"',apos:"'",lt:'<',gt:'>'};
function text(html) {
  return html.replace(/<[^>]*>/g,' ').replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all,key) => {
    if (key[0] === '#') { const code = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2),16) : Number(key.slice(1)); return code <= 0x10ffff ? String.fromCodePoint(code) : ''; }
    return entities[key] ?? all;
  }).replace(/\s+/g,' ').trim();
}
function attribute(attrs,name) { return new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,'i').exec(attrs)?.slice(1).find(value => value !== undefined) || ''; }
export function parseNclRecord(html,isbn) {
  const rows = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(row => [...row[1].matchAll(/<t[dh]\b([^>]*)>([\s\S]*?)<\/t[dh]>/gi)].map(cell => ({
    label:attribute(cell[1],'aria-label') || attribute(cell[1],'data-th'), text:text(cell[2]),
    image:attribute(/<img\b([^>]*)>/i.exec(cell[2])?.[1] || '','src'),
  })));
  const fields = {}, editions = [];
  for (const row of rows) if (row.length === 2 && ['書名','作者','出版機構','副書名','副標題','主題','分類','主題詞','建議上架分類','簡介','內容簡介'].includes(row[0].label)) fields[row[0].label] = row[1].text;
  for (const row of rows) {
    const cells = Object.fromEntries(row.map(cell => [cell.label,cell]));
    const binding = cells['ISBN(裝訂方式)']?.text || '';
    const ids = binding.match(/97[89][\d-]{10,16}|\d[\d-]{8,12}[\dX]/g) || [];
    const number = ids.map(canonicalIsbn).find(id => /^97[89]\d{10}$/.test(id));
    if (!number || (isbn && number !== canonicalIsbn(isbn))) continue;
    if (!fields['書名']) throw responseError('NCL layout changed');
    const volume = /第\s*\d+\s*冊/.exec(binding)?.[0];
    let date = cells['出版年月']?.text || '';
    const roc = /^(\d{2,3})\/(\d{1,2})$/.exec(date);
    if (roc) date = `${Number(roc[1]) + 1911}-${roc[2].padStart(2,'0')}`;
    const price = /^NT\$\s*([\d,]+(?:\.\d+)?)$/.exec(cells['定價']?.text || '');
    const cover = cells['封面']?.image;
    const book = {title:fields['書名'] + (volume && !fields['書名'].includes(volume) ? ' ' + volume : ''),
      subtitle:fields['副書名'] || fields['副標題'], subjects:[fields['主題'],fields['分類'],fields['主題詞'],fields['建議上架分類']].filter(Boolean),
      description:fields['內容簡介'] || fields['簡介'],
      authors:fields['作者'] || '', publisher:fields['出版機構'] || '', date,
      price:price ? Number(price[1].replaceAll(',','')) : '', currency:'TWD',
      cover:cover && !cover.includes('no_cover') ? new URL(cover,'https://isbn.ncl.edu.tw/NEW_ISBNNet/').href : '',
      source:'國家圖書館', source_url:'https://isbn.ncl.edu.tw/NEW_ISBNNet/H30_SearchBooks.php?' + new URLSearchParams({Pact:'Search',Pval:number})};
    if (/EPUB|PDF|電子書|電子資源/i.test(binding)) book.format = '電子書';
    else if (/平裝|精裝|線裝|硬頁/.test(binding)) book.format = '實體書';
    if (isbn) return book;
    editions.push({...book,isbn:number});
  }
  return isbn ? {} : editions;
}
const sourceTimeoutMs = 6000;
const responseError = message => Object.assign(new Error(message),{reason:'response'});
async function request(url, options = {}) {
  const response = await fetch(url,{...options,headers:{'User-Agent':'ReadingPassbook/1.0',...options.headers}, signal:options.signal || AbortSignal.timeout(sourceTimeoutMs)});
  if (!response.ok && !(response.status >= 300 && response.status < 400 && options.redirect === 'manual')) {
    await response.body?.cancel();
    throw Object.assign(new Error('Source failed'),{code:response.status});
  }
  return response;
}
export function parseSanminRecord(html,isbn,url) {
  for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (attribute(script[1],'type') !== 'application/ld+json') continue;
    let data; try { data = JSON.parse(script[2]); } catch { continue; }
    for (const book of Array.isArray(data) ? data : [data,...(data['@graph'] || [])]) {
      if (canonicalIsbn(book.isbn) !== canonicalIsbn(isbn) || !book.name) continue;
      const names = value => (Array.isArray(value) ? value : [value]).filter(Boolean).map(v => typeof v === 'string' ? v : v.name || '').join('; ');
      // Structured offers contain sale prices. Read the explicitly labelled list price instead.
      const price = /定價\s*[：:]\s*NT\$\s*([\d,]+(?:\.\d+)?)/.exec(text(html));
      return {subtitle:names(book.alternativeHeadline),subjects:[book.genre,book.about,book.category,book.keywords].map(names).filter(Boolean),
        description:text(names(book.description)).slice(0,4000),title:text(book.name),authors:names(book.author),publisher:names(book.publisher),date:book.datePublished || '',
        cover:typeof book.image === 'string' && book.image.startsWith('https://') ? book.image : '',
        price:price ? Number(price[1].replaceAll(',','')) : '',currency:'TWD',source:'三民網路書店',source_url:url};
    }
  }
  return {};
}
export async function lookupSanmin(isbn,{signal = AbortSignal.timeout(sourceTimeoutMs)} = {}) {
  const html = await (await request('https://www.sanmin.com.tw/search?isbn=' + canonicalIsbn(isbn),{signal})).text();
  // Only actual search result cards; navigation and recommendations are unrelated books.
  const ids = [...new Set([...html.matchAll(/<div\b([^>]*)>/gi)].filter(m => attribute(m[1],'class').split(/\s+/).includes('sProduct')).map(m => /^Prod(\d+)$/.exec(attribute(m[1],'id'))?.[1]).filter(Boolean))];
  for (const id of ids.slice(0,3)) {
    const url = 'https://www.sanmin.com.tw/product/index/' + id;
    const book = parseSanminRecord(await (await request(url,{signal})).text(),isbn,url);
    if (book.title) return book;
  }
  if (!ids.length && !/共\s*0\s*筆|查無|沒有找到|找不到/.test(text(html))) throw responseError('Sanmin search layout changed');
  return {};
}
export async function lookupNcl(isbn,{title = false,signal = AbortSignal.timeout(sourceTimeoutMs)} = {}) {
  const base = 'https://isbn.ncl.edu.tw/NEW_ISBNNet/'; const cookies = new Map();
  async function read(path) {
    let url = new URL(path,base);
    for (let i = 0; i < 5; i++) {
      if (url.origin !== 'https://isbn.ncl.edu.tw') throw new Error('Unexpected NCL host');
      const response = await request(url.href,{signal,redirect:'manual',headers:{Cookie:[...cookies].map(([k,v]) => `${k}=${v}`).join('; ')}});
      const list = response.headers.getSetCookie?.() || [response.headers.get('Set-Cookie') || ''];
      for (const item of list) { const part = item.split(';')[0]; const index = part.indexOf('='); if (index > 0) cookies.set(part.slice(0,index),part.slice(index + 1)); }
      if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); url = new URL(response.headers.get('Location'),url); continue; }
      return response.text();
    }
    throw responseError('NCL redirect limit');
  }
  const html = await read('H30_SearchBooks.php?' + new URLSearchParams({Pact:'Search',Pval:title ? isbn : canonicalIsbn(isbn)}));
  const links = [...new Set([...html.matchAll(/<a\b([^>]*)>/gi)].map(m => attribute(m[1],'href').replaceAll('&amp;','&')).filter(link => link.startsWith('main_DisplayRecord.php?')))];
  if (!links.length && !/找到\s*0\s*筆/.test(text(html))) throw responseError('NCL search layout changed');
  if (title) {
    const results = await Promise.allSettled(links.slice(0,5).map(async link => parseNclRecord(await read(link),null)));
    const books = results.flatMap(result => result.value || []);
    if (links.length && !books.length) throw responseError('NCL editions unavailable');
    return books.slice(0,20);
  }
  for (const link of links.slice(0,3)) { const book = parseNclRecord(await read(link),isbn); if (book.title) return book; }
  return {};
}
async function googleBooks(q,signal,env) {
  const params = new URLSearchParams({q});
  if (env.GOOGLE_BOOKS_API_KEY) params.set('key',env.GOOGLE_BOOKS_API_KEY);
  const data = await (await request('https://www.googleapis.com/books/v1/volumes?' + params,{signal})).json();
  return data.items || [];
}
function googleRecord(item) {
  const v = item.volumeInfo;
  const sale = item.saleInfo?.listPrice || {};
  return {subtitle:v.subtitle,subjects:v.categories,description:v.description?.slice(0,4000),
    title:v.title,authors:(v.authors || []).join(', '),publisher:v.publisher || '',date:v.publishedDate || '',
    cover:(v.imageLinks?.thumbnail || '').replace(/^http:/,'https:'),price:sale.amount ?? '',currency:sale.currencyCode || 'TWD',
    source:'Google Books',...(item.saleInfo?.isEbook ? {format:'電子書'} : {})};
}
async function lookupGoogle(isbn,{signal,env}) {
  for (const item of await googleBooks('isbn:' + isbn,signal,env)) {
    if (item.volumeInfo?.title && item.volumeInfo.industryIdentifiers?.some(id => canonicalIsbn(id.identifier) === canonicalIsbn(isbn))) return googleRecord(item);
  }
  return {};
}
export async function searchTitles(title,env = {}) {
  const signal = AbortSignal.timeout(14000);
  const items = await googleBooks('intitle:' + title,AbortSignal.timeout(4500),env).catch(() => []);
  const books = items.filter(item => item.volumeInfo?.title).map(item => {
    const ids = item.volumeInfo.industryIdentifiers || [];
    const isbn = ids.map(id => canonicalIsbn(id.identifier || '')).find(id => /^97[89]\d{10}$/.test(id)) || '';
    return {...googleRecord(item),isbn};
  });
  return books.length ? books : lookupNcl(title,{title:true,signal});
}
async function lookupOpenLibrary(isbn,{signal}) {
  const key = 'ISBN:' + isbn;
  const data = (await (await request('https://openlibrary.org/api/books?' + new URLSearchParams({bibkeys:key,jscmd:'data',format:'json'}),{signal})).json())[key];
  return data?.title ? {subtitle:data.subtitle,subjects:data.subjects?.map(s => s.name || s),
    description:String(data.description?.value || data.description || data.excerpts?.[0]?.text || '').slice(0,4000),
    title:data.title,authors:(data.authors || []).map(a => a.name).join(', '),publisher:(data.publishers || []).map(p => p.name).join(', '),date:data.publish_date || '',cover:data.cover?.medium || '',source:'Open Library'} : {};
}

// Every source has one budget covering redirects, detail pages and response bodies.
// A quick fallback waits briefly for a preferred source, never its full timeout.
async function lookupSources(isbn,env,{timeoutMs,preferenceMs}) {
  const sources = /^978(?:957|986|626)/.test(isbn)
    ? [['三民網路書店',lookupSanmin],['國家圖書館',lookupNcl],['Google Books',lookupGoogle],['Open Library',lookupOpenLibrary]]
    // Sanmin also stocks imported books, so it backs up the international catalogues.
    : [['Google Books',lookupGoogle],['Open Library',lookupOpenLibrary],['三民網路書店',lookupSanmin]];
  const states = sources.map(() => ({controller:new AbortController(),done:false}));
  return new Promise(resolve => {
    let finished = false, preferenceTimer;
    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(preferenceTimer);
      const match = states.find(state => state.book?.title)?.book || {};
      const book = {isbn,title:'',authors:'',publisher:'',date:'',cover:'',price:'',currency:'TWD',source:'',...match,
        warnings:states.flatMap(state => state.warning ? [state.warning] : [])};
      book.cover ||= '/api/cover?isbn=' + isbn;
      book.lookup_status = book.title ? 'found' : book.warnings.length ? 'incomplete' : 'not_found';
      for (const state of states) {
        clearTimeout(state.timer);
        state.controller.abort();
      }
      resolve(book);
    }
    function check() {
      if (finished) return;
      const first = states.findIndex(state => state.book?.title);
      if (first >= 0) {
        if (states.slice(0,first).every(state => state.done)) finish();
        else preferenceTimer ??= setTimeout(finish,preferenceMs);
      } else if (states.every(state => state.done)) finish();
    }
    function settle(index,book,error) {
      const state = states[index];
      if (finished || state.done) return;
      state.done = true;
      clearTimeout(state.timer);
      state.book = book;
      if (error) {
        const code = error.code >= 100 && error.code <= 599 ? error.code : null;
        state.warning = {source:sources[index][0],code,reason:code === 429 ? 'quota' : code ? 'http'
          : error.name === 'TimeoutError' ? 'timeout' : error.reason || (error instanceof SyntaxError ? 'response' : 'network')};
      }
      check();
    }
    sources.forEach(([,lookup],index) => {
      const state = states[index];
      state.timer = setTimeout(() => {
        settle(index,null,Object.assign(new Error('Source timed out'),{name:'TimeoutError'}));
        state.controller.abort();
      },timeoutMs);
      Promise.resolve().then(() => lookup(isbn,{signal:state.controller.signal,env}))
        .then(book => settle(index,book),error => settle(index,null,error));
    });
  });
}

export function createBookLookup({timeoutMs = sourceTimeoutMs,preferenceMs = 350,cacheTtlMs = 6 * 60 * 60 * 1000,maxEntries = 128} = {}) {
  const cache = new Map(), pending = new Map();
  return async (value,env = {}) => {
    const isbn = canonicalIsbn(value), cached = cache.get(isbn);
    let book;
    if (cached?.expires > Date.now()) book = cached.book;
    else {
      cache.delete(isbn);
      let task = pending.get(isbn);
      if (!task) {
        task = lookupSources(isbn,env,{timeoutMs,preferenceMs}).then(result => {
          // Never cache an outage or a miss; the next scan can recover immediately.
          if (result.title) {
            cache.set(isbn,{book:result,expires:Date.now() + cacheTtlMs});
            if (cache.size > maxEntries) cache.delete(cache.keys().next().value);
          }
          return result;
        }).finally(() => pending.delete(isbn));
        pending.set(isbn,task);
      }
      book = await task;
    }
    return {...structuredClone(book),isbn:value};
  };
}
export const lookupBook = createBookLookup();
