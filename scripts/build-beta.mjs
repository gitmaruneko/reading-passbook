import {copyFile,mkdir,readFile,writeFile} from 'node:fs/promises';
const client = process.env.BETA_GOOGLE_CLIENT_ID;
if (!/^\d+-[\w-]+\.apps\.googleusercontent\.com$/.test(client || '')) {
  throw new Error('請設定獨立的 BETA_GOOGLE_CLIENT_ID（Web 用戶端 ID）');
}
const root = new URL('../',import.meta.url);
const out = new URL('dist-beta/',root);
for (const folder of ['app/','privacy/','terms/']) {
  await mkdir(new URL(folder,out),{recursive:true});
}
for (const file of ['app.js','style.css','vendor.js','ZXING-BROWSER-LICENSE.txt','ZXING-LIBRARY-LICENSE.txt',
                    'beta/start.mjs','beta/session.mjs','beta/sheets.mjs','beta/placeholder.svg','beta/public.css']) {
  await copyFile(new URL(file,root),new URL(file.split('/').pop(),out));
}
const html = await readFile(new URL('index.html',root),'utf8');
const entry = /<script src="\/app\.js[^"]*"><\/script>/;
if (!entry.test(html)) throw new Error('找不到 App 入口');
const footer = `<footer class="public-links">
  <a href="/">閱讀存摺首頁</a><a href="/privacy/">隱私權政策</a><a href="/terms/">服務條款</a>
  <a href="mailto:socialmaruneko@gmail.com">聯絡我們</a>
</footer>`;
const sprig = html.match(/<svg class="sprig"[\s\S]*?<\/svg>/)?.[0] || '';
for (const [path,name] of [['','home'],['privacy/','privacy'],['terms/','terms']]) {
  const content = await readFile(new URL('beta/'+name+'.html',root),'utf8');
  const title = path ? (name === 'privacy' ? '隱私權政策' : '服務條款')+'｜閱讀存摺' : '閱讀存摺｜個人與家庭閱讀紀錄';
  await writeFile(new URL(path+'index.html',out),`<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${title}</title>
<link rel="stylesheet" href="/public.css">
</head>
<body class="public-page">
<header><a class="brand" href="/">閱讀存摺</a><a href="/app/">開啟存摺 ↗</a></header>
<main>${content.replace('<!-- sprig -->',sprig)}</main>
${footer}
</body></html>`);
}
await writeFile(new URL('app/index.html',out),html
  .replace(entry,'<script type="module" src="/start.mjs"></script>')
  .replace('<head>', '<head><meta name="beta-client" content="'+client+'">')
  .replace('</head>','<link rel="stylesheet" href="/public.css"></head>')
  .replace('</main>','</main>'+footer)
  .replace('<div id="googleLogin"', '<p class="public-notice">連接前請先閱讀<a href="/privacy/" target="_blank" rel="noopener">隱私權政策</a>與<a href="/terms/" target="_blank" rel="noopener">服務條款</a>。</p><div id="googleLogin"')
  .replace(/<form id="connectForm">.*?<\/form>/,'')
  .replace('aria-label="更換書籍封面"','aria-label="書籍封面"')
  .replace('id="journalLedger"','id="journalLedger" hidden')
  .replace('id="recentBooks"','id="recentBooks" hidden')
  .replace('id="tools"','id="tools" hidden'));
