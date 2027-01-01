const drive = 'https://www.googleapis.com/drive/v3/files';
const driveUpload = 'https://www.googleapis.com/upload/drive/v3/files';
const sheets = 'https://sheets.googleapis.com/v4/spreadsheets/';
const mimeType = 'application/vnd.google-apps.spreadsheet';
const marker = 'readingPassbookBeta';
const readingMode = 'readingPassbookMode';
const columns = 'id revision action title isbn authors publisher date price currency reading finishedDate readers adultCategory childCategory adultCategoryAt childCategoryAt origin format platform pen notes cover source source_url'.split(' ');
const range = 'A:Y';
const invalid = '試算表格式或版本不完整，請檢查標題列與資料或還原版本。';
const conflict = '這本書已變更，請重新載入書單後再編輯。';
const missing = '找不到閱讀存摺，請確認 Google 帳號、檔案權限及垃圾桶。';
function fail(message, disconnect = false) {
  throw Object.assign(new Error(message),{disconnect});
}

export function onlineCover(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {}
  return '';
}

export function driveCoverId(value) {
  return /^drive:([\w-]+)$/.exec(value)?.[1] || '';
}

function savedCover(value) {
  return driveCoverId(value) ? value : onlineCover(value);
}

function encode(book) {
  return columns.map(key => {
    if (key === 'readers') return (book.readers || []).join('、');
    if (key === 'cover') return savedCover(book.cover);
    return String(book[key] ?? '');
  });
}

function decode(values) {
  if (JSON.stringify(values?.[0]) !== JSON.stringify(columns)) fail('試算表標題列缺少欄位或順序不符，請檢查第一張工作表的 A1:Y1。');
  const histories = new Map();
  for (const row of values.slice(1)) {
    if (!row.length) continue;
    const book = Object.fromEntries(columns.map((key,i) => [key,String(row[i] ?? '')]));
    book.revision = Number(book.revision);
    if (!book.id || !Number.isSafeInteger(book.revision) || book.revision < 1 ||
        !['save','delete'].includes(book.action) || (book.action === 'save' && !book.title)) fail(invalid);
    book.readers = book.readers ? book.readers.split('、') : [];
    book.pen = book.pen === 'true';
    book.library = book.origin === '圖書館';
    book.cover = savedCover(book.cover);
    if (!histories.has(book.id)) histories.set(book.id,new Map());
    const versions = histories.get(book.id);
    const prior = versions.get(book.revision);
    if (prior && JSON.stringify(prior) !== JSON.stringify(book)) {
      fail('偵測到同冊同版的衝突，已停止寫入。請在試算表核對兩列並保留正確版本。');
    }
    versions.set(book.revision,book);
  }
  const latest = new Map();
  for (const [id,versions] of histories) {
    const book = versions.get(versions.size);
    if (!book) fail('試算表缺少部分書籍版本，請檢查 revision 欄或還原版本。');
    latest.set(id,book);
  }
  return latest;
}

export function createStore(token,expiresIn,fetcher = fetch) {
  const deadline = Date.now() + Number(expiresIn)*1000;
  let fileId = '', busy = false, familyMode = true;
  const coverUploads = new WeakMap();
  const controller = new AbortController();
  function close() {
    token = '';
    controller.abort();
  }
  async function request(url,method = 'GET',body,{contentType = 'application/json', image = false, cover = false, allowConflict = false} = {}) {
    if (!token || !(Date.now() < deadline)) fail('Google 授權已到期，請重新連接。',true);
    let response,data;
    try {
      response = await fetcher(url,{
        method,redirect:'error',credentials:'omit',cache:'no-store',signal:controller.signal,
        headers:{Authorization:'Bearer '+token,...(body ? {'Content-Type':contentType} : {})},
        body:contentType === 'application/json' ? JSON.stringify(body) : body
      });
      data = image && response.ok ? await response.blob() : await response.json().catch(() => null);
    } catch { fail('Google 連線中斷，請重新載入確認寫入結果。'); }
    if (!token) fail('已登出。');
    if (response.ok && data) return data;
    if (allowConflict && response.status === 409) return null;
    const api = url.startsWith(sheets) ? 'Google Sheets API' : 'Google Drive API';
    const reason = data?.error?.errors?.[0]?.reason;
    // Map known error codes only. Never display Google response bodies or request headers.
    const details = data?.error?.details;
    const has = code => Array.isArray(details) && details.some(item => item?.reason === code);
    if (response.status === 401) fail(api+'（401）授權已失效或撤銷，請重新連接。',true);
    if (reason === 'accessNotConfigured' || has('SERVICE_DISABLED')) {
      fail(api+' 尚未啟用或設定尚未生效。請開發者在 公開版用戶端所屬的 Google Cloud 專案啟用此 API，稍後再試。');
    }
    if (reason === 'storageQuotaExceeded' || response.status === 507) fail('Google Drive 空間不足，請釋放空間後重試。');
    if (cover && [403,404].includes(response.status)) fail('無法存取 Google Drive 封面，請確認檔案和資料夾權限。');
    if (response.status === 404) fail(missing,true);
    if (response.status === 429 || /rateLimit|userRateLimit/i.test(reason)) fail('Google 使用次數已達上限，請稍後重試。');
    if (response.status === 403) {
      if (reason === 'insufficientPermissions' || has('ACCESS_TOKEN_SCOPE_INSUFFICIENT')) {
        fail(api+'（403）缺少檔案存取授權。請重新連接並允許存取 App 建立的檔案（drive.file）。',true);
      }
      if (reason === 'domainPolicy') fail(api+'（403）遭組織政策限制，請聯絡 Google Workspace 管理員。',true);
      if (reason === 'insufficientFilePermissions') fail(api+'（403）無權操作這份試算表，請確認帳號及檔案權限。',true);
      fail(api+'（403）拒絕存取。請確認 公開版專案已啟用此 API，並檢查帳號及檔案權限。',true);
    }
    fail('無法存取 Google 試算表，請檢查服務設定或稍後重試。');
  }
  async function coverFolder() {
    const folderType = 'application/vnd.google-apps.folder';
    const params = new URLSearchParams({
      q:`'me' in owners and trashed = false and mimeType = '${folderType}' and appProperties has { key='readingPassbookCovers' and value='${fileId}' }`,
      spaces:'drive',fields:'nextPageToken,incompleteSearch,files(id,shared)',orderBy:'createdTime'
    });
    do {
      const page = await request(drive+'?'+params);
      if (page.incompleteSearch || !Array.isArray(page.files)) fail('Drive 封面資料夾搜尋不完整，請再試一次。');
      const folder = page.files.find(item => item.id && item.shared === false);
      if (folder) return folder.id;
      if (!page.nextPageToken) break;
      params.set('pageToken',page.nextPageToken);
    } while (true);
    const folder = await request(drive+'?fields=id,shared','POST',{
      name:'閱讀存摺封面',mimeType:folderType,appProperties:{readingPassbookCovers:fileId}
    },{cover:true});
    if (!folder.id || folder.shared !== false) fail('無法建立私人封面資料夾。');
    return folder.id;
  }
  async function uploadCover(photo) {
    if (photo.blob?.type !== 'image/jpeg' || !photo.blob.size || photo.blob.size > 1024*1024) {
      fail('封面須為 1 MiB 以內的 JPEG 圖片。');
    }
    let upload = coverUploads.get(photo);
    if (!upload) {
      const folder = await coverFolder();
      const {ids} = await request(drive+'/generateIds?count=1&space=drive');
      if (!/^[\w-]+$/.test(ids?.[0] || '')) fail('無法取得 Google Drive 封面識別碼。');
      upload = {id:ids[0],folder,complete:false};
      coverUploads.set(photo,upload);
    }
    if (!upload.complete) {
      const appProperties = {readingPassbookCover:fileId};
      const metadata = {id:upload.id,name:`封面-${upload.id}.jpg`,mimeType:'image/jpeg',parents:[upload.folder],appProperties};
      const boundary = 'passbook_'+crypto.randomUUID();
      const body = new Blob([
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
        `--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`,photo.blob,`\r\n--${boundary}--\r\n`
      ]);
      const uploaded = await request(driveUpload+'?uploadType=multipart&fields=id','POST',body,{
        contentType:'multipart/related; boundary='+boundary,cover:true,allowConflict:true
      });
      if (uploaded) {
        if (uploaded.id !== upload.id) fail('無法確認封面上傳結果。');
      } else {
        const existing = await request(drive+'/'+upload.id+'?fields=id,trashed,mimeType,parents,appProperties','GET',undefined,{cover:true});
        if (existing.id !== upload.id || existing.trashed || existing.mimeType !== 'image/jpeg' ||
            !existing.parents?.includes(upload.folder) || existing.appProperties?.readingPassbookCover !== fileId) {
          fail('無法確認先前上傳的封面。');
        }
      }
      upload.complete = true;
    }
    return 'drive:'+upload.id;
  }
  async function readCover(value) {
    const id = driveCoverId(value);
    if (!id) fail('Google Drive 封面識別碼無效。');
    const image = await request(drive+'/'+id+'?alt=media','GET',undefined,{image:true,cover:true});
    if (image.type !== 'image/jpeg' || !image.size || image.size > 1024*1024) fail('Google Drive 封面格式無效。');
    return image;
  }
  async function find() {
    const params = new URLSearchParams({
      q:"'me' in owners and appProperties has { key='"+marker+"' and value='v1' }",
      spaces:'drive',fields:'nextPageToken,incompleteSearch,files(id,trashed,mimeType,appProperties)'
    });
    const files = [];
    do {
      const page = await request(drive+'?'+params);
      if (page.incompleteSearch || !Array.isArray(page.files)) fail('Drive 搜尋不完整，請再試一次。');
      files.push(...page.files);
      if (!page.nextPageToken) break;
      params.set('pageToken',page.nextPageToken);
    } while (true);
    const active = files.filter(file => !file.trashed);
    if (active.length > 1) fail('找到多份閱讀存摺，請先在 Drive 核對並只保留一份。');
    if (!active.length && files.length) fail(missing);
    if (active.length && (active[0].mimeType !== mimeType || !active[0].id)) fail(invalid);
    // Missing preference means an existing pre-feature book.
    familyMode = active[0]?.appProperties?.[readingMode] !== 'personal';
    return active[0]?.id;
  }
  function values() {
    if (!fileId) fail(missing);
    return sheets+encodeURIComponent(fileId)+'/values/';
  }
  async function checkBlank() {
    // A:Y alone cannot rule out other tabs, values outside the schema, or formulas returning "".
    const fields = 'sheets(properties(sheetId,sheetType,title),data(rowData(values(userEnteredValue,note))))';
    const {sheets:tabs} = await request(sheets+encodeURIComponent(fileId)+'?fields='+encodeURIComponent(fields));
    const tab = tabs?.[0];
    if (tabs?.length !== 1 || tab?.properties?.sheetType !== 'GRID' || !tab.properties.title ||
        tab.data?.some(grid => grid.rowData?.length)) {
      fail('書單範圍空白，但無法確認整份試算表為空。請檢查其他分頁、欄位或版本紀錄，未寫入任何資料。');
    }
    return tab.properties.sheetId;
  }
  async function read(confirmRepair) {
    const data = await request(values()+range+'?valueRenderOption=UNFORMATTED_VALUE');
    if (typeof confirmRepair === 'function' && data.range && (data.values === undefined || data.values?.length === 0)) {
      const tabId = await checkBlank();
      if (!confirmRepair('找到一份空白的「閱讀存摺」，上次可能未完成設定。是否在原檔補上標題列？若之前已存過書，請取消並先檢查 Google 試算表版本紀錄。')) {
        fail('已取消補上標題列，原檔未變更。');
      }
      if (await find() !== fileId || await checkBlank() !== tabId) fail('試算表已變更，請重新連接。');
      // Insert instead of replacing A1:Y1 if another device writes after the check.
      await request(values()+range+':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS','POST',{values:[columns]});
      return read();
    }
    return decode(data.values);
  }
  async function open(confirmCreate) {
    fileId = await find();
    if (!fileId) {
      if (!confirmCreate(missing+' 若是第一次使用，是否建立新的私人試算表？')) fail('已取消建立，未變更 Drive。');
      fileId = await find();
      if (!fileId) {
        const file = await request(drive,'POST',{name:'閱讀存摺',mimeType,appProperties:{[marker]:'v1',[readingMode]:'personal'}});
        fileId = file.id;
        await request(values()+'A1:Y1?valueInputOption=RAW','PUT',{values:[columns]});
        if (await find() !== fileId) fail('Drive 尚未確認新檔案，請稍後重新連接。');
      }
    }
    return load(confirmCreate);
  }
  async function load(confirmRepair) {
    return [...(await read(confirmRepair)).values()].filter(book => book.action === 'save').reverse();
  }
  async function setFamilyMode(enabled) {
    if (typeof enabled !== 'boolean') fail('閱讀模式設定無效。');
    if (!fileId || await find() !== fileId) fail(missing);
    const value = enabled ? 'family' : 'personal';
    const updated = await request(drive+'/'+encodeURIComponent(fileId)+'?fields=id,appProperties','PATCH',{appProperties:{[readingMode]:value}});
    if (updated.id !== fileId || updated.appProperties?.[readingMode] !== value || updated.appProperties?.[marker] !== 'v1') fail('無法確認閱讀模式設定，請重新載入後再試。');
    familyMode = enabled;
    return familyMode;
  }
  async function change(book,original,remove = false,photo) {
    const latest = (await read()).get(book.id);
    const next = remove ? {id:book.id,action:'delete',pen:false} : {...book,pen:!!book.pen,action:'save'};
    next.revision = (original?.revision || 0)+1;
    const canWrite = original ? latest && latest.revision === book.revision &&
      JSON.stringify(encode(latest)) === JSON.stringify(encode(original)) : !latest;
    if (photo) {
      if (!canWrite && !coverUploads.get(photo)?.complete) fail(conflict);
      next.cover = await uploadCover(photo);
    }
    const row = encode(next);
    function matches(item) {
      return item && encode(item).every((value,i) => value === row[i] ||
        (!original && columns[i].endsWith('CategoryAt')));
    }
    if (matches(latest)) return latest;
    if (!canWrite || (remove && !original)) fail(conflict);
    // Never address an existing row by position. A racing writer leaves both versions visible.
    await request(values()+range+':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS','POST',{values:[row]});
    const result = (await read()).get(book.id);
    if (!matches(result)) fail(conflict);
    return result;
  }
  async function exclusive(fn) {
    if (!token) fail('Google 授權已到期，請重新連接。',true);
    if (busy) fail('正在處理書單，請稍候。');
    busy = true;
    try {
      return await (globalThis.navigator?.locks
        ? navigator.locks.request('reading-passbook-beta',{signal:controller.signal},fn) : fn());
    } finally { busy = false; }
  }
  return {close,readCover,open:confirm => exclusive(() => open(confirm)),load:() => exclusive(async () => {
      if (!fileId || await find() !== fileId) fail(missing,true);
      return load();
    }),
    setFamilyMode:enabled => exclusive(() => setFamilyMode(enabled)),
    get familyMode() { return familyMode; },
    save:(book,original,photo) => exclusive(() => change(book,original,false,photo)),
    remove:book => exclusive(() => change(book,book,true)),
    get url() { return 'https://docs.google.com/spreadsheets/d/'+encodeURIComponent(fileId)+'/edit'; }};
}
