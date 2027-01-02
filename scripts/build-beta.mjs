import {copyFile,mkdir,readFile,writeFile} from 'node:fs/promises';
import {demoBooks} from '../beta/demo.mjs';
const client = process.env.BETA_GOOGLE_CLIENT_ID;
if (!/^\d+-[\w-]+\.apps\.googleusercontent\.com$/.test(client || '')) {
  throw new Error('請設定獨立的 BETA_GOOGLE_CLIENT_ID（Web 用戶端 ID）');
}
const root = new URL('../',import.meta.url);
const out = new URL('dist-beta/',root);
for (const folder of ['app/','demo/','about/','privacy/','terms/','assets/']) {
  await mkdir(new URL(folder,out),{recursive:true});
}
for (const file of ['app.js','style.css','vendor.js','ZXING-BROWSER-LICENSE.txt','ZXING-LIBRARY-LICENSE.txt',
                    'beta/start.mjs','beta/demo.mjs','beta/session.mjs','beta/sheets.mjs','beta/placeholder.svg','beta/public.css']) {
  await copyFile(new URL(file,root),new URL(file.split('/').pop(),out));
}
for (const file of ['assets/reading-passbook-logo.webp','assets/reading-tree.webp']) {
  await copyFile(new URL(file,root),new URL(file,out));
}
const html = await readFile(new URL('index.html',root),'utf8');
const entry = /<script src="\/app\.js[^"]*"><\/script>/;
if (!entry.test(html)) throw new Error('找不到 App 入口');
const footer = `<footer class="public-links">
  <a href="/">閱讀存摺首頁</a><a href="/about/">關於與常見問題</a><a href="/privacy/">隱私權政策</a><a href="/terms/">服務條款</a>
  <a href="mailto:yuban.studio@gmail.com">聯絡我們</a>
</footer>`;
const dataNotice = '從書單移除書籍後，舊紀錄與筆記仍留在 Google 試算表，能檢視原始試算表的人也看得到。移除已上傳的封面後，圖片檔仍留在 Google Drive。';
const readerNote = '書籍定價總額按書籍版本計算。共同閱讀會同時計入「我」和「孩子」的冊數、定價與分類。';
const sampleRows = demoBooks().filter(book => book.readers.includes('我')).map(({title,finishedDate}) => {
  const [,month,day] = finishedDate?.split('-') || [];
  const status = finishedDate ? `${Number(month)} 月 ${Number(day)} 日讀完` : '尚未讀完';
  return `<div><dt>${title}</dt><dd>${status}</dd></div>`;
}).join('\n');
for (const [path,name,title] of [
  ['','home','閱讀存摺｜個人與家庭閱讀紀錄'],
  ['about/','about','關於與常見問題｜閱讀存摺'],
  ['privacy/','privacy','隱私權政策｜閱讀存摺'],
  ['terms/','terms','服務條款｜閱讀存摺']
]) {
  const content = (await readFile(new URL('beta/'+name+'.html',root),'utf8'))
    .replace('<!-- demo-books -->',sampleRows)
    .replace('<!-- data-notice -->',dataNotice);
  await writeFile(new URL(path+'index.html',out),`<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${title}</title>
<link rel="stylesheet" href="/public.css">
</head>
<body class="public-page">
<header><a class="brand" href="/"><img src="/assets/reading-passbook-logo.webp" alt="" width="32" height="32">閱讀存摺</a><a href="/app/">開啟存摺 ↗</a></header>
<main>${content}</main>
${footer}
</body></html>`);
}
const app = html
  .replace(entry,'<script type="module" src="/start.mjs"></script>')
  .replace('</head>','<link rel="stylesheet" href="/public.css"></head>')
  .replace('</main>','</main>'+footer)
  .replace(/<form id="connectForm">.*?<\/form>/,'')
  .replace('正在連接資料庫…','正在載入閱讀存摺…')
  .replace('已讀書目','書目總數')
  .replace('總資產','書籍定價總額')
  .replaceAll('我的資產','我的書籍定價')
  .replaceAll('孩子的資產','孩子的書籍定價')
  .replace('匯出書目 CSV','匯出全部書目 CSV')
  .replace('<p class="rate-note muted" id="rateNote"', `<p class="rate-note muted" id="readerTotalsNote" hidden>${readerNote}</p><p class="rate-note muted" id="rateNote"`)
  .replace('<p class="rate-note muted" id="shelfRateNote"', `<p class="rate-note muted" id="shelfReaderTotalsNote">${readerNote}</p><p class="rate-note muted" id="shelfRateNote"`)
  .replace('id="journalLedger"','id="journalLedger" hidden')
  .replace('id="recentBooks"','id="recentBooks" hidden')
  .replace('id="tools"','id="tools" hidden');

await writeFile(new URL('app/index.html',out),app
  .replace('<head>', '<head><meta name="beta-client" content="'+client+'">')
  .replace('<div id="googleLogin"', `<p class="public-notice">免費使用。你也可以先<a href="/demo/">試用示範書冊</a>。</p>
<p class="public-notice">${dataNotice} <a href="/privacy/" target="_blank" rel="noopener">隱私權政策</a> · <a href="/terms/" target="_blank" rel="noopener">服務條款</a></p>
<p id="oauthDomainNotice" class="public-notice" hidden>Google 帳戶選擇畫面可能顯示 <strong id="oauthDomain"></strong>，這是閱讀存摺目前使用的 Cloudflare 網域。</p>
<p id="browserNotice" class="public-notice callout" hidden>你正在使用社群 App 的內建瀏覽器，Google 授權或相機掃描可能無法使用。請從選單選擇「在瀏覽器開啟」，或複製網頁網址到 Safari 或 Chrome。</p>
<p id="browserHelp" class="public-notice">從 Facebook、Instagram 或 Threads 進來且無法登入？請從社群 App 的選單選擇「在瀏覽器開啟」。</p><div id="googleLogin"`)
  .replace('<button id="backup"', '<p class="sheet-notice">原始試算表包含歷史紀錄和已移除書籍的筆記，有檢視權的人也能看到。</p><button id="backup"')
  .replace('<button id="export"', '<p class="sheet-notice">CSV 包含全部書目、筆記，以及個人模式隱藏的孩子紀錄。分享前請先檢查並移除不想公開的內容。<a href="/about/#backup">備份方式</a></p><button id="export"'));

await writeFile(new URL('demo/index.html',out),app
  .replace('<title>閱讀存摺</title>','<title>示範書冊｜閱讀存摺</title>')
  .replace('</head>',`<meta http-equiv="Content-Security-Policy" content="connect-src 'none'; img-src 'self' data:"></head>`)
  .replace('<body class="passbook">','<body class="passbook" data-demo>')
  .replace('設定會儲存在你的閱讀存摺，重新連接同一份書冊時會保留。匯出 CSV 及原始試算表仍包含全部紀錄。','示範資料與模式只保留在這個頁面，重新整理後會重設。匯出 CSV 仍包含全部示範紀錄。')
  .replace('<main>',`<main><p class="demo-notice">試用個人模式，可模擬 ISBN 掃描、試編書目和查看統計。想試用親子模式，請從「資料管理 → 設定閱讀模式」開啟孩子的閱讀紀錄。重新整理會重設示範資料。<a href="/app/">連接 Google Drive 免費使用</a></p>`));
