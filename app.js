const $ = id => document.getElementById(id);
const fields = ['title','authors','publisher','date','price','currency','reading','notes'];
const storageKey = 'reading-passbook-v1';
let records = [];
try { records = JSON.parse(localStorage.getItem(storageKey) || '[]'); if (!Array.isArray(records)) records = []; } catch {}
const legacyRecords = records.slice();
let databaseConnected = false, editingRevision = null, activeSource = '', activeSourceUrl = '', editorRun = 0, coverLoading = false;
let activeIsbn = '', editingId = null, coverUrl = '', stream = null, scanning = false, reader = null, controls = null;
let cameraRun = 0, zxingLoading = null, scanTimer = null;
let scanCandidate = '', scanCount = 0, scanFirstSeen = 0, scanLastSeen = 0;
const scanMatchesRequired = 2, scanMinDuration = 80, scanMaxGap = 2000;
function status(message) { $('status').textContent = message; }
async function api(path, options = {}, raw = false) {
  const response = await fetch(path, {...options, credentials:'same-origin', headers:{
    'ngrok-skip-browser-warning':'1', ...(options.body ? {'Content-Type':'application/json'} : {}), ...options.headers,
  }});
  if (!response.ok) {
    let message = '資料庫暫時無法連線，請稍後重試。';
    try { message = (await response.json()).error || message; } catch {}
    const error = new Error(message); error.status = response.status;
    if (response.status === 401) {
      databaseConnected = false; $('connectionPanel').hidden = false; $('saveBook').disabled = true;
      $('connectionStatus').textContent = '尚未連接資料庫';
    }
    throw error;
  }
  return raw ? response : response.json();
}
async function loadLibrary() {
  $('refreshRecords').disabled = true;
  try {
    let data = await api('/api/records');
    if (!Array.isArray(data.records) || !data.database_id) throw new Error('資料庫回應不完整，請重新整理後再試。');
    const storageName = data.storage === 'cloudflare-d1' ? 'Cloudflare 雲端資料庫' : '電腦資料庫';
    let migrated = false;
    try { migrated = localStorage.getItem('reading-migrated-' + data.database_id) === 'yes'; } catch {}
    if (legacyRecords.length && !migrated) {
      let imported = 0;
      for (let i = 0; i < legacyRecords.length; i += 20) {
        data = await api('/api/records/import', {method:'POST', body:JSON.stringify({records:legacyRecords.slice(i,i + 20)})});
        imported += data.imported || 0;
      }
      // Keep the old browser data intact even after a successful migration.
      try { localStorage.setItem('reading-migrated-' + data.database_id, 'yes'); } catch {}
      if (imported) status(`已將 ${imported} 筆舊紀錄搬到${storageName}，手機原始紀錄仍保留。`);
    }
    records = data.records;
    databaseConnected = true;
    $('connectionPanel').hidden = true; $('saveBook').disabled = coverLoading;
    $('connectionStatus').textContent = `已連接${storageName}，紀錄會隨網站更新保留`;
    $('storageLocation').textContent = '閱讀存摺 · 資料儲存在' + storageName;
    render();
    return true;
  } catch (error) {
    if (!databaseConnected) $('connectionPanel').hidden = false;
    $('connectionStatus').textContent = error.status === 401 ? '請輸入存取碼，連接資料庫' : error.message;
    return false;
  } finally { $('refreshRecords').disabled = false; }
}
$('connectForm').addEventListener('submit', async event => {
  event.preventDefault(); $('connectButton').disabled = true;
  try {
    await api('/api/login', {method:'POST', body:JSON.stringify({code:$('accessCode').value.trim()})});
    $('accessCode').value = '';
    await loadLibrary();
  } catch (error) { $('connectionStatus').textContent = error.message; }
  finally { $('connectButton').disabled = false; }
});
$('refreshRecords').onclick = loadLibrary;
$('downloadLegacy').hidden = !legacyRecords.length;
function downloadJson(value, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value)], {type:'application/json'}));
  const a = document.createElement('a'); a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
$('downloadLegacy').onclick = () => downloadJson({format:'reading-passbook-v2', records:legacyRecords, covers:[]}, 'reading-passbook-phone.json');
$('importBackup').onclick = () => {
  if (!databaseConnected) { status('請先連接資料庫，再匯入備份。'); return; }
  $('backupFile').click();
};
$('backupFile').addEventListener('change', async () => {
  const file = $('backupFile').files[0]; if (!file) return;
  $('importBackup').disabled = true;
  try {
    if (file.size > 64 * 1024 * 1024) throw new Error('備份檔太大，請使用電腦上的資料搬移工具。');
    const data = JSON.parse(await file.text());
    if (data.format !== 'reading-passbook-v2' || !Array.isArray(data.records)) throw new Error('請選擇閱讀存摺的 JSON 完整備份。');
    status('正在匯入備份，請勿關閉頁面…');
    for (let i = 0; i < (data.deleted_records || []).length; i += 20) {
      await api('/api/tombstones/import', {method:'POST',body:JSON.stringify({deleted_records:data.deleted_records.slice(i,i + 20)})});
    }
    for (let i = 0; i < data.records.length; i += 10) {
      await api('/api/records/import', {method:'POST',body:JSON.stringify({records:data.records.slice(i,i + 10)})});
    }
    for (let i = 0; i < (data.covers || []).length; i += 5) {
      await api('/api/covers/import', {method:'POST',body:JSON.stringify({covers:data.covers.slice(i,i + 5)})});
    }
    await loadLibrary(); status('備份已匯入，原有紀錄不會被覆寫。');
  } catch (error) { status('匯入未完成：' + error.message + '。原始備份未變更，可重試且不會重複新增。'); }
  finally { $('importBackup').disabled = false; $('backupFile').value = ''; }
});
function coverEndpoint(isbn) { return '/api/cover?isbn=' + encodeURIComponent(isbn); }
function setCoverImage(img, cover, isbn, onFailure = () => {}) {
  const fallback = coverEndpoint(isbn);
  let retried = !cover || cover === fallback;
  img.onerror = () => {
    if (!retried) { retried = true; img.src = fallback; }
    else onFailure();
  };
  img.src = cover || fallback;
}
function previewCover() {
  $('cover').hidden = false; $('coverMessage').textContent = '正在載入封面…';
  $('cover').onload = () => { $('coverMessage').textContent = '封面已載入；也可選取自己的照片。'; };
  setCoverImage($('cover'), coverUrl, activeIsbn, () => {
    $('cover').hidden = true; $('coverMessage').textContent = '目前來源沒有封面，可拍照或選取圖片補上。';
  });
}
$('findCover').onclick = () => { coverUrl = coverEndpoint(activeIsbn); previewCover(); };
$('coverFile').addEventListener('change', async () => {
  const file = $('coverFile').files[0];
  if (!file) return;
  if (!file.type.startsWith('image/') || file.size > 20 * 1024 * 1024) { status('請選取 20 MB 以內的圖片。'); return; }
  const run = editorRun;
  let objectUrl;
  coverLoading = true; $('saveBook').disabled = true;
  try {
    objectUrl = URL.createObjectURL(file);
    const image = new Image(); image.src = objectUrl; await image.decode();
    const scale = Math.min(1, 800 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d'); context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const content = canvas.toDataURL('image/jpeg', 0.82);
    if (content.length > 1400000) throw new Error('圖片壓縮後仍太大，請選取較小的圖片。');
    if (run !== editorRun) return;
    coverUrl = content; previewCover(); status('封面已選取，儲存紀錄後會一起存進資料庫。');
  } catch (error) { if (run === editorRun) status(error.message || '無法讀取這張圖片，請改用 JPG 或 PNG。'); }
  finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    coverLoading = false; $('saveBook').disabled = !databaseConnected; $('coverFile').value = '';
  }
});
function normalize(value) { return value.toUpperCase().replace(/[\s-]/g, ''); }
function validIsbn(s) {
  if (/^97[89]\d{10}$/.test(s)) return [...s].reduce((a,c,i) => a + Number(c)*(i%2 ? 3 : 1),0)%10 === 0;
  if (/^\d{9}[\dX]$/.test(s)) return [...s].reduce((a,c,i) => a + (c === 'X' ? 10 : Number(c))*(10-i),0)%11 === 0;
  return false;
}
function fill(book) {
  editorRun++;
  activeIsbn = book.isbn;
  fields.forEach(k => { $(k).value = book[k] ?? (k === 'reading' ? '待閱讀' : k === 'currency' ? 'TWD' : ''); });
  $('library').checked = book.library === true;
  coverUrl = book.cover || coverEndpoint(book.isbn);
  activeSource = book.source || ''; activeSourceUrl = book.source_url || '';
  previewCover();
  $('source').textContent = book.source || '手動填寫資料';
  if (book.source_url?.startsWith('https://isbn.ncl.edu.tw/')) {
    const link = document.createElement('a');
    link.href = book.source_url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.textContent = book.source; $('source').replaceChildren(link);
  }
  $('editor').hidden = false;
}
async function lookup(raw) {
  const isbn = normalize(raw);
  $('isbn').value = isbn;
  if (!validIsbn(isbn)) { status('ISBN 格式或檢查碼不正確，請重新掃描。'); return; }
  stopCamera();
  $('scanConfirm').hidden = true;
  editingId = null;
  editingRevision = null;
  $('editor').hidden = true;
  status('正在查詢書籍資料…');
  try {
    const response = await fetch('/api/book?isbn=' + encodeURIComponent(isbn), {
      headers: {'ngrok-skip-browser-warning': '1'},
    });
    if (!response.ok) throw Error();
    const book = await response.json();
    fill(book);
    if (book.title) status('查詢完成，請確認資料後儲存。');
    else if (book.lookup_status === 'incomplete') {
      const failures = (book.warnings || []).map(w => w.source + (w.reason === 'quota' ? '查詢額度已用完（429）' : w.code ? `回傳錯誤（${w.code}）` : w.reason === 'response' ? '資料格式異常' : '暫時無法連線')).join('；');
      status(`書目查詢未完成：${failures}。其他來源未找到這筆 ISBN，可稍後重試或先手動填寫。`);
    } else status(`目前書目來源未收錄 ISBN ${isbn}，請手動填寫書名等資料後儲存。`);
  } catch {
    fill({isbn});
    status('查詢失敗，仍可手動填寫並儲存。');
  }
}
$('lookup').addEventListener('submit', e => { e.preventDefault(); lookup($('isbn').value); });
$('editor').addEventListener('submit', async e => {
  e.preventDefault();
  if (!databaseConnected) { $('connectionPanel').hidden = false; status('請先連接資料庫，再儲存這筆紀錄。'); return; }
  if (coverLoading) return;
  const book = {isbn: activeIsbn, cover: coverUrl, source: activeSource, source_url: activeSourceUrl};
  if (editingId) { book.id = editingId; book.revision = editingRevision; }
  fields.forEach(k => book[k] = $(k).value.trim());
  book.library = $('library').checked === true;
  $('saveBook').disabled = true;
  try {
    const data = await api(editingId ? '/api/records/' + encodeURIComponent(editingId) : '/api/records', {
      method: editingId ? 'PUT' : 'POST', body:JSON.stringify(book),
    });
    if (editingId) records = records.map(r => r.id === editingId ? data.record : r);
    else records.unshift(data.record);
    $('editor').hidden = true; $('isbn').value = ''; editingId = null; editingRevision = null;
    status('已儲存至資料庫。'); render(); $('isbn').focus();
  } catch (error) { status('尚未儲存：' + error.message); }
  finally { $('saveBook').disabled = !databaseConnected; }
});
function render() {
  $('count').textContent = records.length;
  const list = $('list'); list.replaceChildren();
  if (!records.length) { const p = document.createElement('li'); p.className = 'empty'; p.textContent = '還沒有書籍。掃描第一本書開始記錄吧。'; list.append(p); }
  records.forEach(book => {
    const row = document.createElement('li'); row.className = 'book';
    const button = document.createElement('button'); button.type = 'button'; button.className = 'book-row';
    button.setAttribute('aria-label', `查看 ${book.title || '未命名書籍'} 詳細資料`);
    const summary = document.createElement('span'); summary.className = 'book-summary';
    const title = document.createElement('span'); title.className = 'book-title'; title.textContent = book.title || '未命名書籍';
    const price = document.createElement('span'); price.className = 'book-price'; price.textContent = priceLabel(book);
    const arrow = document.createElement('span'); arrow.className = 'book-arrow'; arrow.textContent = '›'; arrow.setAttribute('aria-hidden', 'true');
    summary.append(title, price); button.append(thumbnail(book), summary, arrow);
    button.onclick = () => openBook(book.id);
    row.append(button); list.append(row);
  });
}
function priceLabel(book) {
  if (book.price === '' || book.price == null) return '價格未填';
  const amount = Number(book.price);
  const label = Number.isFinite(amount) ? amount.toLocaleString('zh-TW') : String(book.price);
  return (book.currency === 'TWD' || !book.currency ? 'NT$ ' : book.currency + ' ') + label;
}
function thumbnail(book) {
  const holder = document.createElement('span'); holder.className = 'book-thumb'; holder.setAttribute('aria-hidden', 'true');
  const fallback = document.createElement('span'); fallback.className = 'cover-placeholder'; fallback.textContent = '▤'; holder.append(fallback);
  if (book.isbn) {
    const img = document.createElement('img'); img.alt = ''; img.loading = 'lazy';
    setCoverImage(img, book.cover, book.isbn, () => img.remove()); holder.append(img);
  }
  return holder;
}
function openBook(id) {
  const book = records.find(item => item.id === id);
  if (!book) return;
  $('bookDetailTitle').textContent = book.title || '未命名書籍';
  $('bookDetailCover').replaceChildren(thumbnail(book));
  const details = $('bookDetailFields'); details.replaceChildren();
  [['作者', book.authors], ['出版社', book.publisher], ['出版日期', book.date], ['ISBN', book.isbn],
    ['價格', priceLabel(book)], ['圖書館', book.library === true ? '是' : '否'],
    ['閱讀狀態', book.reading], ['筆記', book.notes]].forEach(([label, value]) => {
    const term = document.createElement('dt'); term.textContent = label;
    const content = document.createElement('dd'); content.textContent = value || '未填寫'; details.append(term, content);
  });
  $('editBook').onclick = () => {
    if (!databaseConnected) { status('請先連接資料庫再編輯。'); return; }
    $('bookDialog').close(); stopCamera(); $('scanConfirm').hidden = true;
    editingId = book.id; editingRevision = book.revision; fill(book); $('source').textContent = '編輯 ISBN ' + book.isbn;
    $('editor').scrollIntoView({behavior:'smooth'});
  };
  $('deleteBook').onclick = async () => {
    if (!databaseConnected) return;
    if (!confirm('確定刪除這筆閱讀紀錄？')) return;
    $('deleteBook').disabled = true;
    try {
      await api('/api/records/' + encodeURIComponent(book.id), {method:'DELETE', body:JSON.stringify({revision:book.revision})});
      records = records.filter(item => item.id !== book.id);
      $('bookDialog').close(); render(); status('已從資料庫刪除閱讀紀錄。');
    } catch (error) { $('detailStatus').textContent = error.message; }
    finally { $('deleteBook').disabled = false; }
  };
  $('detailStatus').textContent = '';
  $('bookDialog').showModal();
}
$('closeBook').onclick = () => $('bookDialog').close();
$('backup').onclick = async () => {
  try {
    const response = await api('/api/backup', {}, true);
    const url = URL.createObjectURL(await response.blob());
    const a = document.createElement('a'); a.href = url;
    a.download = (response.headers.get('Content-Disposition') || '').includes('.json') ? 'reading-passbook.json' : 'reading-passbook.sqlite3'; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { $('connectionStatus').textContent = error.message; }
};
$('export').onclick = () => {
  const keys = ['isbn', ...fields, 'library'];
  const quote = v => '"' + String(v ?? '').replace(/^[=+@-]/, "'$&").replace(/"/g, '""') + '"';
  const csv = '\ufeff' + [keys.join(','), ...records.map(r => keys.map(k => quote(k === 'library' ? (r.library === true ? '是' : '否') : r[k])).join(','))].join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], {type:'text/csv;charset=utf-8'}));
  const a = document.createElement('a'); a.href = url; a.download = 'reading-passbook.csv'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
};
function stopCamera() {
  cameraRun++;
  scanning = false;
  clearTimeout(scanTimer); scanTimer = null;
  resetScanCandidate();
  if (controls) { controls.stop(); controls = null; }
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  $('video').srcObject = null; $('cameraArea').hidden = true; $('camera').disabled = false;
}
function resetScanCandidate() {
  scanCandidate = ''; scanCount = 0; scanFirstSeen = 0; scanLastSeen = 0;
}
function scanned(value, format) {
  if (!scanning) return;
  const s = normalize(value);
  // A library sticker can contain a different valid number. Read only the
  // book's EAN-13 ISBN and require agreement across separate camera frames.
  if (format !== ZXingBrowser.BarcodeFormat.EAN_13 || !/^97[89]\d{10}$/.test(s) || !validIsbn(s)) {
    resetScanCandidate(); return;
  }
  const now = Date.now();
  if (s !== scanCandidate || now - scanLastSeen > scanMaxGap) {
    scanCandidate = s; scanCount = 1; scanFirstSeen = now;
  } else scanCount++;
  scanLastSeen = now;
  status(`正在核對 ISBN ${s}，請保持條碼清晰穩定…`);
  if (scanCount < scanMatchesRequired || now - scanFirstSeen < scanMinDuration) return;
  stopCamera();
  lookup(s);
}
function scanTimedOut() {
  if (!scanning) return;
  const candidate = Date.now() - scanLastSeen <= scanMaxGap ? scanCandidate : '';
  stopCamera();
  if (candidate) {
    $('scannedIsbn').value = candidate; $('scanConfirm').hidden = false;
    status('相機已停止，只取得一次清晰的號碼。請比對書背 ISBN，或重新掃描。');
  } else status('暫時讀不到清晰的 ISBN，已停止相機。請讓條碼完整入鏡、調整距離或光線後重試，也可手動輸入。');
}
$('confirmScan').onclick = () => {
  if (!$('scanConfirm').hidden) return lookup($('scannedIsbn').value);
};
$('scannedIsbn').addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); $('confirmScan').onclick(); }
});
$('rescan').onclick = () => $('camera').onclick();
async function loadZXing() {
  if (globalThis.ZXingBrowser) return;
  if (zxingLoading) return zxingLoading;
  zxingLoading = new Promise((resolve,reject) => {
    const script = document.createElement('script');
    script.src = '/vendor.js';
    const fail = () => {
      clearTimeout(timer); script.remove();
      const error = new Error('Barcode scanner failed to load'); error.name = 'ScannerLoadError'; reject(error);
    };
    const timer = setTimeout(fail, 15000);
    script.onload = () => {
      if (!globalThis.ZXingBrowser?.BrowserMultiFormatReader || !globalThis.ZXingBrowser?.BarcodeFormat) { fail(); return; }
      clearTimeout(timer); resolve();
    };
    script.onerror = fail; document.head.append(script);
  }).catch(error => { zxingLoading = null; throw error; });
  return zxingLoading;
}
function cameraError(error, stage) {
  if (error.name === 'ScannerLoadError') return '相機已取得權限，但掃描工具載入失敗。請重新整理網頁再試一次。';
  if (error.name === 'NotAllowedError' && stage === 'permission') {
    const agent = navigator.userAgent || '';
    if (/iPhone|iPad|iPod/.test(agent) && /CriOS/.test(agent)) return '相機權限被拒絕。請到 iPhone「設定 → App → Chrome」開啟相機，再檢查網址列左側的網站權限，允許相機後重新整理。';
    if (/iPhone|iPad|iPod/.test(agent)) return '相機權限被拒絕。請用 Safari 直接開啟網址，在頁面選單的「網站設定」將相機改為允許，再重新整理。';
    return '相機權限被拒絕。請在網址列左側的網站權限中允許相機，並檢查系統是否允許此瀏覽器使用相機；從 LINE 等 App 開啟時請改用 Safari 或 Chrome。';
  }
  if (error.name === 'NotFoundError') return '找不到可用的相機。請確認這台裝置有相機，並以 Safari 或 Chrome 開啟。';
  if (error.name === 'NotReadableError') return '相機無法使用，可能正被其他 App 占用。請關閉其他相機或視訊 App 後重試。';
  if (error.name === 'OverconstrainedError') return '此相機不支援要求的設定，請改用其他瀏覽器或裝置。';
  if (error.name === 'SecurityError') return '瀏覽器或系統封鎖了相機。請檢查網站相機權限，並用 Safari 或 Chrome 直接開啟 HTTPS 網址。';
  return `相機${stage === 'permission' ? '開啟' : stage === 'preview' ? '預覽' : '掃描'}失敗（${error.name || 'UnknownError'}）。請重新整理，或改用 Safari／Chrome 開啟。`;
}
$('camera').onclick = async () => {
  if (!globalThis.isSecureContext) { status('手機相機需要 HTTPS。請在電腦執行 python server.py --ngrok（需先設定 ngrok 帳號），或 python server.py --mobile，再用手機開啟終端機顯示的 HTTPS 網址。'); return; }
  if (!navigator.mediaDevices?.getUserMedia) { status('此瀏覽器不支援相機，請改用 Safari 或 Chrome 開啟，或手動輸入 ISBN。'); return; }
  if (scanning) return;
  resetScanCandidate();
  $('scanConfirm').hidden = true; $('editor').hidden = true;
  const run = ++cameraRun;
  let stage = 'permission';
  scanning = true; $('cameraArea').hidden = false; $('camera').disabled = true;
  status('正在開啟相機，請允許相機權限…');
  try {
    // Request permission in the click handler before waiting for any script download.
    const acquired = await navigator.mediaDevices.getUserMedia({audio:false, video:{facingMode:{ideal:'environment'}, width:{ideal:1280}, height:{ideal:720}}});
    if (run !== cameraRun) { acquired.getTracks().forEach(t => t.stop()); return; }
    stream = acquired;
    stage = 'preview';
    const video = $('video'); video.muted = true; video.setAttribute('playsinline', '');
    video.srcObject = stream; await video.play();
    if (run !== cameraRun) return;
    stage = 'scanner'; status('相機已開啟，正在載入掃描工具…');
    await loadZXing();
    if (run !== cameraRun) return;
    reader = new ZXingBrowser.BrowserMultiFormatReader(new Map(), {
      delayBetweenScanAttempts: 80, delayBetweenScanSuccess: 120,
    });
    reader.possibleFormats = [ZXingBrowser.BarcodeFormat.EAN_13];
    const started = await reader.decodeFromVideoElement(video, result => {
      if (run !== cameraRun) return;
      if (result) scanned(result.getText(), result.getBarcodeFormat());
      // Brief blurry frames are normal on a phone; they must not erase a
      // recent successful read. A conflicting ISBN still starts a new count.
    });
    if (run !== cameraRun) { started.stop(); return; }
    controls = started;
    scanTimer = setTimeout(scanTimedOut, 15000);
    if (scanning) status('將書背以 978 或 979 開頭的 ISBN 條碼對準相機，避開借閱貼紙，並保持穩定。');
  } catch (error) {
    if (run !== cameraRun) return;
    console.error('Camera failed at ' + stage, error);
    stopCamera(); status(cameraError(error, stage));
  }
};
$('stop').onclick = stopCamera;
window.addEventListener('pagehide', stopCamera);
render();
$('saveBook').disabled = true;
var libraryReady = loadLibrary();
