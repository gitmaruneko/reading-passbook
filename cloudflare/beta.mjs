import {lookupBook, searchTitles} from './books.mjs';

export default {
  async fetch(request, env) {
    const {pathname, searchParams} = new URL(request.url);
    if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (request.method !== 'GET') return new Response(null,{status:405});
    try {
      if (pathname === '/api/book') {
        const isbn = searchParams.get('isbn') || '';
        if (!/^(?:97[89]\d{10}|\d{9}[\dX])$/.test(isbn)) return new Response(null,{status:400});
        return Response.json(await lookupBook(isbn,{}));
      }
      if (pathname === '/api/books') {
        const title = searchParams.get('title')?.trim();
        if (!title || title.length > 160) return Response.json({error:'請輸入書名（最多 160 字）'},{status:400});
        return Response.json({books:await searchTitles(title)});
      }
      return new Response(null,{status:404});
    } catch {
      return Response.json({error:'書目查詢暫時無法使用，請稍後再試。'},{status:503});
    }
  }
};
