import {lookupBook, searchTitles} from './books.mjs';

export default {
  async fetch(request, env) {
    const {pathname, searchParams} = new URL(request.url);
    if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (request.method !== 'GET') return new Response(null,{status:405});
    if (pathname !== '/api/book' && pathname !== '/api/books') return new Response(null,{status:404});
    const isbn = searchParams.get('isbn') || '';
    const title = searchParams.get('title')?.trim();
    if (pathname === '/api/book' && !/^(?:97[89]\d{10}|\d{9}[\dX])$/.test(isbn)) return new Response(null,{status:400});
    if (pathname === '/api/books' && (!title || title.length > 160)) {
      return Response.json({error:'請輸入書名（最多 160 字）'},{status:400});
    }
    try {
      const key = request.headers.get('cf-connecting-ip') || 'unknown';
      const {success} = await env.BOOK_LOOKUP_LIMIT.limit({key});
      if (!success) {
        return Response.json({error:'書目查詢太頻繁，請稍後重試，或手動新增。'},
          {status:429,headers:{'Cache-Control':'no-store','Retry-After':'60'}});
      }
      if (pathname === '/api/book') return Response.json(await lookupBook(isbn,{}));
      return Response.json({books:await searchTitles(title)});
    } catch {
      return Response.json({error:'書目查詢暫時無法使用，請稍後再試。'},{status:503});
    }
  }
};
