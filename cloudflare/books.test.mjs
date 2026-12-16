import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBookLookup,lookupNcl,lookupSanmin} from './books.mjs';

const isbn = '9789865730918';
const google = title => Response.json({items:[{volumeInfo:{title,industryIdentifiers:[{identifier:isbn}]}}]});
const product = `<script type="application/ld+json">${JSON.stringify({isbn,name:'三民書目'})}</script>`;
const never = () => new Promise(() => {});

test('a fast fallback returns and aborts slow sources without waiting for their deadlines', async t => {
  const signals = [];
  t.mock.method(globalThis,'fetch',async (url,{signal}) => {
    if (String(url).includes('googleapis')) return google('快速書目');
    signals.push(signal);
    return never();
  });
  const book = await createBookLookup({timeoutMs:1000,preferenceMs:0})(isbn);
  assert.equal(book.title,'快速書目');
  assert.equal(book.lookup_status,'found');
  assert.deepEqual(book.warnings,[]); // Cancelled losing sources are not failures.
  assert.ok(signals.every(signal => signal.aborted));
});

test('a preferred Taiwan source can finish within the short grace period', async t => {
  let release;
  const search = new Promise(resolve => { release = resolve; });
  t.mock.method(globalThis,'fetch',async url => {
    if (String(url).includes('/search?')) return search;
    if (String(url).includes('/product/')) return new Response(product);
    if (String(url).includes('googleapis')) {
      // Resolve the preferred source after the fallback is available.
      setTimeout(() => release(new Response('<div class="sProduct extra" id="Prod123">')),5);
      return google('Google 書目');
    }
    return never();
  });
  const book = await createBookLookup({preferenceMs:100})(isbn);
  assert.equal(book.title,'三民書目');
  assert.equal(book.source,'三民網路書店');
});

test('one deadline includes search, detail pages and stalled response bodies', async t => {
  const signals = [];
  t.mock.method(globalThis,'fetch',async (url,{signal}) => {
    signals.push(signal);
    if (String(url).includes('/search?')) return new Response('<div id="Prod123" class="sProduct">');
    if (String(url).includes('/product/')) return new Response(new ReadableStream({start() {}}));
    return never();
  });
  const book = await createBookLookup({timeoutMs:20})(isbn);
  assert.equal(book.lookup_status,'incomplete');
  assert.equal(book.warnings.length,4);
  assert.ok(book.warnings.every(warning => warning.reason === 'timeout'));
  assert.equal(signals[0],signals.at(-1)); // Sanmin search and detail share a signal.
  assert.ok(signals.every(signal => signal.aborted));
});

test('layout, JSON, HTTP quota and network failures have distinct reasons', async t => {
  t.mock.method(globalThis,'fetch',async url => {
    if (String(url).includes('sanmin')) return new Response('<html>Unexpected page</html>');
    if (String(url).includes('ncl')) throw new TypeError('fetch failed');
    if (String(url).includes('googleapis')) return new Response('',{status:429});
    return new Response('{bad json');
  });
  const book = await createBookLookup()(isbn);
  assert.equal(book.lookup_status,'incomplete');
  assert.deepEqual(book.warnings.map(w => w.reason),['response','network','quota','response']);
  assert.equal(book.warnings[2].code,429);
});

test('parallel ISBN-10/13 requests share work and successful books are cached without shared mutation', async t => {
  let calls = 0;
  t.mock.method(globalThis,'fetch',async url => {
    calls++;
    return String(url).includes('googleapis') ? google('快取書目') : Response.json({});
  });
  const lookup = createBookLookup();
  const [first,second] = await Promise.all([lookup(isbn),lookup('986573091X')]);
  const initialCalls = calls;
  first.title = 'edited'; first.warnings.push({reason:'edited'});
  assert.equal(second.isbn,'986573091X');
  assert.equal(second.title,'快取書目');
  const cached = await lookup(isbn);
  assert.equal(cached.title,'快取書目');
  assert.ok(cached.warnings.every(w => w.reason !== 'edited'));
  assert.equal(calls,initialCalls);
  assert.equal(initialCalls,4);
});

test('misses and outages are never cached, and an expired success is refreshed', async t => {
  let healthy = false, calls = 0;
  t.mock.method(globalThis,'fetch',async url => {
    calls++;
    if (!healthy) throw new TypeError('offline');
    return String(url).includes('googleapis') ? google('已恢復') : Response.json({});
  });
  const lookup = createBookLookup({cacheTtlMs:0});
  assert.equal((await lookup(isbn)).lookup_status,'incomplete');
  healthy = true;
  assert.equal((await lookup(isbn)).title,'已恢復');
  assert.equal(calls,8);
  await lookup(isbn);
  assert.equal(calls,12);
  const missing = createBookLookup();
  t.mock.method(globalThis,'fetch',async url => new Response(String(url).includes('sanmin') ? '共 0 筆' : String(url).includes('ncl') ? '找到 0 筆' : '{}'));
  assert.equal((await missing(isbn)).lookup_status,'not_found');
  assert.equal((await missing(isbn)).lookup_status,'not_found');
});

test('international ISBNs fall back to Sanmin when Google and Open Library miss', async t => {
  const foreign = '9780071203715';
  t.mock.method(globalThis,'fetch',async url => {
    if (String(url).includes('googleapis')) return new Response('',{status:429});
    if (String(url).includes('/search?')) return new Response('<div class="sProduct" id="Prod400041">');
    if (String(url).includes('/product/')) return new Response(`<script type="application/ld+json">${JSON.stringify({isbn:foreign,name:'Six-Way Paragraphs'})}</script>`);
    return Response.json({});
  });
  const book = await createBookLookup()(foreign);
  assert.equal(book.title,'Six-Way Paragraphs');
  assert.equal(book.source,'三民網路書店');
});

test('Google results must match the scanned ISBN even when their response is fastest', async t => {
  t.mock.method(globalThis,'fetch',async url => String(url).includes('googleapis')
    ? Response.json({items:[{volumeInfo:{title:'Wrong book',industryIdentifiers:[{identifier:'9780140328721'}]}}]})
    : new Response(String(url).includes('sanmin') ? '共 0 筆' : String(url).includes('ncl') ? '找到 0 筆' : '{}'));
  assert.equal((await createBookLookup()(isbn)).lookup_status,'not_found');
});

test('NCL preserves its session cookie through redirects and detail requests', async t => {
  const requests = [];
  t.mock.method(globalThis,'fetch',async (url,options) => {
    requests.push({url:String(url),...options});
    if (requests.length === 1) return new Response(null,{status:302,headers:{Location:'search-result.php','Set-Cookie':'session=abc; Path=/'}});
    if (requests.length === 2) return new Response('<a href="main_DisplayRecord.php?Pact=init&amp;Pstart=1">Book</a>');
    return new Response(`<tr><td aria-label="書名">書名</td><td>國圖書目</td></tr><tr><td aria-label="ISBN(裝訂方式)">${isbn}</td></tr>`);
  });
  assert.equal((await lookupNcl(isbn)).title,'國圖書目');
  assert.equal(requests[1].headers.Cookie,'session=abc');
  assert.equal(requests[2].headers.Cookie,'session=abc');
  assert.equal(requests[0].signal,requests[2].signal);
});

test('Sanmin result cards allow reordered attributes and multiple CSS classes', async t => {
  t.mock.method(globalThis,'fetch',async url => new Response(String(url).includes('/search?')
    ? '<div class="extra sProduct" data-other="yes" id="Prod123">' : product));
  assert.equal((await lookupSanmin(isbn)).title,'三民書目');
});
