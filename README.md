# RM STUDIO 商店 v1（v2026.12.12-3）

數位商品商店：CPM2 成品號、Disney+ 共享獨立位置、CarX Street（即將上架）。
**上線付款方式：銀行匯款 + Apple 點數（半自動）**——客人下單付款並回報證明，
Chang 在管理員後台確認收款後：**CPM2 現貨自動發號**（系統領取庫存並發出
一次性交付連結）；**Disney+ 客服處理交付**（不需庫存即可下單，確認收款後
訂單進入「客服處理中」，Chang 處理完成後在後台貼上該訂單的交付內容，
系統再發一次性交付連結，非即時交付）。
**文案規則：對客人一律只寫「付款確認後由客服處理交付，請稍候客服通知」／
「客服處理中」，不要寫任何採購／預購字眼，也不要暗示 Disney+ 即時交付。**
藍新／綠界金流程式保留為**未啟用**模組，之後申請到商店再串接，不影響上線。

> 目前狀態：**本機建置完成，未部署**。沒有建立任何 GitHub／Cloudflare 資源，
> 沒有碰 `tg-order-bot`、`bus-api-tw`、`metro-bike-api-tw`。

## 檔案結構

```
rm-studio-store/
├── index.html                  # 單檔前端（無 build step），手機優先、深色賽車風
├── tools/check-frontend.mjs    # 前端靜態檢查（語法/duplicate id/必要內容/溢出防護）
└── worker/
    ├── src/index.js            # Cloudflare Worker 後端
    ├── schema.sql              # D1 schema + 商品種子資料
    ├── test/worker.test.js     # node --test，mock D1/env
    ├── package.json
    ├── wrangler.toml.example   # 複製為 wrangler.toml 後填自己的值
    └── .dev.vars.example       # 本機 secret 範例（只有 placeholder）
```

## 購買流程（半自動）

1. 客人選商品 → 填 Email／聯絡方式 → 選銀行匯款或 Apple 點數 → 送出訂單。
   CPM2 系統先保留一件庫存 30 分鐘（逾期自動釋放）；Disney+ 不需庫存，
   直接建單。
2. **匯款帳號只在下單成功後的訂單頁顯示**（公開頁面與前端程式碼都沒有帳號），
   並以訂單 token 保護（`GET /api/orders/:id/payment-instructions?token=…`）。
   頁面明示：匯款金額須與訂單金額完全一致、備註填訂單編號；
   本店不接受代收代付／第三方匯款，金額不符或來源不明款項不予發貨，
   並透過銀行退回原匯款帳戶；退款僅退回原付款帳戶。
3. 客人回報付款證明（文字＋圖片，缺一不可，後端強制檢查）：
   銀行＝匯款人姓名＋末五碼＋金額＋時間，**並上傳匯款成功明細截圖**
   （UI checklist 明示截圖須清楚顯示匯款人帳號、收款帳號、金額與交易時間；
   餘額等無關資訊可遮住）；Apple＝**逐張手打點數序號＋面額＋上傳該張序號照片**
   （超商機台可選自訂金額 NT$50–6000，也有 NT$300 面額；金額與訂單一致
   最方便，多張小額請逐張填寫上傳，面額合計須達訂單金額，後端強制檢查；
   後台逐張列出序號、面額、合計與照片核對）。
   文字證明以 AES-GCM 加密存入 D1，不寫明文 log；圖片存入**私有 R2**
   （binding `PROOFS`，隨機 key、無公開連結），D1 `proof_uploads` 只存 metadata。
   上傳需訂單 token，僅接受 JPG／PNG／WebP／HEIC（HEIF）且以 magic bytes
   驗證真實格式，單檔上限 8MB；Apple 每張序號照片以 slot_index 區分，
   同 slot 重複上傳取代該張、不同 slot 並存（銀行固定 slot 0）。
   送出後訂單狀態「待確認」，庫存保留延長 24 小時。
4. Chang 開 `#/admin` 後台（輸入 `ADMIN_TOKEN`），核對姓名／末五碼／金額
   與證明圖片（金額與訂單不符會跳警告；後台明示「截圖可偽造，確認前請
   核對銀行實際入帳」）。CPM2 按「確認收款並發號」→ 系統原子領取庫存、
   產生一次性交付 token；Disney+ 按「確認收款，進入客服處理中」→ 訂單
   進入客服處理中，處理完成後在該訂單貼上交付內容按「送出交付內容」
   （`POST /api/admin/orders/:id/fulfill`，內容加密儲存）→ 產生一次性
   交付 token。或按「取消／拒絕」釋放庫存。重複確認／重複送出交付
   皆 idempotent，不會重複發號。
   後台另有 **CPM2 庫存批量匯入**：選商品（NT$300／NT$500）、上傳 CSV/TXT
   或貼上多行（`account,password`、`account----password`、tab 分隔、
   引號 CSV 皆可），先「預覽筆數」看可匯入／重複／格式錯誤，再匯入；
   後端以 account hash（SHA-256）去重（批次內＋既有庫存）、加密後分批寫入，
   單次上限 20,000 筆，適合幾千隻帳號一次匯入。
5. 客人從訂單查詢頁（訂單編號＋Email）領取交付連結，開啟一次即失效。

## 商品與價格

| 商品 | 價格 |
|---|---|
| CPM2 成品號 標準版 | NT$300 |
| CPM2 成品號 推薦版（10,000+ 金幣） | NT$500 |
| Disney+ 共享獨立位置 30／90／180／365 天 | NT$99／249／399／749 |
| CarX Street 手機版 | 即將上架（無價格、不可購買） |

價格以 D1 `products` 表為準（Worker 結帳時重新計價，不信任前端金額）。
`products.fulfillment`：CPM2=`stock`（現貨自動發號）、Disney+=`made_to_order`
（客服處理交付，`/api/products` 回傳 `stockAvailable: null`）。
Disney+ 明示限一台裝置、首登後勿登出／換裝置、不宣稱 PIN 支援；
期限內非人為問題免費補位置，人為登出／換裝置／改 PIN 不在保固內。

## 示範模式 vs 真實模式

- `index.html` 開頭 `CONFIG.API_BASE` 留空，或網址加 `?demo=1`，或 API 連不上
  → **示範模式**：全站顯示示範橫幅，下單、付款證明（含圖片本機預覽，不上傳）、
  客服確認、交付皆模擬，後台可看到模擬訂單的證明圖片預覽，
  匯款帳號顯示為示範 placeholder，不收款、不發真實帳號。Chang 可先用手機預覽。
- 填入 Worker 網址後為真實模式：即時庫存、真實訂單與交付。
- 管理員後台 `#/admin` 在示範模式下顯示模擬訂單，可試按確認／拒絕。

## 後端 API

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/health` | 健康檢查 |
| GET | `/api/products` | 商品＋fulfillment＋即時庫存數（Disney+ 為 null，不含匯款資訊） |
| POST | `/api/orders` | 建立訂單（CPM2 保留庫存；Disney+ 不需庫存），回傳訂單 token 與付款說明 |
| GET | `/api/orders/:id/payment-instructions?token=` | 以訂單 token 揭露付款說明（含匯款帳號） |
| POST | `/api/orders/:id/proof-image` | 上傳證明圖片 multipart（需訂單 token；JPG/PNG/WebP/HEIC、≤8MB、私有 R2） |
| POST | `/api/orders/:id/payment-proof` | 回報付款證明（需訂單 token＋已上傳證明圖片，加密儲存） |
| GET | `/api/orders/:id/status?email=` | 訂單狀態／領取交付連結 |
| GET | `/api/delivery/:token` | 一次性交付內容（開啟後失效） |
| POST | `/api/admin/inventory` | 上架庫存（加密後存入，account hash 去重） |
| POST | `/api/admin/inventory/bulk` | 批量匯入 CPM2 庫存（`{productId, text}`，解析／去重／加密分批寫入） |
| POST | `/api/admin/orders/:id/fulfill` | 客服處理中訂單貼上交付內容→一次性交付連結（加密儲存，idempotent） |
| GET | `/api/admin/orders` | 訂單列表（含解密後證明、金額不符旗標） |
| POST | `/api/admin/orders/:id/confirm` | 確認收款→CPM2 自動發號／Disney+ 進入客服處理中（idempotent） |
| POST | `/api/admin/orders/:id/reject` | 取消／拒絕→釋放庫存 |
| GET | `/api/admin/stock` | 庫存統計 |
| GET | `/api/admin/export?format=json\|csv` | 訂單／付款／交付紀錄匯出（爭議證據，含敏感證明資料，妥善保管） |
| POST | `/api/admin/expire` | 手動釋放逾期保留（另有 cron 每 10 分鐘） |
| GET | `/api/admin/proof-uploads/:id` | 串流私有證明圖片（僅管理員，no-store） |
| DELETE | `/api/admin/proof-uploads/:id` | 手動刪除證明圖片＋metadata |
| POST | `/api/admin/proof-cleanup` | 刪除已過 delete_after 的證明圖片（cron 每 10 分鐘自動跑） |
| POST | `/api/payments/newebpay/notify` | **[未啟用]** 藍新 webhook（TradeSha 驗簽＋AES-256-CBC 解密） |

管理員端點需 `Authorization: Bearer <ADMIN_TOKEN>`。

證明圖片保存政策：僅供核對付款、不公開；`delete_after` 於交付時設為
**交付＋30 天**（訂單拒絕＋30 天、上傳後未送出證明＋7 天、待確認上限
90 天），scheduled handler 每 10 分鐘刪除到期 R2 物件與 metadata；
後台每張圖也有手動「刪除證明圖片」按鈕。

## Secrets 與變數

Secrets（`wrangler secret put`，不要寫進程式碼或聊天）：

- `ADMIN_TOKEN` — 後台管理 token（自訂長隨機字串）
- `INVENTORY_KEY` — base64 32-byte 金鑰（`openssl rand -base64 32`），
  加密庫存帳號與付款證明。**遺失等於庫存與證明無法解密，務必備份。**

Vars（`wrangler.toml` 的 `[vars]`）：

- `BANK_TRANSFER_INFO` — 匯款帳號資訊（只在下單後揭露；上線前填 Chang 的帳號）
- `APPLE_POINTS_INFO` — Apple 點數面額／提交說明
- `ALLOWED_ORIGINS` — 前端網域（CORS）
- `PUBLIC_API_BASE`、`STORE_URL` — Worker 與商店網址
- `RESERVE_MINUTES` — 庫存保留分鐘（預設 30）

未啟用（之後串藍新才需要）：`NEWEBPAY_MERCHANT_ID`、`NEWEBPAY_HASH_KEY`、
`NEWEBPAY_HASH_IV`、`NEWEBPAY_GATEWAY_URL`。

前端設定在 `index.html` 開頭 `CONFIG`：`API_BASE`、聯絡資訊。
FB 已填：Ryder Chang（https://www.facebook.com/share/1A6n2Chf5n/?mibextid=wwXIfr），
全站聯絡按鈕連到此頁；LINE／Email 尚未提供，留空時前端自動隱藏該列
（不顯示 placeholder）；客服時間文案為「客服時間內處理」，未編造確切時段。
匯款帳號**不要**寫進前端。

## 部署步驟（尚未執行，需 Chang 決定後再做）

1. 建 D1：`wrangler d1 create rm-studio-store`，把 database_id 填入 `wrangler.toml`
   （由 `wrangler.toml.example` 複製）。建私有 R2 bucket：
   `wrangler r2 bucket create rm-studio-proofs`（binding `PROOFS` 已在範例中；
   **不要**開啟公開存取或綁自訂網域，圖片只經後台端點串流）。
2. 套 schema：`wrangler d1 execute rm-studio-store --file=./worker/schema.sql`
3. 設定 secrets 與 vars（見上；`BANK_TRANSFER_INFO` 填真實匯款資訊）。
4. 部署 Worker：`cd worker && wrangler deploy`（新 Worker，不碰既有三個）。
5. 前端 `CONFIG.API_BASE` 填 Worker 網址（FB 聯絡已填好），
   部署到 GitHub Pages（新 repo）或 Cloudflare Pages。
6. 上架 CPM2 庫存：後台「CPM2 庫存批量匯入」貼上／上傳帳號清單即可
   （Disney+ 不需預先上架）。單筆 API 範例（payload 會加密儲存）：

   ```bash
   curl -X POST "$API/api/admin/inventory" \
     -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
     -d '{"productId":"cpm2-500","payload":{"account":"...","password":"..."}}'
   ```

7. 用小額真實訂單完整走一次：下單→匯款→回報→後台確認→交付→訂單查詢，
   再正式對外公布。

## 之後串接藍新／綠界（未啟用，備忘）

- 申請藍新 NewebPay 商店（或綠界 ECPay），完成商店審核後取得
  MerchantID／HashKey／HashIV；網站需有商品說明、售價、購買流程、付款方式、
  交付方式、退換貨、服務條款、隱私權、聯絡資訊——前端已備齊這些頁面。
- 費用參考（申請時以官網為準）：藍新信用卡約 2.8%、ATM 約 1%（上限 NT$20）、
  超商代碼約 NT$28／筆。若啟用超商代碼，建議結帳加收 NT$30 手續費並事先顯示。
- Worker 已有藍新 MPG 表單組裝與 webhook 驗簽／解密骨架（`buildNewebPayForm`、
  `/api/payments/newebpay/notify`），啟用前須對照藍新最新文件與測試環境
  （ccore）驗證欄位、Version 與回應格式，並把結帳 UI 加回金流選項。

## 已知限制／待辦

- 交付 Email 尚未串接（目前靠訂單查詢頁領取連結）；之後可接寄信服務。
- `paid_out_of_stock`（已確認收款但無庫存）需人工補發或退款，尚未做主動通知。
- 後台為單一 ADMIN_TOKEN，無多帳號權限分級。
- Apple 點數序號真偽無法自動查驗，需 Chang 逐張人工核對後再確認。

## 測試

```bash
cd worker && node --test test/worker.test.js   # 25 tests, mock D1/R2/env
node tools/check-frontend.mjs                  # 前端靜態檢查
```

涵蓋：下單保留庫存與 DB 計價、缺貨 409 不建單、銀行證明→待確認→確認發號一次、
重複確認 idempotent、Apple 序號加密儲存、Disney+ 無庫存建單→確認進入
客服處理中→後台貼交付內容→一次性連結（重複確認／送出 idempotent）、
Apple 多張點數逐張照片＋合計須達訂單金額（不足／共用照片拒絕）、
批量匯入解析（CSV／----／header／去重／錯誤行）與既有庫存去重、
拒絕釋放庫存、保留逾期釋放、
證明圖片上傳需訂單 token、非圖片／偽造格式／超過 8MB 拒絕、兩種付款
未上傳圖片不得進入待確認、後台限定取圖與手動刪除、重複上傳取代舊圖、
交付後 30 天清理刪除（未到期不刪）、
匯款資訊僅訂單 token 可揭露、金額不符旗標、紀錄匯出 JSON/CSV、
以及未啟用藍新 webhook 的驗簽／解密／重複通知。
前端檢查涵蓋 inline JS 語法、duplicate id、必要文案、結帳付款方式僅
銀行匯款／Apple 點數、公開頁面無匯款帳號、無採購／預購文案、無 placeholder
聯絡資訊、手機版面溢出防護。
（本機 headless Chrome 被環境政策擋下，手機直向版面尚未截圖實測，
待 Chang 手機預覽確認。）

## 待 Chang 決定／提供

1. 匯款帳號資訊（銀行／分行／帳號／戶名）由 Chang 本人填入 Worker vars
   （不要貼在聊天或公開頁面）；`ADMIN_TOKEN`／`INVENTORY_KEY` 兩個 secret
   同樣由 Chang 設定（INVENTORY_KEY 務必備份）。
2. 是否部署：新 GitHub repo／Pages 與新 Cloudflare Worker＋D1＋私有 R2 bucket
   （`rm-studio-proofs`）的建立時機。
3. 部署後用後台批量匯入 CPM2 庫存（幾千隻可一次貼上／上傳）；
   Disney+ 不需初始庫存。
4. 之後是否申請藍新／綠界金流（信用卡／ATM／超商代碼）。
5. （可選）LINE／Email／確切客服時間，填入前端 CONFIG 後自動顯示。
