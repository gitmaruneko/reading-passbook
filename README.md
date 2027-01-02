# 閱讀存摺

支援 ISBN 掃碼槍、手動輸入與手機相機的閱讀紀錄網頁 APP。

## Google 試算表公開版（使用 Google 帳號自行加入）

[正式網站](https://reading-passbook.yubanstudio.com/) · [開啟 App](https://reading-passbook.yubanstudio.com/app/) · [備用網址](https://reading-passbook-public.yubanstudio.workers.dev/)

公開版使用 `wrangler.beta.jsonc`、`dist-beta/` 和 `beta:deploy`，資料由使用者的 Google 試算表儲存。私人版使用 `wrangler.jsonc`、`dist/` 和 `cloud:deploy`，資料存放在 Cloudflare D1。

### Google Cloud 與網址

1. 建立獨立的 Google Cloud 專案，啟用 **Google Drive API** 和 **Google Sheets API**。保留這個專案，換專案可能看不到原先 App 建立的檔案及私有標記。
2. 在 Google Auth Platform 的 Branding 填寫 App 名稱「閱讀存摺」、支援信箱與開發者聯絡方式。Audience 選 External。公開加入時依下方「開放自行加入」設定 In production，無須逐一加入 Test users。若目前仍為 Testing，只能由測試名單中的帳號授權。
3. 在 Data Access 只加入 [drive.file](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)（`https://www.googleapis.com/auth/drive.file`）。App 使用 [Google Identity Services 短效權杖](https://developers.google.com/identity/oauth2/web/guides/use-token-model)。使用者點按連接後選帳號授權，沒有另建網站登入工作階段，也不要求 openid、email、整個 Drive 或所有試算表。Google 登入的 ID token 不能用來讀寫檔案。
4. 網域遷移請編輯既有公開版 **Web application** OAuth 用戶端，依下表新增正式來源並保留備用來源。本機開發可另外保留 `http://localhost` 與 `http://localhost:8788`。來源值不含路徑、查詢字串或結尾斜線。此流程透過彈出視窗將短效權杖交給 JavaScript callback。

### 本機與部署（PowerShell）

只需要開發者設定公開的 Web Client ID。它在建置時寫入 `dist-beta/app/index.html`，變更後要重建。不要填 Client Secret、API Key 或存取權杖。朋友不需提供試算表 ID 或在 App 輸入 Google 密碼。

```powershell
npm.cmd ci
$env:BETA_GOOGLE_CLIENT_ID = '換成獨立的 Web Client ID'
npm.cmd test
npm.cmd run beta:dev
# 在 http://localhost:8788 測試，Ctrl+C 結束
npm.cmd run beta:build
npx.cmd wrangler deploy --dry-run --config wrangler.beta.jsonc
```

確認打包目錄為 `dist-beta`，Worker 綁定為 `ASSETS` 和 `BOOK_LOOKUP_LIMIT`。公開版 Custom Domain 定義在 `wrangler.beta.jsonc`，並開啟 `workers_dev` 以保留備用網址。請使用正式公開版現有的 Web Client ID 建置，再執行以下部署命令。

```powershell
npx.cmd wrangler login
npx.cmd wrangler whoami
npm.cmd run beta:deploy
```

對外分享正式網站的 HTTPS 網址。手機相機請用 HTTPS，首次在新網域掃描時，瀏覽器可能重新要求相機權限。Testing 限制誰能授權，靜態頁面與書目查詢端點仍可被知道網址的人使用。請留意查詢額度。

### 資料、隱私與併發限制

- 瀏覽器直接呼叫 Google Drive 和 Sheets。權杖僅保留在記憶體，重新整理、登出或到期後須重新連接。登出只清除本頁連線與預覽，不登出 Google，也不撤銷既有同意。要撤銷請到 Google 帳戶的第三方連線管理。只將查詢的 ISBN 或書名送到 beta Worker 與書目來源，顯示線上封面會向圖片來源發出請求。無舊資料匯入、背景同步或 D1 儲存。
- 封面可貼上 HTTPS 圖片網址，也可在新增或編輯書籍時拍照、選檔及裁切。按儲存後，瀏覽器把 JPEG 直接上傳到你自己的 Google Drive「閱讀存摺封面」資料夾，試算表只保存檔案識別碼。App 不變更分享權限。更換或移除封面時，舊圖片仍留在 Drive，供書單舊版本使用。如要刪除圖片檔，請在 Drive 中確認該檔案後移至垃圾桶。
- 首次連接請確認建立私人「閱讀存摺」。App 以擁有者與 Drive [appProperties](https://developers.google.com/workspace/drive/api/guides/properties) 的 `readingPassbookBeta=v1` 尋找，改檔名不影響。查無檔案也可能是權限或帳號改變，請先檢查 Drive 再決定是否新建。垃圾桶中尚有唯一檔案時請先還原。多份時請自行核對與備份，只保留一份有效檔案。建立檔案與寫入標題分兩步，若中斷留下空檔，重新連接後 App 會檢查是否只有一張空白工作表，經確認才在原檔補上標題列。若先前已存過書，請取消並先檢查版本紀錄。
- 公開版在頁首「資料管理」左側提供「親子模式」開關，確認後才會切換。新書冊預設個人模式；既有書冊若沒有設定則維持親子模式。設定保存於原試算表的私人 Drive appProperties（`readingPassbookMode=personal|family`），不新增授權範圍、分頁或欄位；重新連接或重新載入時同步。個人模式隱藏僅孩子的書，保留親子共讀及未指定閱讀者的舊書；切換不改動書籍資料，編輯共讀仍保存孩子的分類。CSV 與原始試算表包含全部紀錄。私人 D1 版保持原本的閱讀者介面。
- 請透過 App 編輯。「資料管理 → 開啟我的試算表」可查看與匯出版本紀錄，需要目前書單可從 App 匯出 CSV。請保留第一張工作表和首列欄名，排序時整列一起移動且排除首列。不要單獨排序欄位、插入空白列、手改欄位或公式。每冊以 UUID 辨識，編輯以 [RAW 追加](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/append) 新版本，App 只顯示最高 revision。**刪除會追加 delete 標記，歷史書名和筆記仍在個人試算表。** 請勿公開分享。要清除整份紀錄，請本人在 Drive 刪除檔案並處理垃圾桶與已匯出的副本。
- 儲存前重新讀取，比對開啟編輯時的版本及內容，寫後再讀回。重試同一表單沿用 ID，重新新增另一冊則取得新 ID。相同版本的相同內容只算一次。同頁防連點，支援 Web Locks 的瀏覽器亦會序列化同來源分頁操作。Sheets 沒有跨裝置的條件式讀寫交易，Drive 也沒有標記唯一性保證。請避免同時首次建立或同時編輯。同版內容分歧時會保留兩列並擋下讀寫，請先備份，核對同 ID、同 revision 的內容，整併並保留正確的一列後重新載入。斷線時請先重新載入確認。每次讀取全表，適合小規模試用。

### 真實帳號驗收清單

1. 用自己的帳號 A 取消授權、關閉彈窗，確認有提示。再次連接並確認建立，檢查 Drive 中只有一份且共用權限為「限制」。連續掃兩本，第一本連點儲存並繼續，確認每冊只有一筆。輸入以等號開頭的書名及 HTML 樣式筆記，確認儲存為文字。
2. 登出、重新整理及換裝置授權 A，比對試算表網址、書單、封面、分類、書名與 ISBN 搜尋。測試尚未讀完、跨年讀完日期及年度統計。登出後檢查預覽與清單消失，改連自己的第二個帳號 B（公開後可用不在測試名單的帳號），確認另建私人檔案且互看不到資料。
3. 確認新書冊預設個人模式，既有書冊保留親子模式。啟用孩子紀錄後新增孩子專屬與共讀書，關閉設定後核對首頁、年度統計與書冊分類；編輯共讀後重新開啟親子模式確認孩子分類仍在。重新連接同一帳號及另一裝置確認設定保持；切換前後核對原始書籍列數不變。
4. 排序試算表資料列後編輯、刪除指定冊，檢查另一冊不變。兩台裝置開啟同冊，先在其中一台儲存，另一台再儲存應提示衝突。重新載入確認前者仍在。
5. 僅用測試資料，在 Google 帳戶撤銷授權後重新載入，將檔案移到垃圾桶再連接，分別驗證提示且無自動重建。還原後再試。若有額度已滿的測試帳號，另驗證空間不足。檢查瀏覽器儲存區、網址、主控台與 Worker 書目請求均無 Google 權杖，勿分享含授權標頭的截圖或網路紀錄。

### 開放自行加入

公開版建置後可在本機查看 [首頁](http://localhost:8788/)、[示範書冊](http://localhost:8788/demo/)、[關於與常見問題](http://localhost:8788/about/)、[隱私權政策](http://localhost:8788/privacy/)、[服務條款](http://localhost:8788/terms/) 及 [App](http://localhost:8788/app/)。Google 授權從 `/app/` 開始。部署前核對支援信箱、政策內容、更新日期與 Cloudflare 實際日誌保存設定。

在原公開版 Google Cloud 專案中使用以下設定。如果 Google 要求驗證網域所有權，請在 Google Search Console 新增 `yubanstudio.com` 的「網域」資源，再將 Google 提供的 TXT 記錄加到 Cloudflare DNS。

| Google Auth Platform 欄位 | 公開版設定 |
| --- | --- |
| Branding → 應用程式首頁 | `https://reading-passbook.yubanstudio.com/` |
| Branding → 應用程式隱私權政策連結 | `https://reading-passbook.yubanstudio.com/privacy/` |
| Branding → 應用程式服務條款連結 | `https://reading-passbook.yubanstudio.com/terms/` |
| Branding → 授權網域 | 新增 `yubanstudio.com`。保留既有授權網域。 |
| Clients → 已授權的 JavaScript 來源 | 新增 `https://reading-passbook.yubanstudio.com`。保留 `https://reading-passbook-public.yubanstudio.workers.dev`。 |
| Clients → 已授權的重新導向 URI | 公開版使用彈出視窗，無須新增。 |

在新舊網址使用同一個 Google 帳號連接，從「資料管理 → 開啟我的試算表」核對是否指向同一份檔案。若意外出現建立試算表的提示，先取消並檢查使用的 Google 帳號及 OAuth 專案。兩個網址的瀏覽器寫入鎖各自獨立，請避免同時編輯同一本書或同時初次連接。

請從無痕視窗檢查公開連結與導覽，在 [Branding](https://console.cloud.google.com/auth/branding) 填妥以上資料，依 [Google 品牌規定](https://support.google.com/cloud/answer/15549049) 完成網域及品牌驗證。若 Google 提供驗證步驟，請依控制台指示處理。

重新核對 [OAuth 發布狀態與測試限制](https://support.google.com/cloud/answer/15549945?hl=en)、品牌與網域驗證、所用範圍的最新審查要求及 Google API 使用者資料政策。準備公開首頁、隱私權政策、支援與刪除說明，揭露書目與圖片來源、查詢日誌及保存期限、版本保留、撤銷與刪除方式。完成必要審查並檢查查詢限流及配額。在公開版專案的 Google Auth Platform → Audience 確認 External，選 Publish app 並確認狀態為 In production。這項設定影響該專案全部用戶端，請先核對專案。發布 OAuth 和部署 Worker 是兩個獨立步驟。沿用同一個 Google Cloud 專案、用戶端及 Drive 標記，保留原書單。使用者自行授權，不需另外註冊網站帳號。

---

以下為原有私人版說明。

## 專案簡介

個人使用的閱讀紀錄工具：掃描書背 ISBN 後自動查詢書目與封面，記錄閱讀狀態、筆記與價格，並在手機與電腦之間同步。

<table>
<tr><th>電腦版</th><th>手機版</th></tr>
<tr>
<td><img src="docs/screenshots/desktop.png" alt="閱讀存摺電腦版畫面：閱讀統計與近期閱讀書目" width="560"></td>
<td><img src="docs/screenshots/mobile.png" alt="閱讀存摺手機版畫面：閱讀統計與近期閱讀書目" width="220"></td>
</tr>
</table>

<sub>畫面中的書籍與封面皆為虛構範例資料。</sub>

### 主要功能

- **多種輸入方式**：鍵盤式掃碼槍、手動輸入（ISBN-10／13），以及手機相機即時辨識 EAN-13 條碼（連續兩次相同讀值才採用，降低誤讀）。
- **多來源書目查詢**：雲端依 ISBN 並行查詢三民網路書店、國家圖書館、Google Books 與 Open Library，逐筆核對 ISBN，區分「查無資料」與「額度用完／連線失敗」。
- **封面處理**：自動補查並快取封面，也可拍照或選圖，在瀏覽器端縮圖後儲存。國圖未標明確切格式的內嵌封面，儲存時會依圖片內容辨識為 JPEG、PNG 或 WebP，大小上限為 1 MiB。
- **資料安全與同步**：多裝置共用同一份紀錄，以版本號避免併發編輯互相覆蓋；刪除標記防止舊資料復活；支援 JSON 完整備份、合併式匯入與 CSV 匯出。
- **存取控制**：支援存取碼或 Google 登入（驗證 RS256 簽章、nonce 與允許的帳號），工作階段使用 HttpOnly Cookie，金鑰只存在伺服器端。

### 新增與連續掃描

點「新增書籍」後，首頁統計會暫時收起，相機顯示在上方。將書背 ISBN 對準框線，避開圖書館貼紙。也可以點 ISBN 欄位，改用鍵盤或掃碼槍輸入。

確認書目後，點「儲存並繼續」可掃描下一本。手動輸入時會回到 ISBN 欄位。點「儲存並完成」可回到首頁查看更新後的統計。右上角的「×」會關閉表單並停止相機，不儲存本次輸入。

### 書名搜尋與手動新增

- 在「新增書籍」切換至「書名搜尋」，輸入完整或部分書名。選擇版本時核對出版日期、ISBN 和定價。登入後可使用 `GET /api/books?title=書名`，先查 Google Books，查無結果或服務失敗時改查國家圖書館前五筆詳情。候選版本最多顯示 20 筆，缺資料時可自行補填。
- 「手動新增」只需書名。無 ISBN 時也能用封面照片欄位選圖或拍照。每筆紀錄由伺服器產生獨立 ID。電子書有獨立 ISBN 時，請查詢該號碼或選取對應版本。
- 「儲存並繼續」會回到原本的搜尋、輸入或掃描方式。每次成功新增後，這個瀏覽器會依資料庫記住閱讀者、形式、來源、點讀筆及平台。書目有明確的裝訂或電子格式時優先採用，仍可修改。分類、筆記和定價不會隨偏好沿用。

### 閱讀分類

查詢 ISBN 後，勾選「我」或「孩子」即可確認、修改各自的分類。共讀時可各勾選一項。勾選另一項即可更換分類，再點已勾選的項目即可取消。舊紀錄可從書籍詳情進入編輯，未選分類時顯示「未分類」。

- 成人可選科技、人文、生活、自然、教育、社會、其他。兒童可選故事、知識、學習、其他。
- `app.js` 的 `classifications` 集中定義關鍵字，同一欄位依規則排列順序比對。`recommendCategory` 依序檢查書名、副標題、主題或分類、簡介，不增加查詢請求。資料不足時保留空白。
- 重掃同一 ISBN 並新增紀錄時，成人與兒童分別沿用最近確認的分類。ISBN-10 與對應的 ISBN-13 視為同一本書。重新載入後可取得其他裝置的更新。
- 在「我的書冊」點選「我的資產」或「孩子的資產」，可查看各分類冊數與折合新臺幣的定價，點選分類即可篩選。共讀紀錄在兩人的統計中各列一次，在總冊數中只列一次。沒有定價的紀錄仍計入冊數。

### 技術架構

| 層級 | 技術 |
| --- | --- |
| 前端 | 原生 HTML／CSS／JavaScript、ZXing（條碼辨識） |
| 雲端後端 | Cloudflare Workers、D1（SQLite）、Web Crypto |
| 本機後端 | Python 3.11+ 標準函式庫、SQLite |
| 部署 | Wrangler、ngrok／Cloudflare Tunnel（本機模式）、Docker |
| 測試 | `node --test`、Python `unittest` |

### 安全說明

正式環境的存取碼、工作階段金鑰與 API 金鑰皆以 Worker secret 或未追蹤的 `.dev.vars`／`data/` 保存，不納入版本控制。自行部署時請設定自己的 secret 與 D1 資料庫，不要沿用他人的設定。

### 授權

本專案以 [MIT License](LICENSE) 授權。隨附的 ZXing 依其原始授權（ZXing Browser 為 MIT、ZXing Library 為 Apache 2.0），見 `ZXING-BROWSER-LICENSE.txt` 與 `ZXING-LIBRARY-LICENSE.txt`。

## 雲端正式網站（Cloudflare）

網址格式：`https://reading-passbook.<你的帳號>.workers.dev`（部署後由 Wrangler 顯示實際網址）。網站使用 Cloudflare Workers，資料使用獨立的 D1 資料庫；不需要執行 `python server.py`，電腦關機也能使用。開啟網址後輸入 `data/access-code.txt` 中的既有存取碼，請勿公開這個檔案。

請用手機 Safari 或 Chrome 直接開啟上述 HTTPS 網址，允許相機權限。若之前拒絕過，需到瀏覽器的網站權限設定重新允許相機；換成 HTTPS 不會自動解除先前拒絕的權限。

網站更新只替換程式，保留原有 D1 資料庫綁定即可保留紀錄、筆記、圖書館標記與快取封面。免費服務仍有用量限制，見 [Workers 免費額度](https://developers.cloudflare.com/workers/platform/limits/) 與 [D1 免費額度](https://developers.cloudflare.com/d1/platform/limits/)。

### 更新部署

```powershell
npm install
npm run cloud:login
npm run cloud:migrate:remote -- --force
npm run cloud:deploy
```

目前已完成登入、部署及資料庫初始化。日後只改網頁時執行最後一行即可。請保留 `wrangler.jsonc` 的 D1 database_id；不要為一般網站更新重建或刪除資料庫。新增結構變更時，先加入新的 SQL migration 再套用，不要修改已套用的歷史 migration。

雲端存取碼保存在 Worker secret `ACCESS_CODE`，不會放進公開的網頁檔案。如需更換，使用 `npx wrangler secret put ACCESS_CODE` 在終端機輸入至少 24 字元的新碼；換碼後所有裝置需要重新連接。

Google 登入需要 `GOOGLE_CLIENT_ID` 與 `GOOGLE_ALLOWED_EMAIL` 兩個設定，請用 `npx wrangler secret put` 設為 Worker secret。`wrangler deploy` 會以 `wrangler.jsonc` 取代 Dashboard 上設定的一般文字變數，若只設成一般變數，部署後網站會退回存取碼模式。

本機開發可在未追蹤的 `.dev.vars` 設定測試用 `ACCESS_CODE`，執行 `npm run cloud:migrate:local` 與 `npm run cloud:dev`；本機與正式 D1 分開。

### Google 登入

Google 身分驗證採用 [Google Identity Services](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)，只用登入所需的基本帳號身分，不要求 Gmail 信件、Google Drive 或其他資料存取權。Google 模式不改動原本的閱讀紀錄、D1 資料庫或書籍 ID。

首次啟用步驟：

1. 開啟 [Google Cloud](https://console.cloud.google.com/)，選擇或建立一個「閱讀存摺」專案，再進入 **Google Auth Platform**。
2. 在 **Branding（品牌）**設定應用程式名稱、支援電子郵件與聯絡電子郵件。在 **Audience（目標對象）**選 External；私人使用可先維持 Testing，並將允許登入的帳號加為 Test user。
3. 進入 [Clients（用戶端）](https://console.cloud.google.com/auth/clients) → Create client → **Web application（網頁應用程式）**。
4. 在 **Authorized JavaScript origins（已授權的 JavaScript 來源）**新增 `https://reading-passbook.<你的帳號>.workers.dev`。此處是完整來源，不加路徑。此實作使用 JavaScript 登入回呼，不需要設定 redirect URI，也不需要 Client Secret。
5. 在專案目錄執行 `npx wrangler secret put GOOGLE_CLIENT_ID`，依提示貼上以 `.apps.googleusercontent.com` 結尾的 Client ID。接著執行 `npx wrangler secret put GOOGLE_ALLOWED_EMAIL`，輸入允許登入的電子郵件。請勿把這兩項設定寫入 `wrangler.jsonc`。
6. 執行 `npm test`、`python -m unittest -q` 後，再執行 `npm run cloud:deploy`。用無痕視窗測試 Google 登入、紀錄載入與登出，並確認其他帳號會被拒絕。

當 Client ID 與允許帳號兩項設定都有值時，雲端才會切換至 Google 登入；尚未完成設定時維持原本存取碼登入，避免失去既有資料的存取途徑。切換後，舊存取碼與舊 Cookie 都不能再用來登入雲端。Google 模式會在 D1 私有 metadata 自動產生獨立的隨機簽章金鑰，不使用舊存取碼簽發登入狀態。既有 `ACCESS_CODE` 可保留供需要時切回本機／舊版登入，不必在 Google 模式輸入。資料搬移工具的存取碼登入僅適用切換前；啟用 Google 後請登入網頁使用 JSON 匯入。

伺服器驗證 Google 的 RS256 簽章、公鑰輪替、發行者、Client ID、有效期、登入頁面的 nonce，以及已驗證的允許電子郵件；不相信前端自行提供的電子郵件。登入 Cookie 使用 HttpOnly、Secure（HTTPS）與 SameSite=Strict，最長保留 30 天。頁面提供「登出 Google 帳號」；此按鈕只登出閱讀存摺，不會登出手機上其他 Google 服務。本機 `python server.py` 仍使用本機存取碼。

### 資料搬移與備份

本次部署檢查到電腦 SQLite 有 **0 筆閱讀紀錄、1 張封面快取**，該快取已搬到 D1。手機舊網址的瀏覽器紀錄不會因換網址而自動出現在雲端。

- 電腦資料搬移：`python scripts/migrate_to_cloud.py https://reading-passbook.<你的帳號>.workers.dev`。工具以唯讀方式讀取原本 SQLite，搬移紀錄、自選封面、快取封面與刪除標記，保留來源檔案。重複執行不會重複新增，也不會覆寫已存在的雲端紀錄。
- 手機資料搬移：在仍可開啟的舊網址更新版頁面，使用「下載這部手機的舊紀錄」（舊版 localStorage）或「下載資料備份」，再到新網址連接後按「匯入 JSON 備份」。瀏覽器隔離不同網址的資料；若舊臨時網址已無法開啟，新網址無法直接讀取它的 localStorage，請先保留手機網站資料與既有備份。
- 雲端完整備份：按「下載資料備份」取得 JSON，包含紀錄、封面及刪除標記；「匯入 JSON 備份」採合併方式，不覆寫已存在紀錄，也不復活已刪除紀錄。CSV 為額外的表格匯出，並非正式儲存來源。
- 本機 SQLite 也可先轉成 JSON：`python scripts/migrate_to_cloud.py --export data/library-backup.json`。輸出檔若已存在會拒絕覆寫。
- D1 另提供 [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)；仍建議定期下載完整 JSON，另存到自己的備份位置。

雲端台灣書目同時查詢三民網路書店、國圖、Google Books 與 Open Library，每個來源的整段流程（含轉址、搜尋、詳細頁與內容讀取）最多等待 6 秒。有來源先取得書目時，最多再等 350 毫秒讓較優先的來源補上，以三民、國圖、Google Books、Open Library 的順序選擇當時可用的結果，隨後取消其他連線。逐筆核對 ISBN；三民只讀取明確標示的定價，不把折扣價當定價。其他 ISBN 同時查詢 Google Books、Open Library 與三民網路書店（含外文書），優先採用前兩者。

成功的公開書目會快取 6 小時（Worker 記憶體最多 128 筆，另使用 Cloudflare 邊緣快取），相同 ISBN 的並行查詢共用一次工作；ISBN-10 與對應 ISBN-13 共用快取。查無資料或連線失敗不會快取，以便下次重試。快取不包含私人閱讀紀錄、筆記或使用者修改的資料。畫面區分逾時、HTTP 錯誤、額度與資料格式異常；瀏覽器整體等候最多 15 秒，仍可手動填寫。連續掃描時取消前一次查詢，避免較早結果蓋掉新書目。本機 Python 版仍以國圖為優先來源，沿用原本的依序查詢流程。

## 電腦啟動

安裝 Python 3.11 以上版本後，在此資料夾開啟 PowerShell，執行

```powershell
python server.py
```

開啟 http://localhost:8000 。掃碼槍使用鍵盤模式時，將游標放進 ISBN 欄位即可掃描。若掃碼槍設定結尾輸入 Enter，會自動查詢。

第一次連接資料庫時，請將終端機顯示的 `Library access code` 輸入網頁的「存取碼」。這組碼保存在 `data/access-code.txt`，重啟不會改變。同一瀏覽器會以 HttpOnly Cookie 保持連接；換裝置或換網址後，重新輸入同一組碼即可存取同一份紀錄。

## 手機相機

### 固定網址：ngrok（不需自有網域）

ngrok 免費帳號會配發一個固定的 HTTPS 開發網址，同一帳號重啟後仍使用相同網址，不能自訂名稱，並有免費用量限制。請參閱 [ngrok 官方說明](https://ngrok.com/docs/pricing-limits/free-plan-limits)。

初次設定：

1. [註冊 ngrok 帳號](https://dashboard.ngrok.com/signup)。
2. 依 [Windows 官方安裝說明](https://ngrok.com/download/windows) 從 Microsoft Store 安裝 ngrok：`winget install ngrok -s msstore`，安裝後重新開啟 PowerShell。
3. 在 [Your Authtoken](https://dashboard.ngrok.com/get-started/your-authtoken) 頁面取得權杖，在自己的電腦輸入以下命令（將引號內的文字換成你的權杖；不需要把權杖貼到聊天）：

   ```powershell
   ngrok config add-authtoken "你的權杖"
   ```

   帳號設定由 ngrok 儲存在使用者的設定檔，不放進專案程式碼。

之後每次啟動，只要先停止原本的伺服器（Ctrl+C），再執行：

```powershell
python server.py --ngrok
```

將日誌中 `url=https://...` 的完整網址用手機 Safari 或 Chrome 開啟，即可允許相機並掃描。免費方案可能先顯示 ngrok 提示頁，請點選 Visit Site 繼續。電腦、伺服器與通道需要持續運行。網址是公開的；固定網址不代表網站會在電腦關機時繼續運作。

新版紀錄存在電腦資料庫，網址改變後仍能存取同一份資料。舊版曾使用瀏覽器 localStorage：第一次升級時，請先使用原本的手機、瀏覽器與網址開啟新版頁面，輸入存取碼後會自動搬移舊紀錄；搬移成功前後都保留原始瀏覽器資料。尚未搬移的舊紀錄只能從原本的瀏覽器與網址讀取，請先完成搬移再更換網址。

可用 `python server.py --ngrok --port 8080` 指定連接埠。若顯示驗證錯誤，請依 ngrok 錯誤訊息檢查帳號驗證與 authtoken。`--ngrok` 與 `--mobile` 請擇一使用。

若網址仍變動，請先確認使用 `--ngrok`，並到 [ngrok Domains](https://dashboard.ngrok.com/domains) 複製同一帳號配發的開發網域，再明確指定（不要自行編造網域名稱）：

```powershell
python server.py --ngrok --ngrok-domain "你的帳號配發的網域.ngrok-free.app"
```

程式會將網域記在 `data/ngrok-domain.txt`（或 `READING_DATA_DIR` 指定的目錄），之後只需 `python server.py --ngrok` 就會再次指定同一網址。也可用 `NGROK_DOMAIN` 環境變數設定。實際存取權以 ngrok 帳號為準；若啟動失敗會顯示錯誤，不會自動換另一個網址。`--mobile` 是 Cloudflare 臨時網址模式，不能固定原本的隨機網址。

### 臨時網址：Cloudflare Quick Tunnel

手機上的 `localhost` 指的是手機本身，並不是電腦。伺服器已監聽 `0.0.0.0`，啟動時會顯示電腦的區域網路網址。同一 Wi-Fi 下可用該網址開啟網頁；若連不上，請檢查 Windows 防火牆是否允許 Python 在私人網路連線，以及 Wi-Fi 是否開啟用戶端隔離。

但手機相機需要 HTTPS，單純改成 `http://電腦IP:8000` 仍無法啟用相機。可使用 Cloudflare Quick Tunnel 產生手機可開啟的 HTTPS 網址：

1. 若尚未安裝 cloudflared，在 PowerShell 執行（安裝後重新開啟終端機）：

   ```powershell
   winget install --id Cloudflare.cloudflared --exact
   ```

2. 停止原本的伺服器（Ctrl+C），改用：

   ```powershell
   python server.py --mobile
   ```

3. 等待終端機顯示 `https://隨機名稱.trycloudflare.com`，將完整網址傳到手機，以 Safari 或 Chrome 開啟。
4. 點「新增書籍」會自動開啟相機掃描，請允許相機權限。電腦需持續開機且終端機保持執行；按 Ctrl+C 會關閉伺服器與通道。

此模式需要電腦與手機連上網際網路，不必使用同一 Wi-Fi，也不必設定路由器轉發。它會建立公開的臨時網址；閱讀紀錄、資料備份與寫入操作另外需要存取碼。每次重啟通常會換網址，適合臨時測試。新版資料保存在電腦，換網址後重新輸入存取碼即可繼續使用；日常長期使用建議採用固定網址。

可使用 `python server.py --mobile --port 8080` 或 PORT 環境變數指定連接埠。若通道建立失敗，請查看終端機的 cloudflared 訊息；若使用者目錄內有 `.cloudflared/config.yaml` 或 `config.yml`，Quick Tunnel 可能無法使用，請依 [Cloudflare 官方說明](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) 檢查設定。瀏覽器相機的安全連線要求見 [MDN](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia)。

相機使用隨專案提供的 ZXing 0.1.5（`vendor.js`）辨識 ISBN 條碼，手機不必另外連線到 jsDelivr。授權資訊見 `ZXING-BROWSER-LICENSE.txt` 與 `ZXING-LIBRARY-LICENSE.txt`。先要求相機權限，再載入掃描工具；權限被拒絕、相機占用、掃描工具載入失敗會顯示不同訊息。請用 Safari 或 Chrome 直接開啟 HTTPS 網址，避免使用 App 內建瀏覽器。

相機僅辨識 EAN-13 格式、以 978 或 979 開頭且檢查碼正確的 ISBN。請對準書背原本的 ISBN 條碼並避開圖書館借閱貼紙。在 2 秒內取得兩次相同的有效號碼（至少間隔 80 毫秒）就會自動停止相機並查詢，不必再按確認。短暫失焦或沒讀到條碼不會清空最近的成功結果；不同的有效號碼則重新累計。辨識嘗試間隔縮短為 80 毫秒，成功讀取後間隔為 120 毫秒。

開始辨識後，15 秒仍無法完成會自動停止相機。如果剛讀到一次有效號碼，會提供核對、修正與重掃選項；沒有清晰結果則提示重新掃描或手動輸入。查詢結果仍請核對書名與實體書是否相符。手動輸入與鍵盤式掃碼槍仍可直接提交查詢，並支援 ISBN-10。

## 書籍資料

台灣 ISBN（978957、978986、978626，含對應 ISBN-10）優先查詢國家圖書館公開書目，未取得資料時依序嘗試 Google Books 與 Open Library。國圖資料會依 ISBN 比對冊次，包含書名、作者、出版機構、出版年月與定價，並在畫面標示來源及查詢連結；國圖網站改版或連線失敗時會改查其他來源。其他 ISBN 使用 Google Books 與 Open Library。

查詢會區分「來源未收錄」與「來源額度已用完／連線失敗」，Google Books 回傳 429 時會明確顯示額度問題。若有自己的 Google Books API 金鑰，可用 `GOOGLE_BOOKS_API_KEY` 環境變數設定；金鑰只由伺服器使用，請勿放進前端程式或提交到版本控制。仍無資料時可手動填寫。價格採來源提供的定價與幣別，缺少時可填入封底定價。不同版本請核對 ISBN。

國圖書目使用 Python 內建 HTTP 工具連線，保留憑證信任鏈與主機名稱驗證；為相容該站舊式憑證鏈，僅此來源放寬 Python 3.13 起新增的嚴格 X.509 結構檢查。國圖書目為預告資訊，請以實際出版品為準。

### 書籍封面

國圖有書目但沒有封面時，會透過 ISBN 補查三民網路書店與 Open Library 的封面。舊紀錄即使原本沒有封面，列表與詳細畫面也會自動補查。實際取得的補查圖片會快取進資料庫，後續直接從電腦提供，不必由手機直接連線外站。並非每本書都有公開封面。

查不到封面或想更換時，請在新增／編輯畫面點「拍攝封面」或「選擇檔案」。拖曳四角調整裁切範圍，拖曳框內移動，也能選取整張。點「確認封面」才會替換預覽，取消會保留原封面。有 ISBN 時也可按「重新找封面」。照片會在裝置上縮成最長邊不超過 800 像素的 JPEG，按「儲存」後與紀錄一起存進資料庫，不會上傳到外部圖片服務。

修改程式後請重啟伺服器並重新整理手機頁面。開發檢查：`python -m unittest -v` 與 `node --test test_app.cjs`。相機權限與掃描流程的自動測試採模擬裝置，仍需以實際手機驗證相機硬體。

## 紀錄

首頁「近期閱讀」顯示書籍封面、書名、閱讀者、來源與價格。在「我的書冊」點選資產按鈕後，可再依成人或兒童分類篩選書目。再點一次取消選取，或點「清除篩選」回到全部書目。若同時選取兩個資產按鈕，清單會列出任一人讀過的書，共讀紀錄只顯示一次。

補登已讀完的書時，勾選「日期不詳」可只填四位數西元年份，年度書單會標示「月日不詳」。年份留空仍是已讀完，但不列入年度統計。「儲存並繼續」會沿用日期不詳的勾選，年份留空。結束新增後，下次預設台灣當天。備份及 CSV 的 `finishedDate` 使用完整日期（YYYY-MM-DD）或年份（YYYY），沒有日期時留空或省略。

舊紀錄缺少分類或閱讀者時，詳情會顯示「未分類」或「未指定」。編輯後，兩位閱讀者的分類會分別存入 SQLite 或 D1，並隨備份及 CSV 匯出保留。既有資料庫不需重建。

每次新增都預設自購，連續掃描不沿用上一本的「圖書館」勾選。新增和編輯都使用「圖書館」「電子書」「點讀筆」勾選框。未勾選「圖書館」表示自購。舊紀錄若未變更來源，會保留原本的未指定、贈書或其他來源。未勾選「電子書」即為實體書。圖書館可搭配電子書。平台只適用電子書，點讀筆只適用實體書。首頁顯示全部閱讀紀錄，書冊可查看分類與定價統計，進階篩選欄位暫時隱藏。

- 圖書館借閱的書籍同時計入對應的書籍形式與圖書館小計，包含冊數和已填寫的定價。電子書同一版本若同時有借閱與非借閱紀錄，優先使用已填寫的非借閱定價。未填定價的書籍只計本數。
- 全家總資產、實體書、電子書、圖書館及點讀書統計各自在範圍內按 ISBN 與形式去重，通常採用新增時間最近且有定價的紀錄。無 ISBN 依紀錄 ID 計算。同名書不會自動合併。圖書館與形式統計可能重疊。首頁已讀書目、個人資產、分類和閱讀清單仍按閱讀紀錄計算。
- 定價沿用固定匯率，合計後無條件進位到整元新臺幣。
- SQLite 和 D1 的 `records.payload` 新增 `format`、`origin`、`platform`、`pen`，並保留 `library` 與書目供應者 `source`。讀取舊紀錄時預設為實體書、未勾點讀、平台留空。舊版的 `paid` 欄位只保留在資料庫與完整備份中，不再顯示、統計或匯出至 CSV。原有 `library=true` 對應圖書館，其餘未指定。無須執行額外 SQL。CSV 匯出包含 ID 與上述新增欄位，完整還原請使用資料備份。

點選書籍可查看作者、出版社、ISBN、出版日期、分類與筆記，並可編輯或刪除該筆紀錄。支援匯出 CSV，但正常儲存不依賴 CSV。

### 儲存、備份與升級

- 正式資料庫：`data/reading-passbook.sqlite3`。所有連接到這台伺服器並使用相同存取碼的裝置，共用同一份紀錄。
- 自動備份：`data/backups/YYYY-MM-DD.sqlite3`（台灣日期）。每次紀錄或封面快取異動後，更新當日完整備份；過去日期的備份保留。
- 手動備份：點「下載資料備份」可取得完整 SQLite 檔，包含紀錄、圖書館標記、筆記、自選封面及已快取的補查封面。CSV 只是額外的表格匯出方式。
- 網頁更新：更新程式時保留整個 `data` 資料夾。重啟伺服器、換網址或清除手機網站資料，都不會刪除電腦資料庫；清除手機 Cookie 後需要重新輸入存取碼。
- 還原：先停止伺服器，將備份複製為 `data/reading-passbook.sqlite3`，保留 `data/access-code.txt`，再啟動。請先保留原有資料庫副本。
- 如需把資料與程式分開，可設定 `READING_DATA_DIR` 環境變數指定固定資料目錄。移動既有資料時，停止伺服器後搬移整個資料目錄，再使用新設定啟動。

舊紀錄搬移採交易處理，不會覆寫已存在的新資料，重複搬移也不會重複新增。已刪除的紀錄不會因其他手機再次搬移舊資料而復活。兩部裝置同時編輯同一筆時，過期的表單會提示重新載入，不會直接蓋過較新的內容。儲存失敗時保留表單內容。

以上「儲存、備份與升級」小節描述 `python server.py` 的本機模式；電腦關機時本機模式無法連線。正式雲端模式請使用本文開頭的固定網址與 D1 說明，兩者為各自獨立的資料庫。Dockerfile 保留供自行架設 Python 版使用。
