const $ = id => document.getElementById(id);
const beta = window.passbookBeta;
let draftId, editingSnapshot;
const csvFields = ['title','authors','publisher','date','price','currency','reading','adultCategory','childCategory','notes'];
const fields = csvFields.filter(key => !['reading','adultCategory','childCategory'].includes(key));
const shelfFilters = {topic:null,readers:[]};
const readerButtons = {filterMe:'我',filterChild:'孩子'};
// Match the most specific catalogue fields first. Within each field, first rule wins.
const changedCategories = new Set();
const classifications = [
  {reader:'我', checkbox:'readerMe', key:'adultCategory', rules:[
    ['教育', /親職|育兒|教養|教育|閱讀教學|學習方法|親子共讀|parenting|education/i],
    ['科技', /軟體|程式設計|人工智慧|機器學習|深度學習|資訊技術|資訊科技|電腦|測試|演算法|資料庫|科技|software|programming|computers?|artificial intelligence|\b(ai|python|javascript)\b/i],
    ['社會', /經濟|政治|法律|社會學|社會科學|economics|politics|sociology|\blaw\b/i],
    ['生活', /料理|食譜|烹飪|健康|旅遊|旅行|理財|投資|cooking|cookbook|health|travel|personal finance/i],
    ['自然', /物理|化學|天文|宇宙|生物|自然科學|地球科學|生態|astronomy|physics|biology|natural science/i],
    ['人文', /哲學|歷史|文學|藝術|小說|詩集|散文|人文|philosophy|history|literature|\barts?\b/i],
  ]},
  {reader:'孩子', checkbox:'readerChild', key:'childCategory', rules:[
    ['學習', /注音|練習本|習作|識字|拼音|學寫字|學數學|學英文|九九乘法|worksheet|workbook|phonics/i],
    ['知識', /百科|科普|天文|宇宙|科學|生態|恐龍圖鑑|圖鑑|十萬個為什麼|\d+問|science|encyclopedia|juvenile nonfiction/i],
    ['故事', /童話|寓言|故事|繪本|小兔子|冒險記|童書小說|picture book|fairy tales|juvenile fiction|stories/i],
  ]},
];
function categoryNames(rules) { return [...rules.map(([name]) => name),'其他']; }
function recommendCategory(book,rules) {
  for (const field of [book.title,book.subtitle,book.subjects,book.categories,book.description]) {
    const text = Array.isArray(field) ? field.join(' ') : field;
    const match = text && rules.find(([,pattern]) => pattern.test(text));
    if (match) return match[0];
  }
  return '';
}
const categoryInputs = {};
function selectCategory(key,value) {
  $(key+'Select').value = value || '';
  for (const input of categoryInputs[key]) input.checked = input.value === value;
  $(key+'Hint').hidden = Boolean(value);
}
for (const {key,checkbox,rules} of classifications) {
  const select = $(key+'Select');
  select.onchange = () => {
    selectCategory(key,select.value);
    changedCategories.add(key);
  };
  categoryInputs[key] = categoryNames(rules).map(name => {
    const option = document.createElement('option');
    option.value = option.textContent = name;
    select.append(option);
    const label = document.createElement('label');
    label.className = 'checkbox-field';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.name = key;
    input.value = name;
    input.addEventListener('change',() => {
      selectCategory(key,input.checked ? name : '');
      changedCategories.add(key);
    });
    const caption = document.createElement('span');
    caption.textContent = name;
    label.append(input,caption);
    $(key).append(label);
    return input;
  });
  $(checkbox).addEventListener('change',() => { $(key+'Field').hidden = $(key+'Select').disabled = !$(checkbox).checked; });
}
const storageKey = 'reading-passbook-v1';
let records = [], legacyRecords = [], sessionVersion = 0;
if (!beta) try {
  const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
  if (Array.isArray(saved)) legacyRecords = saved;
} catch {}
let databaseConnected = false, editingRevision = null, activeSource = '', activeSourceUrl = '', editorRun = 0, coverLoading = false;
let authProvider = 'code', googleLoading = false, googleScript = null;
let activeIsbn = '', editingId = null, coverUrl = '', stream = null, scanning = false, reader = null, controls = null;
let coverPhotoDraft = null;
let cameraRun = 0, zxingLoading = null, scanTimer = null;
let lookupRun = 0, lookupController = null;
let scanCandidate = '', scanCount = 0, scanFirstSeen = 0, scanLastSeen = 0;
const scanMatchesRequired = 2, scanMinDuration = 80, scanMaxGap = 2000;
function status(message) { $('status').textContent = message; }
let saving = false, cameraEntry = false;
function updateSaveButtons() {
  $('saveBook').disabled = $('saveNext').disabled = saving || coverLoading || !databaseConnected;
  $('deleteBook').disabled = $('closeBook').disabled = saving;
  $('closeEntry').disabled = $('changeIsbn').disabled = saving;
  for (const id of ['takeCover','chooseCover','findCover']) $(id).disabled = saving || coverLoading;
  if (beta) $('onlineCoverUrl').disabled = $('clearDriveCover').disabled = saving || coverLoading;
  for (const name of ['isbn','title','manual']) $(name+'Mode').disabled = saving;
}
let mode = 'isbn', preferenceKey = '', preferences = {};
let familyMode = true, settingMode = false;
function ownRecord(book) {
  return !book.readers?.length || book.readers.includes('我');
}
function visibleRecords() {
  return familyMode ? records : records.filter(ownRecord);
}
function applyReadingMode(enabled) {
  const previous = familyMode;
  familyMode = enabled !== false;
  for (const id of ['myLedger','childLedger','readerTotals','readerMeLabel','readerChildLabel','childCategorySelect','readerHint']) $(id).hidden = !familyMode;
  for (const id of ['readerTotalsNote','shelfReaderTotalsNote']) {
    const note = $(id);
    if (note && beta) note.hidden = !familyMode || !databaseConnected;
  }
  $('readerLegend').textContent = familyMode ? '閱讀者（可複選）' : '書籍分類';
  $('adultCategoryLabel').textContent = familyMode ? '成人分類' : '書籍分類';
  $('adultCategorySelect').setAttribute('aria-label',familyMode ? '我的分類' : '書籍分類');
  $('notes').placeholder = familyMode ? '寫下心得或孩子的反應' : '寫下閱讀心得';
  $('readingSettings').setAttribute('aria-checked',String(familyMode));
  $('readingSettings').hidden = !beta?.setFamilyMode || !databaseConnected;
  if (previous !== familyMode) {
    shelfFilters.readers = [];
    shelfFilters.topic = null;
    $('filterTopic').value = '';
    // Never carry the last child's reader selection into personal-mode entries.
    if (!familyMode) preferences = {...preferences,readers:['我']};
  }
  renderTopicOptions();
}
$('readingSettings').onclick = () => {
  if (!databaseConnected || settingMode || saving || $('refreshRecords').disabled) return;
  if (!$('entryPanel').hidden || $('bookDialog').open) {
    collectionStatus('請先完成或關閉書籍編輯，再調整閱讀模式。');
    return;
  }
  const action = familyMode ? '關閉親子模式' : '開啟親子模式';
  $('readingSettingsHeading').textContent = action + '？';
  $('saveReadingSettings').textContent = action;
  $('readingSettingsDescription').textContent = familyMode
    ? '關閉後只顯示你的書單與統計，共讀的書仍會列入。孩子的紀錄會保留，重新開啟就能看到。'
    : '除了自己的閱讀紀錄，也能記錄孩子讀過的書，分別查看閱讀統計。';
  $('readingSettingsError').textContent = '';
  $('readingSettingsDialog').showModal();
};
$('cancelReadingSettings').onclick = () => { if (!settingMode) $('readingSettingsDialog').close(); };
$('readingSettingsDialog').addEventListener('cancel',event => { if (settingMode) event.preventDefault(); });
$('saveReadingSettings').onclick = async () => {
  if (!databaseConnected || settingMode || !beta?.setFamilyMode) return;
  const enabled = !familyMode;
  const version = sessionVersion;
  settingMode = true;
  for (const id of ['saveReadingSettings','cancelReadingSettings']) $(id).disabled = true;
  $('readingSettingsError').textContent = '';
  try {
    const confirmed = await beta.setFamilyMode(enabled);
    if (version !== sessionVersion) return;
    if (confirmed !== enabled) throw new Error('無法確認設定，請重新載入。');
    applyReadingMode(enabled);
    render();
    $('readingSettingsDialog').close();
    collectionStatus(enabled ? '已啟用孩子的閱讀紀錄。' : '已切換為個人模式，孩子的紀錄仍保留。');
  } catch (error) { if (version === sessionVersion) $('readingSettingsError').textContent = error.message; }
  finally {
    settingMode = false;
    for (const id of ['saveReadingSettings','cancelReadingSettings']) $(id).disabled = false;
  }
};
function selectMode(next) {
  mode = next;
  for (const name of ['isbn','title','manual']) $(name+'Mode').setAttribute('aria-pressed',String(name === mode));
  $('scanTools').hidden = mode !== 'isbn';
  $('titleTools').hidden = mode !== 'title';
}
function beginEntry(next) {
  lookupRun++;
  lookupController?.abort();
  stopCamera();
  cameraEntry = false;
  showScanner();
  selectMode(next);
  if (mode === 'manual') fill({});
  const input = $(mode === 'manual' ? 'title' : mode === 'title' ? 'query' : 'isbn');
  window.scrollTo?.(0,0);
  input.focus();
  input.select?.();
}
for (const name of ['isbn','title','manual']) $(name+'Mode').onclick = () => {
  if (name !== mode) beginEntry(name);
};

$('titleLookup').addEventListener('submit',async event => {
  event.preventDefault();
  const query = $('query').value.trim();
  const list = $('candidates');
  list.replaceChildren();
  const run = ++lookupRun;
  lookupController?.abort();
  if (!query) return status('請輸入書名。');
  const controller = lookupController = new AbortController();
  const timer = setTimeout(() => controller.abort(),20000);
  status('正在搜尋書名…');
  try {
    const {books} = await api('/api/books?title=' + encodeURIComponent(query),{signal:controller.signal});
    if (run !== lookupRun) return;
    for (const book of books) {
      const button = document.createElement('button');
      button.type = 'button';
      const info = document.createElement('span');
      const title = document.createElement('strong');
      title.textContent = [book.title,book.subtitle,book.format].filter(Boolean).join(' · ');
      const detail = document.createElement('span');
      detail.textContent = [book.authors || '作者未提供',book.publisher || '出版社未提供',book.date || '出版日未提供',
        'ISBN ' + (book.isbn || '未提供'),'定價 ' + priceLabel(book)].join(' · ');
      info.append(title,detail);
      button.append(thumbnail(book),info);
      button.onclick = () => { fill(book); status('請核對版本、定價及分類。'); };
      list.append(button);
    }
    status(books.length ? '請選擇書籍版本。' : '找不到書目，請試試較短的書名或手動新增。');
  } catch (error) {
    if (run === lookupRun) status(controller.signal.aborted ? '搜尋逾時，請重試。' : error.message);
  } finally { clearTimeout(timer); }
});

function showScanner() {
  selectMode('isbn');
  $('entryModes').hidden = false;
  $('editor').reset();
  $('cover').removeAttribute('src');
  activeIsbn = coverUrl = '';
  coverPhotoDraft = null;
  editorRun++;
  editingId = editingRevision = null;
  $('entryTitle').textContent = '新增書籍';
  $('editor').hidden = $('isbnSummary').hidden = $('scanConfirm').hidden = true;
  $('saveError').textContent = '';
  status('');
}
let editPosition = null;
function restoreBookPosition({listId,id,index,top}) {
  // Saving rebuilds both lists. Find the new row by ID, even if its index changed.
  const rows = $(listId).children;
  const row = Array.from(rows).find(item => item.children[0]?.value === id)
    || rows[Math.min(index,rows.length-1)];
  const button = row?.children[0];
  if (!button) {
    $(listId === 'shelfList' ? 'filterMe' : 'addBook').focus();
    return;
  }
  button.focus({preventScroll:true});
  window.scrollBy(0,button.getBoundingClientRect().top - top);
}
function setEntryOpen(open) {
  if (!open) continueUnknownDate = false;
  $('entryPanel').hidden = !open;
  $('journalIntro').hidden = open;
  $('journalLedger').hidden = $('recentBooks').hidden = open || Boolean(beta && !databaseConnected);
  $('addBook').setAttribute('aria-expanded', String(open));
  if (!open) {
    lookupRun++;
    lookupController?.abort();
    stopCamera();
    showScanner();
    $('isbn').value = $('query').value = '';
    $('candidates').replaceChildren();
  }
  if (open || !editPosition) window.scrollTo?.(0,0);
}
function returnEditor() {
  if (!$('bookDialog').open) return;
  $('bookDialog').close();
  $('coverPicker').open = false;
  $('entryHead').prepend($('cover'));
  $('entryHead').after($('coverControls'));
  $('entryPanel').append($('editor'));
}
function finishEntry(message = '') {
  returnEditor();
  const position = editPosition;
  setEntryOpen(false);
  editPosition = null;
  if (position && position.listId !== 'list') showShelf();
  collectionStatus(message);
  if (position) restoreBookPosition(position);
  else $('addBook').focus({preventScroll:true});
}
function closeEntry() {
  if (!saving) finishEntry();
}
$('closeEntry').onclick = closeEntry;
$('addBook').onclick = () => {
  if (beta && $('refreshRecords').disabled) return;
  if (!$('entryPanel').hidden) return closeEntry();
  showScanner();
  setEntryOpen(true);
  if (beta?.demo) return;
  // Request permission directly from the tap, before any asynchronous work.
  return $('camera').onclick();
};
$('changeIsbn').onclick = () => {
  beginEntry(mode);
};
$('home').onclick = () => {
  if (saving) return;
  editPosition = null;
  showJournal();
  if (!$('entryPanel').hidden) closeEntry();
};
const toolsMenu = $('tools');
window.addEventListener('click', event => {
  if (toolsMenu.open && (!toolsMenu.contains(event.target) || event.target.closest('button'))) {
    toolsMenu.open = false;
  }
});
toolsMenu.addEventListener('keydown', event => {
  if (event.key === 'Escape' && toolsMenu.open) {
    toolsMenu.open = false;
    toolsMenu.querySelector('summary').focus();
  }
});
function collectionStatus(message) {
  $($('journalView').hidden ? 'shelfStatus' : 'status').textContent = message;
}
function connectionStatus(message) {
  if ($('journalView').hidden) {
    $('shelfStatus').textContent = message;
    return;
  }
  $('connectionStatus').textContent = message;
  $('connectionStatus').hidden = !message;
}
function clearLibrary() {
  if (beta) {
    preferences = {};
    $('readingSettingsDialog').close();
    draftId = editingSnapshot = null;
    activeSource = activeSourceUrl = initialPrice = '';
    saving = false;
    shelfFilters.readers = [];
    shelfFilters.topic = null;
    for (const key of filterIds) $(key).value = '';
    for (const key of ['source','confirmedIsbn','duplicateIsbn','coverMessage','shelfStatus']) $(key).textContent = '';
    $('scannedIsbn').value = '';
    $('tools').open = false;
  }
  editPosition = null;
  stopPhoto();
  if ($('cropDialog').open) $('cropDialog').close();
  sessionVersion++;
  editorRun++;
  lookupRun++;
  lookupController?.abort();
  databaseConnected = false;
  applyReadingMode(true);
  records = [];
  $('shelfSearch').value = '';
  $('readingYear').value = taiwanToday().slice(0,4);
  editingId = editingRevision = null;
  activeIsbn = coverUrl = '';
  coverPhotoDraft = null;
  $('cover').onload = $('cover').onerror = null;
  $('cover').removeAttribute('src');
  $('cover').hidden = true;
  returnEditor();
  $('duplicateList').replaceChildren();
  $('duplicateDialog').close();
  $('deleteBook').onclick = $('addDuplicate').onclick = null;
  $('editor').reset();
  $('editor').hidden = $('logout').hidden = $('downloadLegacy').hidden = true;
  updateSaveButtons();
  $('connectionPanel').hidden = false;
  setEntryOpen(false);
  showJournal();
  render();
}
async function api(path, options = {}, raw = false) {
  if (beta && (beta.demo || !path.startsWith('/api/books?'))) throw new Error('此模式不支援此操作。');
  const version = sessionVersion;
  const response = await fetch(path, {...options, credentials:'same-origin', headers:{
    'ngrok-skip-browser-warning':'1', ...(options.body ? {'Content-Type':'application/json'} : {}), ...options.headers,
  }});
  if (version !== sessionVersion) throw new Error('登入狀態已變更。');
  if (!response.ok) {
    let message = '資料庫暫時無法連線，請稍後重試。';
    try { message = (await response.json()).error || message; } catch {}
    const error = new Error(message); error.status = response.status;
    if (response.status === 401) {
      if (databaseConnected) clearLibrary();
      showJournal();
      $('connectionPanel').hidden = false; updateSaveButtons();
      connectionStatus('尚未連接資料庫');
    }
    throw error;
  }
  return raw ? response : response.json();
}
async function loadLibrary() {
  if (beta && (!databaseConnected || saving || settingMode)) return false;
  if (beta && (!$('entryPanel').hidden || $('bookDialog').open)) {
    collectionStatus('請先完成或關閉書籍編輯，再重新載入。');
    return false;
  }
  const version = sessionVersion;
  $('refreshRecords').disabled = true;
  try {
    if (beta) {
      const books = await beta.load();
      if (version !== sessionVersion) return false;
      records = books;
      applyReadingMode(beta.familyMode);
      render();
      connectionStatus('已重新載入書單。');
      return true;
    }
    let data = await api('/api/records');
    if (version !== sessionVersion) return false;
    if (!Array.isArray(data.records) || !data.database_id) throw new Error('資料庫回應不完整，請重新整理後再試。');
    const storageName = data.storage === 'cloudflare-d1' ? 'Cloudflare 雲端資料庫' : '電腦資料庫';
    let migrated = false;
    try { migrated = localStorage.getItem('reading-migrated-' + data.database_id) === 'yes'; } catch {}
    if (legacyRecords.length && !migrated) {
      let imported = 0;
      for (let i = 0; i < legacyRecords.length; i += 20) {
        data = await api('/api/records/import', {method:'POST', body:JSON.stringify({records:legacyRecords.slice(i,i + 20)})});
        if (version !== sessionVersion) return false;
        imported += data.imported || 0;
      }
      // Keep the old browser data intact even after a successful migration.
      try { localStorage.setItem('reading-migrated-' + data.database_id, 'yes'); } catch {}
      if (imported) status(`已將 ${imported} 筆舊紀錄搬到${storageName}，手機原始紀錄仍保留。`);
    }
    preferenceKey = 'passbook-options-' + data.database_id;
    preferences = {};
    try { preferences = JSON.parse(localStorage.getItem(preferenceKey) || '{}') || {}; } catch {}
    records = data.records;
    databaseConnected = true;
    $('downloadLegacy').hidden = !legacyRecords.length;
    $('connectionPanel').hidden = true; updateSaveButtons();
    connectionStatus('');
    $('logout').hidden = authProvider !== 'google';
    render();
    return true;
  } catch (error) {
    if (version !== sessionVersion && beta) return false;
    if (!databaseConnected) $('connectionPanel').hidden = false;
    connectionStatus(error.status === 401 ? (authProvider === 'google' ? '請使用 Google 登入閱讀存摺' : '請輸入存取碼，連接資料庫') : error.message);
    if (authProvider === 'google' && error.status === 401) await startGoogleLogin();
    return false;
  } finally { $('refreshRecords').disabled = false; }
}
if (!beta) $('connectForm').addEventListener('submit', async event => {
  event.preventDefault(); $('connectButton').disabled = true;
  try {
    await api('/api/login', {method:'POST', body:JSON.stringify({code:$('accessCode').value.trim()})});
    $('accessCode').value = '';
    await loadLibrary();
  } catch (error) { connectionStatus(error.message); }
  finally { $('connectButton').disabled = false; }
});
async function loadGoogleScript() {
  if (window.google?.accounts?.id) return;
  if (!googleScript) {
    googleScript = new Promise((resolve,reject) => {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client'; script.async = true; script.defer = true;
      const timer = setTimeout(() => { script.remove(); reject(new Error('Google 登入載入逾時，請確認網路後重試。')); },15000);
      script.onload = () => { clearTimeout(timer); resolve(); };
      script.onerror = () => { clearTimeout(timer); script.remove(); reject(new Error('無法載入 Google 登入，請確認網路或瀏覽器的封鎖設定。')); };
      document.head.append(script);
    }).catch(error => { googleScript = null; throw error; });
  }
  await googleScript;
}
async function startGoogleLogin() {
  if (googleLoading) return;
  googleLoading = true; $('retryGoogle').disabled = true;
  try {
    $('googleButton').replaceChildren();
    const challenge = await api('/api/auth/google/challenge');
    await loadGoogleScript();
    if (!window.google?.accounts?.id) throw new Error('Google 登入載入失敗，請重試。');
    window.google.accounts.id.initialize({client_id:challenge.client_id,nonce:challenge.nonce,auto_select:false,
      callback:async response => {
        connectionStatus('正在確認 Google 登入…');
        try {
          await api('/api/login/google',{method:'POST',body:JSON.stringify({credential:response.credential})});
          await loadLibrary();
        } catch (error) {
          connectionStatus(error.message);
          // A fresh nonce also lets the user switch accounts after a rejection.
          await startGoogleLogin();
        }
      }});
    window.google.accounts.id.renderButton($('googleButton'),{type:'standard',theme:'outline',size:'large',text:'signin_with',locale:'zh_TW'});
  } catch (error) { connectionStatus(error.message); }
  finally { googleLoading = false; $('retryGoogle').disabled = false; }
}
$('retryGoogle').onclick = startGoogleLogin;
$('logout').onclick = async () => {
  try {
    await api('/api/logout',{method:'POST',body:'{}'});
    window.google?.accounts?.id?.disableAutoSelect();
    clearLibrary();
    connectionStatus('已登出');
    await startGoogleLogin();
  } catch (error) { connectionStatus(error.message); }
};
async function initializeLibrary() {
  if (beta) return beta.start({
    clear:clearLibrary, status:connectionStatus, script:loadGoogleScript,
    show(books,enabled) {
      records = books;
      databaseConnected = true;
      applyReadingMode(enabled);
      $('logout').hidden = false;
      $('connectionPanel').hidden = true;
      connectionStatus('');
      updateSaveButtons();
      render();
    }
  });
  try {
    const config = await api('/api/auth/config');
    if (!['google','code'].includes(config.provider)) throw new Error('無法讀取登入設定，請重新整理後再試。');
    authProvider = config.provider;
    $('connectForm').hidden = authProvider === 'google';
    $('googleLogin').hidden = authProvider !== 'google';
    $('connectionHint').textContent = authProvider === 'google' ? '使用你的 Google 帳號登入，不需記住存取碼。' : '輸入存取碼即可開啟你的閱讀紀錄。';
    return await loadLibrary();
  } catch (error) {
    $('connectionPanel').hidden = false; $('connectForm').hidden = true;
    connectionStatus(error.message + ' 請重新整理後再試。');
    return false;
  }
}
$('refreshRecords').onclick = loadLibrary;
$('downloadLegacy').hidden = true;
function downloadJson(value, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value)], {type:'application/json'}));
  const a = document.createElement('a'); a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
$('downloadLegacy').onclick = () => downloadJson({format:'reading-passbook-v2', records:legacyRecords, covers:[]}, 'reading-passbook-phone.json');
$('importBackup').onclick = () => {
  if (!databaseConnected) { collectionStatus('請先連接資料庫，再匯入備份。'); return; }
  $('backupFile').click();
};
$('backupFile').addEventListener('change', async () => {
  const file = $('backupFile').files[0]; if (!file) return;
  $('importBackup').disabled = true;
  try {
    if (file.size > 64 * 1024 * 1024) throw new Error('備份檔太大，請使用電腦上的資料搬移工具。');
    const data = JSON.parse(await file.text());
    if (data.format !== 'reading-passbook-v2' || !Array.isArray(data.records)) throw new Error('請選擇閱讀存摺的 JSON 完整備份。');
    collectionStatus('正在匯入備份，請勿關閉頁面…');
    for (let i = 0; i < (data.deleted_records || []).length; i += 20) {
      await api('/api/tombstones/import', {method:'POST',body:JSON.stringify({deleted_records:data.deleted_records.slice(i,i + 20)})});
    }
    for (let i = 0; i < data.records.length; i += 10) {
      await api('/api/records/import', {method:'POST',body:JSON.stringify({records:data.records.slice(i,i + 10)})});
    }
    for (let i = 0; i < (data.covers || []).length; i += 5) {
      await api('/api/covers/import', {method:'POST',body:JSON.stringify({covers:data.covers.slice(i,i + 5)})});
    }
    if (await loadLibrary()) collectionStatus('備份已匯入，原有紀錄不會被覆寫。');
  } catch (error) { collectionStatus('匯入未完成：' + error.message + '。原始備份未變更，可重試且不會重複新增。'); }
  finally { $('importBackup').disabled = false; $('backupFile').value = ''; }
});
function coverEndpoint(isbn) { return beta ? '' : '/api/cover?isbn=' + encodeURIComponent(isbn); }
const coverImageRequests = new WeakMap();
function setCoverImage(img, cover, isbn, onFailure = () => {}) {
  if (beta) {
    const request = {};
    coverImageRequests.set(img,request);
    img.referrerPolicy = 'no-referrer';
    img.onerror = () => { img.onerror = null; img.src = '/placeholder.svg'; };
    if (beta.driveCoverId(cover)) {
      const version = sessionVersion;
      const load = () => beta.coverImage(cover).then(url => {
        if (version === sessionVersion && coverImageRequests.get(img) === request && img.isConnected !== false) img.src = url;
      }).catch(() => {});
      if (img.loading === 'lazy') {
        const onload = img.onload;
        img.onload = () => { img.onload = onload; onload?.(); load(); };
      } else load();
      img.src = '/placeholder.svg';
    } else img.src = beta.onlineCover(cover) || '/placeholder.svg';
    return;
  }
  // Avoid reusing responses stored under the old public cache policy.
  const endpoint = coverEndpoint(isbn);
  const fallback = endpoint + '&private=1';
  let retried = !cover || cover === endpoint;
  img.onerror = () => {
    if (isbn && !retried) { retried = true; img.src = fallback; }
    else onFailure();
  };
  img.src = retried ? fallback : cover;
}
function previewCover() {
  if (beta) {
    const img = $('cover');
    img.hidden = false;
    const uploaded = beta.driveCoverId(coverUrl);
    $('clearDriveCover').hidden = !coverPhotoDraft && !uploaded;
    $('coverMessage').textContent = coverPhotoDraft ? '已選取照片，儲存後會上傳到你的 Google Drive。'
      : uploaded ? '封面已儲存在你的 Google Drive。' : '';
    if (coverPhotoDraft) {
      coverImageRequests.delete(img);
      img.src = coverPhotoDraft.preview;
    } else setCoverImage(img,coverUrl,activeIsbn);
    return;
  }
  $('findCover').hidden = !activeIsbn;
  if (!coverUrl && !activeIsbn) {
    $('cover').hidden = true;
    $('coverMessage').textContent = '可拍照或選取圖片補上封面。';
    return;
  }
  $('cover').hidden = false; $('coverMessage').textContent = '正在載入封面…';
  $('cover').onload = () => { $('coverMessage').textContent = ''; };
  setCoverImage($('cover'), coverUrl, activeIsbn, () => {
    $('cover').hidden = true; $('coverMessage').textContent = '目前來源沒有封面，可拍照或選取圖片補上。';
  });
}
if (beta) {
  $('onlineCoverField').hidden = false;
  $('onlineCoverUrl').onchange = () => {
    const value = $('onlineCoverUrl').value.trim();
    if (!value || beta.onlineCover(value)) {
      coverPhotoDraft = null;
      coverUrl = value;
      previewCover();
    }
  };
  $('clearDriveCover').onclick = () => {
    const uploaded = beta.driveCoverId(editingSnapshot?.cover || coverUrl);
    if (uploaded &&
        !confirm('儲存後，這本書會移除目前的封面。圖片檔仍留在 Google Drive 的「閱讀存摺封面」資料夾。要移除封面嗎？')) return;
    $('onlineCoverUrl').value = '';
    $('onlineCoverUrl').onchange();
    if (uploaded) $('coverMessage').textContent = '儲存後會移除這本書的封面，圖片檔會留在 Google Drive。';
  };
}
$('findCover').onclick = () => { coverUrl = coverEndpoint(activeIsbn); previewCover(); };
const cropImage = $('cropImage'), cropBox = $('cropBox');
let crop, drag, cropRun, photoRun = 0;
function drawCrop() {
  const {left,top,right,bottom} = crop;
  const l = left*100+'%', r = right*100+'%', t = top*100+'%', b = bottom*100+'%';
  $('cropStage').style.setProperty('--shade',`polygon(evenodd,0 0,100% 0,100% 100%,0 100%,0 0,${l} ${t},${r} ${t},${r} ${b},${l} ${b},${l} ${t})`);
  Object.assign(cropBox.style,{left:left*100+'%',top:top*100+'%',
    width:(right-left)*100+'%',height:(bottom-top)*100+'%'});
}
function openCrop(image,width,height) {
  cropRun = editorRun;
  const scale = Math.min(1,2400 / Math.max(width,height));
  cropImage.width = Math.max(1,Math.round(width*scale));
  cropImage.height = Math.max(1,Math.round(height*scale));
  cropImage.getContext('2d').drawImage(image,0,0,cropImage.width,cropImage.height);
  $('cropError').textContent = '';
  crop = {left:0.06,top:0.06,right:0.94,bottom:0.94};
  drawCrop();
  $('cropDialog').showModal();
}
$('chooseCover').onclick = () => $('coverFile').click();
for (const input of [$('coverFile'),$('coverPhoto')]) {
  input.addEventListener('change',async () => {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    const message = $('coverMessage');
    if (!file.type.startsWith('image/') || file.size > 20 * 1024 * 1024) {
      message.textContent = '請選取 20 MB 以內的圖片。';
      return;
    }
    const run = editorRun;
    const url = URL.createObjectURL(file);
    coverLoading = true;
    updateSaveButtons();
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (run === editorRun) openCrop(image,image.naturalWidth,image.naturalHeight);
    } catch {
      if (run === editorRun) message.textContent = '無法讀取這張圖片，請改用 JPG 或 PNG。';
    } finally {
      URL.revokeObjectURL(url);
      coverLoading = false;
      updateSaveButtons();
    }
  });
}

const photoVideo = $('photoVideo');
function stopPhoto() {
  photoRun++;
  photoVideo.srcObject?.getTracks().forEach(track => track.stop());
  photoVideo.srcObject = null;
  $('shutter').disabled = true;
  if ($('photoDialog').open) $('photoDialog').close();
}
$('takeCover').onclick = async () => {
  // Prefer the phone's native camera for autofocus and orientation handling.
  if (('capture' in $('coverPhoto') && window.matchMedia('(pointer: coarse)').matches) || !navigator.mediaDevices?.getUserMedia) {
    $('coverPhoto').click();
    return;
  }
  const run = ++photoRun;
  $('photoDialog').showModal();
  try {
    const media = await navigator.mediaDevices.getUserMedia({audio:false,video:{
      facingMode:{ideal:'environment'},width:{ideal:1920},height:{ideal:1440},
    }});
    if (run !== photoRun) { media.getTracks().forEach(t => t.stop()); return; }
    photoVideo.srcObject = media;
    await photoVideo.play();
    if (run === photoRun) $('shutter').disabled = false;
  } catch {
    if (run !== photoRun) return;
    stopPhoto();
    $('coverMessage').textContent = '無法開啟相機，請確認權限或選擇檔案。';
  }
};
$('cancelPhoto').onclick = stopPhoto;
$('photoDialog').oncancel = stopPhoto;
window.addEventListener('pagehide',stopPhoto);
$('shutter').onclick = () => {
  if (!photoVideo.videoWidth) return;
  $('photoDialog').close();
  try { openCrop(photoVideo,photoVideo.videoWidth,photoVideo.videoHeight); }
  finally { stopPhoto(); }
};

// Normalized coordinates keep the same selection through screen rotation.
function adjustCrop(start,corner,dx,dy) {
  const clamp = (n,min,max) => Math.max(min,Math.min(n,max));
  const {left,top,right,bottom} = start;
  if (!corner) {
    dx = clamp(dx,-left,1-right);
    dy = clamp(dy,-top,1-bottom);
    crop = {left:left+dx,top:top+dy,right:right+dx,bottom:bottom+dy};
  } else {
    const rect = cropImage.getBoundingClientRect();
    const minW = Math.min(0.5,48/rect.width), minH = Math.min(0.5,48/rect.height);
    if (corner.includes('w')) crop.left = clamp(left+dx,0,right-minW);
    else crop.right = clamp(right+dx,left+minW,1);
    if (corner.includes('n')) crop.top = clamp(top+dy,0,bottom-minH);
    else crop.bottom = clamp(bottom+dy,top+minH,1);
  }
  drawCrop();
}
cropBox.onpointerdown = e => {
  if (!e.isPrimary || e.button !== 0) return;
  e.preventDefault();
  cropBox.setPointerCapture(e.pointerId);
  drag = {id:e.pointerId,x:e.clientX,y:e.clientY,corner:e.target.dataset.corner,start:{...crop}};
};
cropBox.onpointermove = e => {
  if (drag?.id !== e.pointerId) return;
  const rect = cropImage.getBoundingClientRect();
  adjustCrop(drag.start,drag.corner,(e.clientX-drag.x)/rect.width,(e.clientY-drag.y)/rect.height);
};
cropBox.onlostpointercapture = () => { drag = null; };
cropBox.onkeydown = e => {
  const offset = {ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[e.key];
  if (!offset) return;
  e.preventDefault();
  adjustCrop(crop,e.target.dataset.corner,offset[0]*0.01,offset[1]*0.01);
};
$('fullCrop').onclick = () => {
  crop = {left:0,top:0,right:1,bottom:1};
  drawCrop();
};
$('cancelCrop').onclick = () => $('cropDialog').close();
$('cropDialog').onclose = () => {
  drag = null;
  cropImage.width = cropImage.height = 0;
};
$('confirmCrop').onclick = () => {
  if (cropRun !== editorRun) return $('cropDialog').close();
  const x = crop.left*cropImage.width, y = crop.top*cropImage.height;
  const width = crop.right*cropImage.width-x, height = crop.bottom*cropImage.height-y;
  const scale = Math.min(1,800/Math.max(width,height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1,Math.round(width*scale));
  canvas.height = Math.max(1,Math.round(height*scale));
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0,0,canvas.width,canvas.height);
  context.drawImage(cropImage,x,y,width,height,0,0,canvas.width,canvas.height);
  const content = canvas.toDataURL('image/jpeg',0.85);
  if (!content.startsWith('data:image/jpeg;') || content.length > 1400000) {
    $('cropError').textContent = '無法產生封面，請縮小裁切範圍再試。';
    return;
  }
  if (beta) {
    const bytes = Uint8Array.from(atob(content.slice(content.indexOf(',')+1)),char => char.charCodeAt(0));
    if (bytes.length > 1024*1024) {
      $('cropError').textContent = '封面超過 1 MiB，請縮小裁切範圍再試。';
      return;
    }
    coverPhotoDraft = {blob:new Blob([bytes],{type:'image/jpeg'}),preview:content};
    coverUrl = $('onlineCoverUrl').value = '';
  } else coverUrl = content;
  $('cropDialog').close();
  previewCover();
};
function normalize(value) { return value.toUpperCase().replace(/[\s-]/g, ''); }
function validIsbn(s) {
  if (/^97[89]\d{10}$/.test(s)) return [...s].reduce((a,c,i) => a + Number(c)*(i%2 ? 3 : 1),0)%10 === 0;
  if (/^\d{9}[\dX]$/.test(s)) return [...s].reduce((a,c,i) => a + (c === 'X' ? 10 : Number(c))*(10-i),0)%11 === 0;
  return false;
}
function originOf(book) { return book.origin || (book.library ? '圖書館' : '未指定'); }
function updateOptions() {
  const digital = $('ebook').checked;
  $('platformField').hidden = !digital;
  $('penField').hidden = digital;
}
let libraryChanged = false;
function applyOptions(options) {
  libraryChanged = false;
  $('ebook').checked = options.format === '電子書';
  $('library').checked = Boolean(editingId && originOf(options) === '圖書館');
  $('pen').checked = options.pen === true;
  $('platform').value = options.platform || '';
  $('readerMe').checked = !familyMode || (options.readers || []).includes('我');
  $('readerChild').checked = familyMode && (options.readers || []).includes('孩子');
  updateOptions();
}
function rememberOptions(options) {
  preferences = options;
  if (beta) return;
  try { localStorage.setItem(preferenceKey,JSON.stringify(options)); } catch {}
}
$('ebook').onchange = updateOptions;
$('library').onchange = () => { libraryChanged = true; };
$('title').oninput = () => {
  if (editingId || mode !== 'manual') return;
  for (const {key,rules} of classifications) {
    if (!changedCategories.has(key)) selectCategory(key,recommendCategory({title:$('title').value},rules));
  }
};
let initialPrice = '';
function taiwanToday() {
  return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Taipei'}).format(Date.now());
}
function unfinished(book) {
  return ['尚未讀完','待閱讀','閱讀中'].includes(book.reading);
}
let continueUnknownDate = false;
function setCompletion(pending,date) {
  const unknown = !pending && (!date || date.length === 4);
  $('unfinished').checked = pending;
  $('unknownDateField').hidden = $('unknownDate').disabled = pending;
  $('unknownDate').checked = unknown;
  $('finishedField').hidden = $('finishedDate').disabled = pending || unknown;
  $('finishedDate').value = pending || unknown ? '' : date;
  $('finishedDate').required = !pending && !unknown;
  $('finishedYearField').hidden = $('finishedYear').disabled = !unknown;
  $('finishedYear').value = unknown ? date : '';
}
$('unfinished').onchange = () => setCompletion($('unfinished').checked,taiwanToday());
$('unknownDate').onchange = () => setCompletion(false,$('unknownDate').checked ? '' : taiwanToday());
function fill(book) {
  editorRun++;
  if (beta) {
    draftId = editingId || crypto.randomUUID();
    editingSnapshot = editingId ? book : null;
  }
  const completion = editingId ? book.finishedDate || '' : continueUnknownDate ? '' : taiwanToday();
  setCompletion(Boolean(editingId && unfinished(book)),completion);
  activeIsbn = book.isbn || '';
  $('bookIsbn').value = activeIsbn;
  $('optionalIsbn').hidden = mode === 'isbn' && !editingId;
  applyOptions(editingId ? book : {...preferences,format:book.format || preferences.format});
  fields.forEach(k => { $(k).value = String(book[k] ?? ''); });
  changedCategories.clear();
  initialPrice = $('price').value;
  const currency = currencyCode(book.currency);
  if ($('currency').options && !Array.from($('currency').options).some(option => option.value === currency)) {
    $('currency').add(new Option(currency, currency));
  }
  $('currency').value = currency;
  for (const {key,checkbox,rules} of classifications) {
    $(key+'Field').hidden = $(key+'Select').disabled = !$(checkbox).checked;
    const saved = editingId || book[key] || book[key+'At'];
    selectCategory(key,saved ? book[key] : recommendCategory(book,rules));
  }
  coverPhotoDraft = null;
  if (beta) {
    const online = beta.onlineCover(book.cover || '');
    $('onlineCoverUrl').value = online;
    coverUrl = beta.driveCoverId(book.cover) ? book.cover : online;
  } else coverUrl = book.cover || (activeIsbn ? coverEndpoint(activeIsbn) : '');
  activeSource = book.source || ''; activeSourceUrl = book.source_url || '';
  previewCover();
  $('source').textContent = book.source || '手動填寫資料';
  if (book.source_url?.startsWith('https://isbn.ncl.edu.tw/')) {
    const link = document.createElement('a');
    link.href = book.source_url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.textContent = book.source; $('source').replaceChildren(link);
  }
  $('entryTitle').textContent = editingId ? '編輯' : '新增書籍';
  $('scanTools').hidden = $('titleTools').hidden = true;
  $('entryModes').hidden = Boolean(editingId) || mode !== 'manual';
  $('saveNext').hidden = Boolean(editingId);
  $('isbnSummary').hidden = Boolean(editingId) || mode === 'manual';
  $('changeIsbn').textContent = mode === 'title' ? '重選版本' : '重新輸入';
  $('saveBook').className = editingId ? '' : 'secondary';
  $('saveBook').textContent = editingId ? '儲存' : '儲存並完成';
  $('confirmedIsbn').textContent = activeIsbn ? 'ISBN ' + activeIsbn : '無 ISBN';
  $('saveError').textContent = '';
  $('editor').hidden = false;
  if (!editingId) window.scrollTo?.(0,0);
}
function isbnKey(value) {
  const isbn = normalize(String(value || ''));
  // ISBN-10 and its 978 equivalent share the same nine publication digits.
  if (!validIsbn(isbn)) return '';
  if (isbn.length === 10) return '978' + isbn.slice(0,9);
  return isbn.startsWith('978') ? isbn.slice(0,12) : isbn;
}
function showDuplicates(isbn,matches) {
  const dialog = $('duplicateDialog');
  const list = $('duplicateList');
  list.replaceChildren();
  for (const book of matches) {
    const row = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = book.title;
    const detail = document.createElement('p');
    detail.className = 'muted';
    detail.textContent = (book.format || '實體書') + (familyMode ? ` · 閱讀者：${(book.readers || []).join('、') || '未指定'}` : '');
    const view = document.createElement('button');
    view.type = 'button';
    view.textContent = '查看原有紀錄';
    view.onclick = () => { dialog.close(); openBook(book.id); };
    row.append(title,detail,view);
    list.append(row);
  }
  $('duplicateIsbn').textContent = `ISBN ${isbn} · 已有 ${matches.length} 筆紀錄`;
  $('addDuplicate').onclick = () => {
    dialog.close();
    const edition = matches.find(b => (b.format || '實體書') === (preferences.format || '實體書')) || matches[0];
    const {title,authors,publisher,date,price,currency,cover,source,source_url} = edition;
    const copy = {isbn,title,authors,publisher,date,price,currency,cover,source,source_url};
    // An edit to an older entry can be newer than the last scan, independently per reader.
    for (const {key} of classifications) {
      const at = key+'At';
      const saved = matches.filter(b => b[key] || b[at]).sort((a,b) => (b[at] || 0) - (a[at] || 0))[0];
      if (saved) { copy[key] = saved[key]; copy[at] = saved[at]; }
    }
    fill(copy);
    status(familyMode ? '已帶入書目，請選擇閱讀者並確認資料。儲存後會新增一筆紀錄。' : '已帶入書目，請確認資料。儲存後會新增一筆紀錄。');
  };
  status('');
  dialog.showModal();
}
$('cancelDuplicate').onclick = () => { $('duplicateDialog').close(); $('isbn').focus(); };
async function lookup(raw,fromCamera = false) {
  const isbn = normalize(raw);
  $('isbn').value = isbn;
  if (!validIsbn(isbn)) { status('ISBN 格式或檢查碼不正確，請重新掃描。'); return; }
  cameraEntry = fromCamera;
  $('isbn').blur?.();
  const run = ++lookupRun;
  lookupController?.abort();
  stopCamera();
  $('scanConfirm').hidden = true;
  editingId = null;
  $('entryTitle').textContent = '新增書籍';
  editingRevision = null;
  $('editor').hidden = true;
  if (!databaseConnected) {
    status('正在核對書庫…');
    await libraryReady;
    if (run !== lookupRun) return;
  }
  const key = isbnKey(isbn);
  const matches = visibleRecords().filter(book => isbnKey(book.isbn) === key);
  if (matches.length) return showDuplicates(isbn,matches);
  if (beta?.demo) {
    const sample = isbnKey(beta.demo.isbn) === key;
    fill(sample ? beta.demo : {isbn});
    status(sample ? '已帶入示範書目，請確認資料後儲存。' : '這組 ISBN 沒有示範書目，可手動填寫，或試用模擬掃描。');
    return;
  }
  const controller = lookupController = new AbortController();
  const timeout = setTimeout(() => controller.abort(),15000);
  status('正在查詢書籍資料…');
  try {
    const response = await fetch('/api/book?isbn=' + encodeURIComponent(isbn), {
      headers: {'ngrok-skip-browser-warning': '1'},
      signal:controller.signal,
    });
    if (beta && response.status === 429) {
      if (run !== lookupRun) return;
      fill({isbn});
      status('書目查詢太頻繁，請稍後重試，或手動新增。');
      return;
    }
    if (!response.ok) throw Error();
    const book = await response.json();
    if (run !== lookupRun) return;
    fill(book);
    if (book.title) status('查詢完成，請確認資料後儲存。');
    else if (book.lookup_status === 'incomplete') {
      const failures = (book.warnings || []).map(w => w.source + (w.reason === 'quota' ? '查詢額度已用完（429）' : w.code ? `回傳錯誤（${w.code}）` : w.reason === 'timeout' ? '連線逾時' : w.reason === 'response' ? '資料格式異常' : '暫時無法連線')).join('；');
      status(`書目查詢未完成：${failures}。其他來源未找到這筆 ISBN，可稍後重試或先手動填寫。`);
    } else status(`目前書目來源未收錄 ISBN ${isbn}，請手動填寫書名等資料後儲存。`);
  } catch {
    if (run !== lookupRun) return;
    fill({isbn});
    status(controller.signal.aborted ? '查詢逾時，可重新查詢或先手動填寫並儲存。' : '查詢失敗，仍可手動填寫並儲存。');
  } finally {
    clearTimeout(timeout);
    if (run === lookupRun) lookupController = null;
  }
}
$('lookup').addEventListener('submit', e => { e.preventDefault(); lookup($('isbn').value); });
$('editor').addEventListener('submit', async e => {
  e.preventDefault();
  if (!databaseConnected) { $('connectionPanel').hidden = false; status(beta ? '請先連接 Google Drive，再儲存這筆紀錄。' : '請先連接資料庫，再儲存這筆紀錄。'); return; }
  if (coverLoading || saving) return;
  const keepGoing = !editingId && e.submitter === $('saveNext');
  const id = editingId;
  const run = editorRun;
  const isbn = normalize($('bookIsbn').value);
  if (!$('title').value.trim() || (isbn && !/^(?:97[89]\d{10}|\d{9}[\dX])$/.test(isbn))) {
    $('saveError').textContent = '書名必填，ISBN 可留空或填寫 10 或 13 碼。';
    return;
  }
  let cover = isbn !== activeIsbn && coverUrl === coverEndpoint(activeIsbn)
    ? (isbn ? coverEndpoint(isbn) : '') : coverUrl;
  let photo;
  if (beta) {
    const value = $('onlineCoverUrl').value.trim();
    cover = value ? beta.onlineCover(value) : (beta.driveCoverId(coverUrl) ? coverUrl : '');
    if (!value) photo = coverPhotoDraft;
    if (value && !cover) {
      $('saveError').textContent = '封面圖片網址須以 HTTPS 開頭，或留空。';
      return;
    }
  }
  const book = {isbn, cover, source: activeSource, source_url: activeSourceUrl};
  if (editingId) { book.id = editingId; book.revision = editingRevision; }
  fields.forEach(k => book[k] = $(k).value.trim());
  const original = beta ? editingSnapshot : records.find(r => r.id === editingId);
  book.library = $('library').checked;
  book.origin = book.library ? '圖書館' : '自購';
  // Keep legacy ownership metadata when editing unrelated fields.
  if (original && !libraryChanged && !book.library && originOf(original) !== '圖書館') {
    book.origin = originOf(original);
  }
  book.format = $('ebook').checked ? '電子書' : '實體書';
  book.platform = book.format === '電子書' ? $('platform').value : '';
  book.pen = book.format === '實體書' && $('pen').checked;
  book.readers = familyMode
    ? [$('readerMe').checked ? '我' : '',$('readerChild').checked ? '孩子' : ''].filter(Boolean)
    : original?.readers?.length ? [...original.readers] : ['我'];
  if (original) {
    // Preserve the retired book type only when editing an existing record.
    if (original.category) book.category = original.category;
    if (book.currency === currencyCode(original.currency)) book.currency = original.currency;
    if (book.price === initialPrice) book.price = original.price ?? '';
  }
  const pending = $('unfinished').checked;
  book.reading = pending ? '尚未讀完' : '已讀完';
  const unknown = !pending && $('unknownDate').checked;
  book.finishedDate = pending ? '' : unknown ? $('finishedYear').value : $('finishedDate').value;
  if (unknown && book.finishedDate && (!/^[0-9]{4}$/.test(book.finishedDate) || book.finishedDate === '0000')) {
    $('saveError').textContent = '讀完年份請填四位數西元年份，也可以留空。';
    return;
  }
  if (original?.reading && pending === unfinished(original) && !book.finishedDate) book.reading = original.reading;
  for (const {reader,key} of classifications) {
    if (!familyMode && reader === '孩子') {
      book[key] = original?.[key] || '';
      book[key+'At'] = original?.[key+'At'] || 0;
      continue;
    }
    book[key] = book.readers.includes(reader)
      ? categoryInputs[key].find(input => input.checked)?.value || ''
      : original?.[key] || '';
    const at = key+'At';
    const changed = book.readers.includes(reader) && (changedCategories.has(key) || book[key] !== (original?.[key] || ''));
    book[at] = changed ? Date.now() : original?.[at] || 0;
  }
  saving = true;
  $('saveError').textContent = '';
  updateSaveButtons();
  const version = sessionVersion;
  try {
    const data = beta ? {record:await beta.save({...book,id:draftId},original,photo)}
      : await api(editingId ? '/api/records/' + encodeURIComponent(editingId) : '/api/records', {
      method: editingId ? 'PUT' : 'POST', body:JSON.stringify(book),
    });
    if (version !== sessionVersion) return;
    if (id) records = records.map(r => r.id === id ? data.record : r);
    else {
      if (beta) records = records.filter(r => r.id !== data.record.id);
      records.unshift(data.record);
      const {format,platform,pen,readers} = book;
      rememberOptions({format,platform,pen,readers});
    }
    render();
    if (run !== editorRun) return;
    continueUnknownDate = keepGoing && unknown;
    $('candidates').replaceChildren();
    $('query').value = '';
    if (!keepGoing || $('journalView').hidden) {
      finishEntry();
    } else if (mode !== 'isbn') {
      beginEntry(mode);
      status('已儲存，請繼續新增。');
    } else {
      showScanner();
      $('isbn').value = '';
      window.scrollTo?.(0,0);
      if (cameraEntry) $('camera').onclick();
      else {
        status('已儲存，請輸入下一本 ISBN。');
        $('isbn').focus();
      }
    }
  } catch (error) {
    if (beta && version !== sessionVersion) return;
    const message = (beta ? '無法確認儲存結果：' : '尚未儲存：') + error.message;
    status(message);
    $('saveError').textContent = message;
  } finally {
    if (!beta || version === sessionVersion) {
      saving = false;
      updateSaveButtons();
    }
  }
});
function bookRow(book, journal = false) {
    const row = document.createElement('li'); row.className = 'book';
    const button = document.createElement('button'); button.type = 'button'; button.className = 'book-row';
    const title = document.createElement('span'); title.className = 'book-title';
    const name = document.createElement('span'); name.className = 'book-name';
    name.textContent = name.title = book.title || '未命名書籍';
    title.append(name);
    const pending = unfinished(book);
    if (pending) {
      const badge = document.createElement('span');
      badge.className = 'unfinished-badge';
      badge.textContent = '尚未讀完';
      title.append(badge);
    }
    const description = name.textContent + (pending ? '，尚未讀完' : '');
    const date = document.createElement('span'); date.className = 'book-date'; date.textContent = book.date || '未填寫';
    date.title = '出版日：' + date.textContent;
    const readers = document.createElement('span'); readers.className = 'book-readers'; readers.textContent = (book.readers || []).join('、') || '未指定';
    readers.title = '閱讀者：' + readers.textContent;
    readers.hidden = !familyMode;
    const price = document.createElement('span'); price.className = 'book-price'; price.textContent = priceLabel(book);
    price.title = price.textContent;
    button.setAttribute('aria-label', `查看 ${description} 詳細資料，出版日 ${date.textContent}${familyMode ? '，閱讀者 '+readers.textContent : ''}，${price.textContent}`);
    button.append(thumbnail(book),title,date,readers,price);
    if (journal) {
      if (!book.readers?.length) readers.hidden = true;
      const origin = document.createElement('span');
      origin.className = 'book-origin';
      origin.textContent = [originOf(book) === '未指定' ? book.source || '未指定' : originOf(book),
        book.format === '電子書' ? book.platform || '電子書' : book.pen ? '點讀書' : ''].filter(Boolean).join(' · ');
      origin.title = origin.textContent;
      button.append(origin);
      button.setAttribute('aria-label', `查看 ${description} 詳細資料，來源 ${origin.textContent}${familyMode ? '，閱讀者 '+readers.textContent : ''}，${price.textContent}`);
    }
    button.value = book.id;
    button.onclick = () => openBook(book.id,{
      listId:journal ? 'list' : 'shelfList', id:book.id,
      index:Array.prototype.indexOf.call(row.parentNode.children,row),
      top:button.getBoundingClientRect().top,
    });
    row.append(button); return row;
}
function render() {
  const books = visibleRecords();
  $('count').textContent = books.length;
  renderPriceTotals();
  const list = $('list'); list.replaceChildren();
  if (!books.length) { const p = document.createElement('li'); p.className = 'empty'; p.textContent = '還沒有書籍。掃描第一本書開始記錄吧。'; list.append(p); }
  books.forEach(book => list.append(bookRow(book, true)));
  renderShelf();
}
function currencyCode(value) {
  const code = String(value || '').trim().toUpperCase();
  if (['RMB','人民幣','人民币'].includes(code)) return 'CNY';
  return code || 'TWD';
}
const twdRates = new Map([['TWD',1],['USD',32],['CNY',5],['JPY',0.25],['HKD',5]]);
function priceInCents(book,missingRates) {
  if (book.price == null || String(book.price).trim() === '') return 0;
  const amount = Number(book.price);
  if (!Number.isFinite(amount) || amount < 0) return 0;
  const currency = currencyCode(book.currency);
  const rate = twdRates.get(currency);
  if (!rate) { missingRates?.add(currency); return 0; }
  // Round up to whole TWD only after summing.
  return Math.round((amount + Number.EPSILON) * 100) * rate;
}
// Records are newest first. Prefer the first known list price for each edition.
function editions(books) {
  const unique = new Map();
  for (const book of books) {
    const isbn = isbnKey(book.isbn);
    const key = isbn ? isbn + ':' + (book.format || '實體書') : 'id:' + book.id;
    const previous = unique.get(key);
    if (!previous || !String(previous.price ?? '').trim()) unique.set(key,book);
  }
  return [...unique.values()];
}
function money(cents) { return 'NT$ ' + Math.ceil(cents / 100).toLocaleString('zh-TW'); }
function breakdown(books) {
  for (const [id,subset] of [
    ['physicalTotal',books.filter(b => b.format !== '電子書')],
    ['digitalTotal',books.filter(b => b.format === '電子書')],
    ['loanTotal',books.filter(b => originOf(b) === '圖書館')],
  ]) {
    if (id === 'digitalTotal') {
      // Keep the non-loan price when the same edition is also in the library records.
      subset.sort((a,b) => Number(originOf(a) === '圖書館') - Number(originOf(b) === '圖書館'));
    }
    const items = editions(subset);
    $(id).textContent = items.length + ' 本 · ' + money(items.reduce((sum,b) => sum + priceInCents(b),0));
  }
  $('penTotal').textContent = editions(books.filter(b => b.pen)).length + ' 本';
}
function renderPriceTotals() {
  const totals = {'全部':0,'我':0,'孩子':0};
  const missingRates = new Set();
  for (const book of editions(visibleRecords())) totals['全部'] += priceInCents(book,missingRates);
  for (const book of visibleRecords()) {
    const cents = priceInCents(book,missingRates);
    for (const reader of ['我','孩子']) {
      if (book.readers?.includes(reader)) totals[reader] += cents;
    }
  }
  for (const [reader,ids] of [['全部',['priceTotal']],['我',['myPriceTotal','shelfMyPriceTotal']],['孩子',['childPriceTotal','shelfChildPriceTotal']]]) {
    const label = 'NT$ ' + Math.ceil(totals[reader] / 100).toLocaleString('zh-TW');
    ids.forEach(id => { $(id).textContent = label; });
  }
  for (const id of ['rateNote','shelfRateNote']) {
    $(id).hidden = !missingRates.size;
    $(id).textContent = missingRates.size ? `${[...missingRates].join('、')} 尚未設定匯率，未計入${beta ? '定價總額' : '資產'}。` : '';
  }
}
function renderCategoryStats(eligible) {
  const panel = $('categoryStats');
  panel.replaceChildren();
  panel.hidden = familyMode && !shelfFilters.readers.length;
  for (const {reader,key,rules} of classifications) {
    if (familyMode ? !shelfFilters.readers.includes(reader) : reader !== '我') continue;
    const group = document.createElement('div');
    group.className = 'category-grid';
    group.setAttribute('role','group');
    group.setAttribute('aria-label',familyMode ? reader + '的分類' : '書籍分類');
    const totals = new Map([...categoryNames(rules),''].map(name => [name,{count:0,cents:0}]));
    for (const book of eligible) {
      if (familyMode ? !book.readers?.includes(reader) : !ownRecord(book)) continue;
      const total = totals.get(book[key] || '');
      if (total) { total.count++; total.cents += priceInCents(book); }
    }
    for (const [name,{count,cents}] of totals) {
      const button = document.createElement('button');
      const active = shelfFilters.topic?.reader === reader && shelfFilters.topic.name === name;
      button.type = 'button';
      button.setAttribute('aria-pressed',String(active));
      const amount = document.createElement('span');
      amount.textContent = 'NT$ ' + Math.ceil(cents/100).toLocaleString('zh-TW');
      button.textContent = (name || '未分類') + ' · ' + count + ' 本';
      button.append(amount);
      button.onclick = () => {
        shelfFilters.topic = active ? null : {reader,key,name};
        renderShelf();
        $(key+'Stats'+name).focus();
      };
      button.id = key+'Stats'+name;
      group.append(button);
    }
    panel.append(group);
  }
}
const topicOptions = new Map();
function renderTopicOptions() {
  topicOptions.clear();
  const all = document.createElement('option');
  all.value = ''; all.textContent = '全部';
  $('filterTopic').replaceChildren(all);
  for (const {reader,key,rules} of classifications) {
    if (!familyMode && reader === '孩子') continue;
    for (const name of [...categoryNames(rules),'']) {
      const option = document.createElement('option');
      option.value = key + ':' + name;
      option.textContent = (familyMode ? reader + ' · ' : '') + (name || '未分類');
      topicOptions.set(option.value,{reader,key,name});
      $('filterTopic').append(option);
    }
  }
}
renderTopicOptions();
$('filterTopic').onchange = () => {
  shelfFilters.topic = topicOptions.get($('filterTopic').value) || null;
  if (shelfFilters.topic && shelfFilters.readers.length && !shelfFilters.readers.includes(shelfFilters.topic.reader)) {
    shelfFilters.readers = [shelfFilters.topic.reader];
  }
  renderShelf();
};
const filterIds = ['filterOrigin','filterFormat','filterPlatform','filterPen'];
for (const id of filterIds) $(id).onchange = renderShelf;
$('readingYear').value = taiwanToday().slice(0,4);
$('readingYear').oninput = renderAnnual;
function matchesReader(book) {
  return !familyMode || !shelfFilters.readers.length || shelfFilters.readers.some(reader => book.readers?.includes(reader));
}
function renderAnnual() {
  const year = $('readingYear').value;
  const list = $('annualList');
  list.replaceChildren();
  if (!/^[0-9]{1,4}$/.test(year) || !Number(year)) {
    $('annualCount').textContent = '請輸入年份';
    return;
  }
  const prefix = year.padStart(4,'0');
  const books = visibleRecords().filter(book => matchesReader(book) && book.reading === '已讀完' &&
    (book.finishedDate === prefix || book.finishedDate?.startsWith(prefix + '-')))
    .sort((a,b) => b.finishedDate.localeCompare(a.finishedDate));
  $('annualCount').textContent = year + ' 年讀完 ' + books.length + ' 冊 · 書單';
  books.forEach((book,index) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.value = book.id;
    button.textContent = (book.finishedDate.slice(5) || '月日不詳') + '　' + book.title;
    button.onclick = () => openBook(book.id,{listId:'annualList',id:book.id,index,top:button.getBoundingClientRect().top});
    item.append(button);
    list.append(item);
  });
}
function renderShelf() {
  renderAnnual();
  for (const [id,reader] of Object.entries(readerButtons)) {
    $(id).setAttribute('aria-pressed',String(shelfFilters.readers.includes(reader)));
  }
  const [origin,format,platform,pen] = filterIds.map(id => $(id).value);
  const topic = shelfFilters.topic;
  $('filterTopic').value = topic ? topic.key + ':' + topic.name : '';
  $('clearShelfFilters').hidden = !(topic || shelfFilters.readers.length || origin || format || platform || pen);
  const eligible = visibleRecords().filter(book =>
    (!origin || originOf(book) === origin) && (!format || (book.format || '實體書') === format) &&
    (!platform || book.platform === platform) && (!pen || Boolean(book.pen) === (pen === 'yes')) &&
    matchesReader(book)
  );
  renderCategoryStats(eligible);
  const selected = topic ? eligible.filter(book => (!familyMode || book.readers?.includes(topic.reader)) && (book[topic.key] || '') === topic.name) : eligible;
  breakdown(selected);
  $('shelfSearch').oninput = () => renderSearchResults(selected);
  renderSearchResults(selected);
}
function renderSearchResults(selected) {
  const query = $('shelfSearch').value.trim().toLowerCase();
  const isbn = normalize(query);
  const results = query ? selected.filter(book => book.title.toLowerCase().includes(query) ||
    (isbn && normalize(book.isbn || '').includes(isbn))) : selected;
  $('shelfCount').textContent = `顯示 ${results.length} 本 · 全部 ${visibleRecords().length} 本`;
  const list = $('shelfList'); list.replaceChildren();
  if (!results.length) {
    const empty = document.createElement('li'); empty.className = 'empty';
    empty.textContent = visibleRecords().length ? '沒有符合條件的書籍，試試其他選項或清除篩選。' : '書冊還是空的，先新增一本書吧。';
    list.append(empty);
  }
  results.forEach(book => list.append(bookRow(book)));
}
function showJournal() {
  $('journalView').hidden = false; $('bookshelfView').hidden = true;
  $('openBookshelf').setAttribute('aria-expanded','false');
}
$('openBookshelf').onclick = () => {
  if ($('journalView').hidden) { showJournal(); return; }
  if (!databaseConnected) {
    showJournal(); $('connectionPanel').hidden = false;
    connectionStatus('請先登入，再開啟我的書冊。');
    $('connectionPanel').scrollIntoView({behavior:'smooth'}); return;
  }
  if (saving) return;
  if (!$('entryPanel').hidden && $('editor').hidden) setEntryOpen(false);
  else stopCamera();
  renderShelf(); $('shelfStatus').textContent = '';
  showShelf();
};
function showShelf() {
  $('journalView').hidden = true; $('bookshelfView').hidden = false;
  $('openBookshelf').setAttribute('aria-expanded','true');
}
for (const [id,reader] of Object.entries(readerButtons)) {
  $(id).onclick = () => {
    const {readers} = shelfFilters;
    shelfFilters.readers = readers.includes(reader) ? readers.filter(r => r !== reader) : [...readers,reader];
    shelfFilters.topic = null;
    renderShelf();
  };
}
$('clearShelfFilters').onclick = () => {
  shelfFilters.topic = null;
  shelfFilters.readers = [];
  for (const id of filterIds) $(id).value = '';
  renderShelf();
  $(familyMode ? 'filterMe' : 'shelfSearch').focus();
};
function priceLabel(book) {
  if (book.price === '' || book.price == null) return '價格未填';
  const amount = Number(book.price);
  const label = Number.isFinite(amount) ? amount.toLocaleString('zh-TW') : String(book.price);
  return (book.currency === 'TWD' || !book.currency ? 'NT$ ' : book.currency + ' ') + label;
}
function thumbnail(book) {
  const holder = document.createElement('span'); holder.className = 'book-thumb'; holder.setAttribute('aria-hidden', 'true');
  const fallback = document.createElement('span'); fallback.className = 'cover-placeholder'; fallback.textContent = book.title || '閱讀存摺'; holder.append(fallback);
  if (beta || book.isbn || book.cover) {
    const img = document.createElement('img'); img.alt = ''; img.loading = 'lazy';
    img.onload = () => { fallback.hidden = true; };
    setCoverImage(img, book.cover, book.isbn, () => img.remove()); holder.append(img);
  }
  return holder;
}
function openBook(id,position = null) {
  const book = visibleRecords().find(item => item.id === id);
  if (!book || !databaseConnected || saving || (beta && $('refreshRecords').disabled)) return;
  if (!$('entryPanel').hidden && !$('editor').hidden && !confirm('正在新增的書尚未儲存。要放棄新增並開啟這筆書籍資料嗎？')) return;
  stopCamera();
  editPosition = position;
  editingId = book.id;
  editingRevision = book.revision;
  $('bookDialog').append($('editor'));
  $('coverSummary').append($('cover'));
  $('coverPicker').append($('coverControls'));
  fill(book);
  $('deleteBook').onclick = async () => {
    if (!databaseConnected || saving) return;
    const message = beta?.demo ? '確定移除這筆示範紀錄？' : beta
      ? '確定從書單移除這本書？舊紀錄和筆記仍會留在 Google 試算表；有檢視權的人仍可看到。已上傳的封面也會保留在 Google Drive。'
      : '確定刪除這筆閱讀紀錄？';
    if (!confirm(!familyMode && book.readers?.includes('孩子') ? '這本書也有孩子的閱讀紀錄，移除後兩種模式都不再顯示此筆紀錄。\n\n'+message : message)) return;
    const version = sessionVersion;
    saving = true;
    updateSaveButtons();
    try {
      if (beta) await beta.remove(book);
      else await api('/api/records/' + encodeURIComponent(book.id), {method:'DELETE', body:JSON.stringify({revision:book.revision})});
      if (version !== sessionVersion) return;
      records = records.filter(item => item.id !== book.id);
      render();
      finishEntry(beta?.demo ? '已移除示範紀錄。' : beta ? '已從書單移除。舊紀錄和筆記仍保留在試算表。' : '已從資料庫刪除閱讀紀錄。');
    } catch (error) { if (version === sessionVersion) $('saveError').textContent = error.message; }
    finally { if (version === sessionVersion) { saving = false; updateSaveButtons(); } }
  };
  $('bookDialog').showModal();
}
$('closeBook').onclick = closeEntry;
$('bookDialog').addEventListener('click',event => {
  if (!$('coverPicker').contains(event.target)) $('coverPicker').open = false;
});
$('bookDialog').addEventListener('cancel',event => {
  event.preventDefault();
  closeEntry();
});

$('backup').onclick = async () => {
  try {
    const response = await api('/api/backup', {}, true);
    const url = URL.createObjectURL(await response.blob());
    const a = document.createElement('a'); a.href = url;
    a.download = (response.headers.get('Content-Disposition') || '').includes('.json') ? 'reading-passbook.json' : 'reading-passbook.sqlite3'; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { connectionStatus(error.message); }
};
$('export').onclick = () => {
  const keys = ['isbn', ...csvFields, 'readers', 'library','id','origin','format','platform','pen','finishedDate'];
  const quote = v => '"' + String(v ?? '').replace(/^[=+@-]/, "'$&").replace(/"/g, '""') + '"';
  const csv = '\ufeff' + [keys.join(','), ...records.map(r => keys.map(k => quote(k === 'library' ? (r.library === true ? '是' : '否') : k === 'readers' ? (r.readers || []).join('、') : r[k])).join(','))].join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], {type:'text/csv;charset=utf-8'}));
  const a = document.createElement('a'); a.href = url; a.download = beta?.demo ? 'reading-passbook-demo.csv' : 'reading-passbook.csv'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
};
function stopCamera() {
  cameraRun++;
  scanning = false;
  clearTimeout(scanTimer); scanTimer = null;
  resetScanCandidate();
  if (controls) { controls.stop(); controls = null; }
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  $('video').srcObject = null; $('cameraArea').hidden = true;
  $('camera').hidden = $('camera').disabled = false;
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
  lookup(s,true);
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
  if (!$('scanConfirm').hidden) return lookup($('scannedIsbn').value,true);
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
  if (beta?.demo) return lookup(beta.demo.isbn);
  if (!globalThis.isSecureContext) { status('手機相機需要 HTTPS。請在電腦執行 python server.py --ngrok（需先設定 ngrok 帳號），或 python server.py --mobile，再用手機開啟終端機顯示的 HTTPS 網址。'); return; }
  if (!navigator.mediaDevices?.getUserMedia) { status('此瀏覽器不支援相機，請改用 Safari 或 Chrome 開啟，或手動輸入 ISBN。'); return; }
  if (scanning) return;
  lookupRun++;
  lookupController?.abort();
  window.scrollTo?.(0,0);
  resetScanCandidate();
  $('scanConfirm').hidden = true; $('editor').hidden = true;
  const run = ++cameraRun;
  let stage = 'permission';
  scanning = true; $('cameraArea').hidden = false; $('camera').hidden = $('camera').disabled = true;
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
    if (scanning) status('');
  } catch (error) {
    if (run !== cameraRun) return;
    console.error('Camera failed at ' + stage, error);
    stopCamera(); status(cameraError(error, stage));
  }
};
$('stop').onclick = () => { stopCamera(); status(''); };
$('isbn').addEventListener('focus',() => {
  if (scanning) { stopCamera(); status(''); }
});
window.addEventListener('pagehide', stopCamera);
render();
updateSaveButtons();
var libraryReady = initializeLibrary();
