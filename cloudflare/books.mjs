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
  const fields = {};
  for (const row of rows) if (row.length === 2 && ['書名','作者','出版機構'].includes(row[0].label)) fields[row[0].label] = row[1].text;
  for (const row of rows) {
    const cells = Object.fromEntries(row.map(cell => [cell.label,cell]));
    const binding = cells['ISBN(裝訂方式)']?.text || '';
    const ids = binding.match(/97[89][\d-]{10,16}|\d[\d-]{8,12}[\dX]/g) || [];
    if (!ids.some(value => canonicalIsbn(value) === canonicalIsbn(isbn))) continue;
    if (!fields['書名']) throw new Error('NCL layout changed');
    const volume = /第\s*\d+\s*冊/.exec(binding)?.[0];
    let date = cells['出版年月']?.text || '';
    const roc = /^(\d{2,3})\/(\d{1,2})$/.exec(date);
    if (roc) date = `${Number(roc[1]) + 1911}-${roc[2].padStart(2,'0')}`;
    const price = /^NT\$\s*([\d,]+(?:\.\d+)?)$/.exec(cells['定價']?.text || '');
    const cover = cells['封面']?.image;
    return {title:fields['書名'] + (volume && !fields['書名'].includes(volume) ? ' ' + volume : ''),
      authors:fields['作者'] || '', publisher:fields['出版機構'] || '', date,
      price:price ? Number(price[1].replaceAll(',','')) : '', currency:'TWD',
      cover:cover && !cover.includes('no_cover') ? new URL(cover,'https://isbn.ncl.edu.tw/NEW_ISBNNet/').href : '',
      source:'國家圖書館', source_url:'https://isbn.ncl.edu.tw/NEW_ISBNNet/H30_SearchBooks.php?' + new URLSearchParams({Pact:'Search',Pval:canonicalIsbn(isbn)})};
  }
  return {};
}
async function request(url, options = {}) {
  const response = await fetch(url,{...options,headers:{'User-Agent':'ReadingPassbook/1.0',...options.headers}, signal:AbortSignal.timeout(10000)});
  if (!response.ok && !(response.status >= 300 && response.status < 400)) throw Object.assign(new Error('Source failed'),{code:response.status});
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
      return {title:text(book.name),authors:names(book.author),publisher:names(book.publisher),date:book.datePublished || '',
        cover:typeof book.image === 'string' && book.image.startsWith('https://') ? book.image : '',
        price:price ? Number(price[1].replaceAll(',','')) : '',currency:'TWD',source:'三民網路書店',source_url:url};
    }
  }
  return {};
}
export async function lookupSanmin(isbn) {
  const html = await (await request('https://www.sanmin.com.tw/search?isbn=' + canonicalIsbn(isbn))).text();
  // Only actual search result cards; navigation and recommendations are unrelated books.
  const ids = [...new Set([...html.matchAll(/<div\b[^>]*\bid=["']Prod(\d+)["'][^>]*\bclass=["']sProduct["']/gi)].map(m => m[1]))];
  for (const id of ids.slice(0,3)) {
    const url = 'https://www.sanmin.com.tw/product/index/' + id;
    const book = parseSanminRecord(await (await request(url)).text(),isbn,url);
    if (book.title) return book;
  }
  if (!ids.length && !/共\s*0\s*筆|查無|沒有找到|找不到/.test(text(html))) throw new Error('Sanmin search layout changed');
  return {};
}
export async function lookupNcl(isbn) {
  const base = 'https://isbn.ncl.edu.tw/NEW_ISBNNet/'; const cookies = new Map();
  async function read(path) {
    let url = new URL(path,base);
    for (let i = 0; i < 5; i++) {
      if (url.origin !== 'https://isbn.ncl.edu.tw') throw new Error('Unexpected NCL host');
      const response = await request(url.href,{redirect:'manual',headers:{Cookie:[...cookies].map(([k,v]) => `${k}=${v}`).join('; ')}});
      const list = response.headers.getSetCookie?.() || [response.headers.get('Set-Cookie') || ''];
      for (const item of list) { const part = item.split(';')[0]; const index = part.indexOf('='); if (index > 0) cookies.set(part.slice(0,index),part.slice(index + 1)); }
      if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); url = new URL(response.headers.get('Location'),url); continue; }
      return response.text();
    }
    throw new Error('NCL redirect limit');
  }
  const html = await read('H30_SearchBooks.php?' + new URLSearchParams({Pact:'Search',Pval:canonicalIsbn(isbn)}));
  const links = [...new Set([...html.matchAll(/<a\b([^>]*)>/gi)].map(m => attribute(m[1],'href').replaceAll('&amp;','&')).filter(link => link.startsWith('main_DisplayRecord.php?')))];
  if (!links.length && !/找到\s*0\s*筆/.test(text(html))) throw new Error('NCL search layout changed');
  for (const link of links.slice(0,3)) { const book = parseNclRecord(await read(link),isbn); if (book.title) return book; }
  return {};
}
export async function lookupBook(isbn,env = {}) {
  const book = {isbn,title:'',authors:'',publisher:'',date:'',cover:'',price:'',currency:'TWD',source:'',warnings:[]};
  const failed = (source,error) => {
    const code = error.code >= 100 && error.code <= 599 ? error.code : null;
    book.warnings.push({source,code,reason:code === 429 ? 'quota' : code ? 'http' : 'network'});
  };
  if (/^978(?:957|986|626)/.test(canonicalIsbn(isbn))) {
    try { Object.assign(book,await lookupSanmin(isbn)); } catch (error) { failed('三民網路書店',error); }
    if (!book.title) try { Object.assign(book,await lookupNcl(isbn)); } catch (error) { failed('國家圖書館',error); }
  }
  if (!book.title) {
    try {
      const params = new URLSearchParams({q:'isbn:' + isbn}); if (env.GOOGLE_BOOKS_API_KEY) params.set('key',env.GOOGLE_BOOKS_API_KEY);
      const data = await (await request('https://www.googleapis.com/books/v1/volumes?' + params)).json();
      for (const item of data.items || []) {
        const v = item.volumeInfo || {};
        if (!(v.industryIdentifiers || []).some(id => canonicalIsbn(id.identifier) === canonicalIsbn(isbn))) continue;
        const sale = item.saleInfo?.listPrice || {};
        Object.assign(book,{title:v.title || '',authors:(v.authors || []).join(', '),publisher:v.publisher || '',date:v.publishedDate || '',
          cover:(v.imageLinks?.thumbnail || '').replace(/^http:/,'https:'),price:sale.amount ?? '',currency:sale.currencyCode || 'TWD',source:'Google Books'});
        break;
      }
    } catch (error) { failed('Google Books',error); }
  }
  if (!book.title) {
    try {
      const key = 'ISBN:' + isbn;
      const data = (await (await request('https://openlibrary.org/api/books?' + new URLSearchParams({bibkeys:key,jscmd:'data',format:'json'}))).json())[key];
      if (data) Object.assign(book,{title:data.title || '',authors:(data.authors || []).map(a => a.name).join(', '),publisher:(data.publishers || []).map(p => p.name).join(', '),date:data.publish_date || '',cover:data.cover?.medium || '',source:'Open Library'});
    } catch (error) { failed('Open Library',error); }
  }
  book.cover ||= '/api/cover?isbn=' + isbn;
  book.lookup_status = book.title ? 'found' : book.warnings.length ? 'incomplete' : 'not_found';
  return book;
}
