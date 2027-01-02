import {createStore,driveCoverId,onlineCover} from './sheets.mjs';

export function createBeta(window,document,connect = createStore) {
  const scope = 'https://www.googleapis.com/auth/drive.file';
  const $ = id => document.getElementById(id);
  let store, generation = 0;
  let hooks;
  const covers = new Map();
  window.addEventListener('pagehide',() => {
    if (hooks) reset('請重新連接 Google Drive。');
  });

  function reset(message) {
    generation++;
    store?.close();
    store = undefined;
    for (const cover of covers.values()) if (cover.url) URL.revokeObjectURL(cover.url);
    covers.clear();
    hooks.clear();
    $('tools').hidden = $('recentBooks').hidden = $('journalLedger').hidden = $('readerTotalsNote').hidden = true;
    $('retryGoogle').disabled = false;
    hooks.status(message);
  }

  async function run(operation) {
    const current = store;
    try {
      return await operation(current);
    } catch (error) {
      if (store === current && error.disconnect) reset(error.message);
      throw error;
    }
  }

  function coverImage(value) {
    const cached = covers.get(value);
    if (cached) return cached.promise;
    const current = store;
    const cover = {};
    cover.promise = run(current => current.readCover(value)).then(blob => {
      if (store !== current) throw new Error('已登出。');
      cover.url = URL.createObjectURL(blob);
      return cover.url;
    }).catch(error => {
      if (covers.get(value) === cover) covers.delete(value);
      throw error;
    });
    covers.set(value,cover);
    return cover.promise;
  }

  async function authorize() {
    const attempt = ++generation;
    const button = $('retryGoogle');
    button.disabled = true;
    hooks.status('請選擇要存放書單的 Google 帳號。');
    const cancel = message => {
      if (attempt === generation) reset(message);
    };
    try {
      const oauth = window.google.accounts.oauth2;
      const client = oauth.initTokenClient({
        client_id:document.querySelector('meta[name="beta-client"]').content,
        scope,include_granted_scopes:false,prompt:'select_account',
        error_callback:error => cancel(error.type === 'popup_failed_to_open'
          ? '請允許 Google 彈出視窗後重試。' : '已取消 Google 授權，可隨時重新連接。'),
        callback:async result => {
          if (attempt !== generation) return;
          if (result.error || !result.access_token || !oauth.hasGrantedAllScopes(result,scope)) {
            return cancel('未取得 Google Drive 授權，請重新連接並允許存取 App 建立的檔案。');
          }
          hooks.status('正在尋找你的閱讀存摺…');
          store = connect(result.access_token,result.expires_in);
          try {
            const books = await store.open(message => window.confirm(message));
            if (attempt !== generation) return;
            hooks.show(books,store.familyMode);
            $('tools').hidden = $('recentBooks').hidden = $('journalLedger').hidden = false;
            $('readerTotalsNote').hidden = store.familyMode === false;
          } catch (error) { cancel(error.message); }
        }
      });
      client.requestAccessToken();
    } catch { cancel('無法開啟 Google 授權，請重新整理後再試。'); }
  }

  async function start(ui) {
    hooks = ui;
    $('connectionPanel').hidden = $('googleLogin').hidden = false;
    $('connectionHint').textContent = '用 Google 帳號直接開始，無需另行註冊。首次連接時，確認後會在你的 Google Drive 建立私人試算表。';
    const inApp = /FBAN|FBAV|FB_IAB|Instagram|Barcelona|Threads/i.test(window.navigator?.userAgent || '');
    $('browserNotice').hidden = !inApp;
    $('browserHelp').hidden = inApp;
    const hostname = window.location?.hostname || '';
    const domain = hostname.endsWith('.workers.dev') ? hostname.split('.').slice(-3).join('.') : '';
    $('oauthDomain').textContent = domain;
    $('oauthDomainNotice').hidden = !domain;
    $('googleButton').hidden = true;
    $('logout').textContent = '登出閱讀存摺／切換帳號';
    $('logout').onclick = () => reset('已登出閱讀存摺，可重新選擇 Google 帳號。');
    $('backup').textContent = '開啟我的試算表';
    $('backup').onclick = () => {
      if (store && window.confirm('原始試算表包含歷史紀錄和已移除書籍的筆記。分享試算表時，有檢視權的人也能看到這些內容。\n\n要開啟原始試算表嗎？')) {
        window.open(store.url,'_blank','noopener,noreferrer');
      }
    };
    $('importBackup').hidden = $('findCover').hidden = true;
    $('importBackup').onclick = null;
    const button = $('retryGoogle');
    button.disabled = true;
    hooks.status('正在載入 Google 授權…');
    try {
      await hooks.script();
      hooks.status('');
      button.textContent = '連接 Google Drive';
      button.onclick = authorize;
    } catch (error) {
      hooks.status(error.message);
      button.textContent = '重新載入 Google 授權';
      button.onclick = () => start(ui);
    }
    button.disabled = false;
  }

  return {
    start,onlineCover,driveCoverId,coverImage,
    load:() => run(current => current.load()),
    get familyMode() { return store?.familyMode; },
    setFamilyMode:enabled => run(current => current.setFamilyMode(enabled)),
    save:(book,original,photo) => run(current => current.save(book,original,photo)),
    remove:book => run(current => current.remove(book))
  };
}
