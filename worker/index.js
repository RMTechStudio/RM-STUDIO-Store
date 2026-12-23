// RM STUDIO store — Cloudflare Worker backend (v2026.12.16-1)
//
// Semi-automatic digital-goods flow (payment methods: 銀行匯款 / Apple 點數 / USDT TRC20 /
// Telegram 星星 Stars（僅 CPM2 成品號，bot invoice 付款後 webhook 自動發號）):
//   POST /api/orders                     (Firebase ID token) create order + reserve item
//   GET  /api/my/orders                  (Firebase ID token) signed-in user's orders
//   POST /api/orders/:id/proof-image     buyer uploads 匯款明細截圖 / Apple 序號照片 (private R2, order token)
//   POST /api/orders/:id/payment-proof   buyer submits 匯款姓名/末五碼/金額/時間 or Apple 手打序號 (encrypted);
//                                        rejected unless the proof image was uploaded first
//   POST /api/admin/orders/:id/confirm   (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) 確認收款 -> claim item -> delivery token
//   POST /api/admin/orders/:id/reject    (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) 取消/拒絕 -> release reservation
//   POST /api/payments/newebpay/notify   [未啟用/future] gateway webhook, dormant until NewebPay is enabled
//   GET  /api/orders/:id/status?email=   buyer polls status / retrieves delivery link
//   GET  /api/delivery/:token            reveal (repeatable for buyer) of the delivered payload
//   GET  /api/products                   catalog + live stock counts
//   POST /api/admin/inventory            (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) add encrypted inventory
//   POST /api/admin/inventory/bulk       (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) bulk import account/password lines, deduped
//   POST /api/admin/orders/:id/fulfill   (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) made-to-order: paste per-order payload -> delivery link
//   POST /api/admin/orders/:id/delivery-files (admin) upload delivery file (p12/mobileprovision/zip/txt, encrypted private KV)
//   DELETE /api/admin/delivery-files/:id (admin) delete delivery file
//   GET  /api/delivery/:token/files/:id  buyer downloads delivery file (delivery token)
//   GET  /api/admin/orders               (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) recent orders
//   GET  /api/admin/stock                (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) stock counts
//   GET  /api/admin/stats                (admin) 總覽統計 (台北時間今日/本月營收、待確認、庫存)
//   GET  /api/admin/inventory            (admin) 庫存帳號分頁/篩選/搜尋 (密碼遮罩; 已售出/保留中附購買者與訂單)
//   GET  /api/admin/inventory/:id        (admin) 單筆完整帳密 (顯示密碼/編輯用; 附購買者與訂單)
//   PATCH /api/admin/inventory/:id       (admin) 編輯帳密/商品、停用/啟用、問題標示 problem/note (任何狀態可標)
//   DELETE /api/admin/inventory/:id      (admin) 刪除 (保留中/已售出不可刪)
//   POST /api/admin/inventory/batch      (admin) 批次刪除/停用/啟用
//   POST /api/admin/expire               (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) release expired reservations
//   GET  /api/admin/proof-uploads/:id    (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) stream private proof image
//   DELETE /api/admin/proof-uploads/:id  (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) delete proof image + metadata
//   POST /api/admin/proof-cleanup        (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) delete proof images past delete_after
//   POST /api/quote                      (Firebase ID token) price cart + member/coupon discounts
//   GET/POST/PATCH/DELETE /api/admin/products[/:id]  (admin) 商品管理
//   GET/POST/PATCH/DELETE /api/admin/coupons[/:id]   (admin) 優惠碼管理
//   GET/PUT /api/admin/settings          (admin) 公告/會員分級/低量門檻
//   POST /api/stock-alerts               (Firebase ID token) 缺貨登記到貨通知
//   POST /api/redeem/preview             (Firebase ID token) 兌換碼預覽商品（不核銷）
//   POST /api/redeem                     (Firebase ID token) 兌換碼核銷 -> 已付款訂單交付
//   GET/POST /api/admin/redemption-codes (admin) 兌換碼清單/批量產生（明碼只回一次）
//   POST /api/admin/redemption-codes/:id/disable (admin) 停用未用兌換碼
//   GET/POST/DELETE /api/admin/blacklist[/:id] (admin) 黑名單管理
//   POST /api/admin/telegram/enable-webhook (admin) setWebhook 啟用按鈕確認
//   POST /api/telegram/webhook           Telegram callback（secret header + chat id 驗證）
//                                        + Stars pre_checkout_query / successful_payment（secret header 驗證）
// Notifications (all optional, disabled when env unset): Telegram
// (TELEGRAM_BOT_TOKEN+TELEGRAM_CHAT_ID) and/or Resend email
// (RESEND_API_KEY+NOTIFY_EMAIL, optional RESEND_FROM) for new orders,
// payment proofs and low stock; delivery email via Resend (link only,
// never credentials).
//
// Secrets come ONLY from env (wrangler secret / .dev.vars). Nothing real is
// hard-coded here. See ../.dev.vars.example and ../../README.md.

const PAYMENT_METHODS = new Set(['bank', 'apple', 'usdt', 'stars']); // 銀行匯款 / Apple 點數 / USDT (TRC20) / Telegram 星星
// Telegram 星星（Stars）付款：先只開放 CPM2 成品號試水溫。應付星星數 =
// ceil(訂單總額 × 2.5)（300→750、500→1250；提現值約 NT$0.416/顆，
// 多出的約 4% cover TON 提現換匯成本）。客人點 invoice link 跳 Telegram
// 付款，bot webhook 收到 successful_payment 後自動確認發號，不用回報證明。
export const STARS_PRODUCT_IDS = new Set(['cpm2-300', 'cpm2-500']);
export function starsAmountFor(totalTwd) {
  const t = Number(totalTwd);
  if (!Number.isFinite(t) || t <= 0) return null;
  return Math.ceil(t * 2.5 - 1e-9);
}
export function starsPaymentView(order) {
  if (!order || order.payment_method !== 'stars') return null;
  return {
    amount: order.stars_amount != null ? Number(order.stars_amount)
      : starsAmountFor(order.total_twd),
    invoiceUrl: order.stars_invoice_url || null,
  };
}
const DEFAULT_RESERVE_MINUTES = 30;
const PROOF_HOLD_HOURS = 24; // reservation extension once payment proof is submitted
const PROOF_IMAGE_MAX_BYTES = 3 * 1024 * 1024; // 3MB
const MAX_OPEN_ORDERS_PER_USER = 3; // pending + awaiting_confirmation
const MAX_ORDERS_PER_USER_PER_HOUR = 10;
const MAX_PROOF_SUBMITS_PER_ORDER = 2;
const MAX_PROOF_UPLOADS_PER_ORDER = 20;
const PROOF_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // delete 30 days after delivery
const PROOF_ABANDONED_MS = 7 * 24 * 60 * 60 * 1000; // uploaded but proof never submitted
const PROOF_PENDING_MS = 90 * 24 * 60 * 60 * 1000; // submitted, awaiting review/delivery cap
// Accepted proof-image types. HEIC/HEIF: iPhone photos; note some desktop
// browsers cannot preview HEIC inline — the admin can still download it.
const PROOF_IMAGE_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
};
const PROOF_KIND_BY_METHOD = { bank: 'bank_receipt', apple: 'apple_serial', usdt: 'usdt_receipt' };
const APPLE_POINTS_DEFAULT_INFO =
  'Apple 點數可於超商機台購買，選「自訂金額」可買 NT$50–6000（也有 NT$300 面額）。'
  + '建議自訂金額與訂單金額一致最方便；若用多張小額點數（例如多張 NT$50），'
  + '請在訂單頁逐張填寫序號、面額並上傳每張序號照片，面額合計須達訂單金額。';

// USDT (TRC20) 收款：地址/匯率存 settings（後台可改），下單時把匯率、
// 應付 USDT 與收款地址鎖定進訂單，之後改設定不影響已建立訂單。
// 地址只在訂單建立後的付款頁顯示（比照銀行帳號），公開頁面不顯示。
export const DEFAULT_USDT_ADDRESS = 'TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bksz';
export const DEFAULT_USDT_RATE = 32; // 1 USDT = NT$32
export function normalizeTronAddress(value) {
  const v = String(value || '').trim();
  // TRON base58check 地址：T 開頭、共 34 字元、base58 字元集（無 0 O I l）。
  return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(v) ? v : null;
}
export function normalizeTxId(value) {
  const v = String(value || '').trim().toLowerCase().replace(/^0x/, '');
  return /^[0-9a-f]{64}$/.test(v) ? v : null;
}
// 應付 USDT = 台幣 / 匯率，無條件進位到小數 2 位（少付不交付，多付不找零）。
export function usdtAmountFor(totalTwd, rate) {
  const r = Number(rate);
  if (!Number.isFinite(r) || r <= 0) return null;
  return Math.ceil((Number(totalTwd) * 100) / r - 1e-9) / 100;
}
export function paymentMethodLabel(method) {
  return method === 'bank' ? '銀行匯款'
    : method === 'apple' ? 'Apple 點數'
    : method === 'usdt' ? 'USDT (TRC20)'
    : method === 'stars' ? 'Telegram 星星'
    : method === 'redeem' ? '兌換碼' : String(method || '');
}

// USDT 自動查鏈（TronGrid 公開 API，無 key）：驗證交易成功、USDT 合約
// Transfer、收款地址=訂單鎖定地址、轉出地址=客人填寫、交易時間在下單後
// （容許 5 分鐘誤差）、鏈上金額>=應付。API 逾時/失敗不擋
// 證明送出，標記 unverified 由 Chang 人工查鏈；不符標 mismatch 醒目警告，
// 仍可人工確認（不硬擋，避免 API 誤判卡單）。
export const USDT_TRC20_CONTRACT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function tronAddressToHex(addr) {
  const v = normalizeTronAddress(addr); if (!v) return null;
  let n = 0n;
  for (const c of v) { const i = B58.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  // 25 bytes: 0x41 + 20-byte account + 4-byte checksum
  if (hex.length !== 50 || !hex.startsWith('41')) return null;
  return hex.slice(2, 42);
}
function eventAddressMatches(value, expectedBase58) {
  const v = String(value || '').trim();
  if (v === expectedBase58) return true;
  const expectedHex = tronAddressToHex(expectedBase58); if (!expectedHex) return false;
  let h = v.toLowerCase().replace(/^0x/, '');
  if (h.startsWith('41') && h.length === 42) h = h.slice(2);
  return h === expectedHex;
}
function eventValueUsdt(value) {
  try {
    const raw = typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value)
      ? BigInt(value) : BigInt(String(value).split('.')[0]);
    return Number(raw) / 1e6;
  } catch { return null; }
}
export function usdtVerifyLabel(status) {
  return status === 'verified' ? '✅ 鏈上已驗證'
    : status === 'mismatch' ? '❌ 鏈上不符'
    : status === 'unverified' ? '⚠️ 未驗證（查鏈失敗，請人工核對）' : '';
}
export async function verifyUsdtOnChain(env, order, txId, fromAddress = '') {
  const expectedAddress = order.usdt_address || DEFAULT_USDT_ADDRESS;
  const due = order.usdt_amount != null ? Number(order.usdt_amount) : null;
  const base = String(env.TRONGRID_BASE || 'https://api.trongrid.io').replace(/\/$/, '');
  const fetchJson = async (url, opts = {}) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const res = await fetch(url, { ...opts, signal: ctrl.signal,
        headers: { accept: 'application/json', ...(opts.headers || {}) } });
      if (!res.ok) throw new Error('trongrid_' + res.status);
      return await res.json();
    } finally { clearTimeout(timer); }
  };
  try {
    const [eventsData, info] = await Promise.all([
      fetchJson(`${base}/v1/transactions/${txId}/events`),
      fetchJson(`${base}/wallet/gettransactioninfobyid`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value: txId }) }).catch(() => null),
    ]);
    const events = Array.isArray(eventsData?.data) ? eventsData.data : [];
    const receipt = info?.receipt?.result;
    if (info && receipt && receipt !== 'SUCCESS') {
      return { status: 'mismatch', chainAmount: null, note: `交易未成功（${receipt}）` };
    }
    const transfers = events.filter((e) => e.event_name === 'Transfer'
      && eventAddressMatches(e.contract_address, USDT_TRC20_CONTRACT));
    if (!transfers.length) {
      // 查無事件可能是尚未索引：info 也空 -> 未驗證；info 成功但無 USDT 轉帳 -> 不符
      if (!info || !Object.keys(info).length) {
        return { status: 'unverified', chainAmount: null, note: '鏈上查無此交易（可能尚未確認）' };
      }
      return { status: 'mismatch', chainAmount: null, note: '此交易無 USDT (TRC20) 轉帳' };
    }
    const toTransfers = transfers.filter((e) =>
      eventAddressMatches(e.result?.to, expectedAddress));
    if (!toTransfers.length) {
      return { status: 'mismatch', chainAmount: null, note: '收款地址不符（非本店地址）' };
    }
    // 轉出地址比對（客人填的 from 須與鏈上 from 一致，base58/hex 皆可）
    const claimedFrom = normalizeTronAddress(fromAddress);
    const fromTransfers = claimedFrom
      ? toTransfers.filter((e) => eventAddressMatches(e.result?.from, claimedFrom))
      : toTransfers;
    if (claimedFrom && !fromTransfers.length) {
      return { status: 'mismatch', chainAmount: null,
        note: '轉出地址不符（與鏈上轉出地址不同）' };
    }
    let best = null; let bestTs = null;
    for (const e of fromTransfers) {
      const amount = eventValueUsdt(e.result?.value);
      if (amount != null && (best == null || amount > best)) {
        best = amount;
        const ts = Number(e.block_timestamp ?? info?.blockTimeStamp);
        bestTs = Number.isFinite(ts) && ts > 0 ? ts : null;
      }
    }
    if (best == null) {
      return { status: 'mismatch', chainAmount: null, note: '收款地址不符（非本店地址）' };
    }
    // 交易時間須在下單之後（容許 5 分鐘誤差），防拿舊入帳 TxID 報單
    const createdAt = Number(order.created_at);
    if (bestTs != null && Number.isFinite(createdAt) && createdAt > 0
        && bestTs < createdAt - 5 * 60 * 1000) {
      return { status: 'mismatch', chainAmount: best,
        note: '交易時間早於下單時間（疑似舊交易），請勿直接確認' };
    }
    if (due != null && best < due - 1e-9) {
      return { status: 'mismatch', chainAmount: best,
        note: `鏈上金額 ${best.toFixed(2)} USDT 不足應付 ${due.toFixed(2)} USDT` };
    }
    return { status: 'verified', chainAmount: best, note: `鏈上到帳 ${best.toFixed(2)} USDT` };
  } catch {
    return { status: 'unverified', chainAmount: null, note: 'TronGrid 查鏈失敗，請人工核對' };
  }
}

// Disney+ is fulfilled per-order by customer service after payment is
// confirmed (no pre-stocked inventory); CPM2 is stocked and auto-delivered.
// Customer-facing copy must only say 客服處理交付 / 客服處理中 for Disney+.
function isMadeToOrder(productOrOrder) {
  if (!productOrOrder) return false;
  if (productOrOrder.fulfillment) return productOrOrder.fulfillment === 'made_to_order';
  const id = String(productOrOrder.product_id || productOrOrder.id || '');
  return id.startsWith('disney-') || id.startsWith('cert-');
}

// iOS 個人證書品項（cert-iphone-* / cert-ipad-*）：下單必填裝置 UDID，
// 證書綁該 UDID 生成。UDID 只存訂單、只給本人與後台，公開 API 不揭露。
export function isCertProductId(id) {
  return String(id || '').startsWith('cert-');
}
// 新式 0000XXXX-XXXXXXXXXXXXXXXX（8-16 hex）或舊式 40 hex；正規化大寫。
export function normalizeUdid(value) {
  const v = String(value || '').trim().toUpperCase();
  if (/^[0-9A-F]{8}-[0-9A-F]{16}$/.test(v)) return v;
  if (/^[0-9A-F]{40}$/.test(v)) return v;
  return null;
}
// 證書訂單必選簽名工具；只存訂單、只給本人與後台，公開 API 不揭露。
export const SIGN_TOOLS = {
  'quanneng': '全能簽',
  'wanneng': '萬能簽',
  'gbox': 'GBox',
  'rm-sign': 'RM 簽',
  'files-only': '只要證書檔案',
};
export function normalizeSignTool(value) {
  const v = String(value || '').trim();
  return Object.prototype.hasOwnProperty.call(SIGN_TOOLS, v) ? v : null;
}
export function signToolLabel(value) {
  return SIGN_TOOLS[value] || '';
}
// 交付檔案（p12/描述檔等）：白名單副檔名、單檔 5MB、AES-GCM 加密後存
// 私有 KV（PROOFS binding，delivery-files/ prefix），無公開 URL。
const DELIVERY_FILE_MAX_BYTES = 5 * 1024 * 1024;
const DELIVERY_FILE_TYPES = {
  p12: 'application/x-pkcs12',
  mobileprovision: 'application/octet-stream',
  zip: 'application/zip',
  txt: 'text/plain; charset=utf-8',
};
const MAX_DELIVERY_FILES_PER_ORDER = 20;
export function sanitizeDeliveryFilename(name) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const clean = base.replace(/[\u0000-\u001f\u007f"]/g, '').trim().slice(0, 120);
  const m = clean.match(/\.([A-Za-z0-9]+)$/);
  if (!m) return null;
  const ext = m[1].toLowerCase();
  if (!DELIVERY_FILE_TYPES[ext]) return null;
  const stem = clean.slice(0, clean.length - m[0].length).trim();
  if (!stem || stem === '.' || stem === '..') return null;
  return { filename: `${stem}.${ext}`, ext, contentType: DELIVERY_FILE_TYPES[ext] };
}

// ---------------------------------------------------------------- utilities

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

function corsHeaders(env, request) {
  // Default deny: without ALLOWED_ORIGINS no origin is allowed (never '*').
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',')
    .map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get('origin') || '';
  const headers = {
    'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization',
    'vary': 'Origin',
  };
  if (origin && allowed.includes(origin)) {
    headers['access-control-allow-origin'] = origin;
  } else if (!origin && allowed.length) {
    // Non-browser caller (no Origin): keep the configured store origin so
    // existing server-side checks/tools keep working; browsers always send
    // Origin on cross-origin requests and are checked above.
    headers['access-control-allow-origin'] = allowed[0];
  }
  return headers;
}

// Constant-time comparison of two hex digests (equal length by construction).
function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function bytesToBase64(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return bytesToHex(new Uint8Array(digest));
}

function randomTokenHex(byteLength = 32) {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(byteLength)));
}

// ------------------------------------------------- inventory payload crypto
// INVENTORY_KEY: base64-encoded 32-byte key. Payloads (account credentials)
// are AES-GCM encrypted at rest in D1; plaintext only exists in Worker memory
// during admin insert and one-time delivery reveal.

async function inventoryKey(env) {
  if (!env.INVENTORY_KEY) throw new Error('INVENTORY_KEY not configured');
  // Accept either a base64-encoded 32-byte key or any long passphrase
  // (derived via SHA-256), so the owner can set a memorable secret.
  let raw;
  try {
    const decoded = base64ToBytes(env.INVENTORY_KEY);
    raw = decoded.length === 32 ? decoded
      : new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(env.INVENTORY_KEY)));
  } catch {
    raw = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(env.INVENTORY_KEY)));
  }
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptText(env, plaintext) {
  const key = await inventoryKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext));
  return { enc: bytesToBase64(new Uint8Array(cipher)), iv: bytesToBase64(iv) };
}

export async function decryptText(env, encB64, ivB64) {
  const key = await inventoryKey(env);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(ivB64) }, key, base64ToBytes(encB64));
  return dec.decode(plain);
}
async function encryptBytes(env, bytes) {
  const key = await inventoryKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
  return { cipher: new Uint8Array(cipher), iv: bytesToBase64(iv) };
}
async function decryptBytes(env, cipherBytes, ivB64) {
  const key = await inventoryKey(env);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(ivB64) }, key, cipherBytes);
  return new Uint8Array(plain);
}

// ------------------------------------------- NewebPay MPG [未啟用 / future]
// Dormant module: launch checkout uses 銀行匯款 / Apple 點數 with manual
// confirmation. This code is kept for a future NewebPay/ECPay integration and
// is NOT reachable from the checkout UI. Do not enable without re-testing
// against the gateway sandbox.
// TradeInfo = AES-256-CBC(HashKey, HashIV, querystring) as hex.
// TradeSha  = SHA256("HashKey=<key>&<TradeInfo>&HashIV=<iv>") uppercase hex.
// Verify field names/Version against current NewebPay docs before go-live.

export async function newebpayEncrypt(env, plaintext) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(env.NEWEBPAY_HASH_KEY), 'AES-CBC', false, ['encrypt']);
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-CBC', iv: enc.encode(env.NEWEBPAY_HASH_IV) }, key, enc.encode(plaintext));
  return bytesToHex(new Uint8Array(cipher));
}

export async function newebpayDecrypt(env, tradeInfoHex) {
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(env.NEWEBPAY_HASH_KEY), 'AES-CBC', false, ['decrypt']);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: enc.encode(env.NEWEBPAY_HASH_IV) }, key, hexToBytes(tradeInfoHex));
  return dec.decode(plain);
}

export async function newebpayTradeSha(env, tradeInfo) {
  const text = `HashKey=${env.NEWEBPAY_HASH_KEY}&${tradeInfo}&HashIV=${env.NEWEBPAY_HASH_IV}`;
  return (await sha256Hex(text)).toUpperCase();
}

export function newebpayConfigured(env) {
  return Boolean(env.NEWEBPAY_MERCHANT_ID && env.NEWEBPAY_HASH_KEY && env.NEWEBPAY_HASH_IV);
}

export async function buildNewebPayForm(env, order, product) {
  const params = new URLSearchParams({
    MerchantID: env.NEWEBPAY_MERCHANT_ID,
    RespondType: 'JSON',
    TimeStamp: String(Math.floor(order.created_at / 1000)),
    Version: '2.0',
    MerchantOrderNo: order.merchant_order_no,
    Amt: String(order.total_twd),
    ItemDesc: `${product.name} ${product.variant_label}`.trim().slice(0, 50),
    Email: order.email,
    LoginType: '0',
    CREDIT: order.payment_method === 'credit' ? '1' : '0',
    VACC: order.payment_method === 'atm' ? '1' : '0',
    CVS: order.payment_method === 'cvs' ? '1' : '0',
  });
  if (env.PUBLIC_API_BASE) {
    params.set('NotifyURL', `${env.PUBLIC_API_BASE.replace(/\/$/, '')}/api/payments/newebpay/notify`);
  }
  if (env.STORE_URL) {
    params.set('ReturnURL',
      `${env.STORE_URL.replace(/\/$/, '')}/#/order-status?orderId=${encodeURIComponent(order.id)}`);
    params.set('ClientBackURL', env.STORE_URL);
  }
  const tradeInfo = await newebpayEncrypt(env, params.toString());
  const tradeSha = await newebpayTradeSha(env, tradeInfo);
  return {
    mode: 'newebpay',
    action: env.NEWEBPAY_GATEWAY_URL || 'https://core.newebpay.com/MPG/mpg_gateway',
    method: 'POST',
    fields: {
      MerchantID: env.NEWEBPAY_MERCHANT_ID,
      TradeInfo: tradeInfo,
      TradeSha: tradeSha,
      Version: '2.0',
    },
  };
}

// ------------------------------------------------------- bulk inventory
// CPM2 stock is imported in bulk (Chang has thousands of accounts).
// Accepted line formats:  account,password   |   account----password
// (CSV quoting supported for the comma form; header row skipped.)
// Dedupe key: SHA-256 of product id + normalized (trimmed, lowercased)
// account, stored in inventory_items.account_hash with a unique index.

function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { fields.push(cur); cur = ''; }
    else cur += ch;
  }
  fields.push(cur);
  return fields;
}

export function parseBulkInventory(text) {
  const entries = [];
  const errors = [];
  const seen = new Set();
  let duplicatesInBatch = 0;
  const lines = String(text || '').split(/\r?\n/);
  lines.forEach((raw, idx) => {
    const line = raw.trim();
    if (!line) return;
    let account = '';
    let password = '';
    if (line.includes('----')) {
      const at = line.indexOf('----');
      account = line.slice(0, at).trim();
      password = line.slice(at + 4).trim();
    } else if (line.includes(',')) {
      const fields = parseCsvLine(line);
      account = String(fields[0] || '').trim();
      // Password may itself contain commas in unquoted CSV: keep the rest.
      password = fields.slice(1).join(',').trim();
    } else if (line.includes('\t')) {
      const parts = line.split('\t');
      account = String(parts[0] || '').trim();
      password = parts.slice(1).join('\t').trim();
    } else if (/\s+:\s+/.test(line)) {
      // "account : password" format
      const at = line.search(/\s+:\s+/);
      account = line.slice(0, at).trim();
      password = line.slice(at).replace(/^\s+:\s+/, '').trim();
    }
    const lower = account.toLowerCase();
    if (['account', '帳號', '账号', 'user', 'username'].includes(lower)
        && ['password', '密碼', '密码', 'pass'].includes(password.toLowerCase())) {
      return; // header row
    }
    if (!account || !password) {
      errors.push({ line: idx + 1, reason: 'missing_account_or_password' });
      return;
    }
    if (seen.has(lower)) { duplicatesInBatch++; return; }
    seen.add(lower);
    entries.push({ account, password, line: idx + 1 });
  });
  return { entries, errors, duplicatesInBatch };
}

export async function accountHash(productId, account) {
  return sha256Hex(`${productId}\n${String(account).trim().toLowerCase()}`);
}

// ------------------------------------------- inventory disabled flag
// 'disabled' items must never be reserved/claimed. The flag lives in its own
// column (migration-inventory-disabled.sql) because the status CHECK
// constraint only allows available/reserved/delivered. Code probes for the
// column (cached 60s) so it keeps working before the migration is applied;
// disabling then returns 503 migration_required instead of crashing.
const disabledColumnCache = new WeakMap(); // per-DB probe cache
async function hasDisabledColumn(env, now = Date.now()) {
  const cached = disabledColumnCache.get(env.DB);
  if (cached && cached.expiresAt > now) return cached.value;
  let value = false;
  try {
    await env.DB.prepare('SELECT disabled FROM inventory_items LIMIT 1').first();
    value = true;
  } catch { value = false; }
  disabledColumnCache.set(env.DB, { value, expiresAt: now + 60 * 1000 });
  return value;
}
// SQL fragment excluding disabled rows ('' before migration).
async function notDisabledSql(env, now) {
  return (await hasDisabledColumn(env, now)) ? ' AND COALESCE(disabled, 0) = 0' : '';
}

// ------------------------------------------- inventory problem flag + note
// Admins can flag any inventory item (including delivered/reserved) as
// 「有問題」with a free-text note, e.g. a sold account the buyer reported
// broken. Columns come from migration-inventory-note.sql; code probes for
// them (cached 60s) so listing/stats keep working before the migration,
// while flagging then returns 503 migration_required instead of crashing.
const problemColumnsCache = new WeakMap(); // per-DB probe cache
async function hasProblemColumns(env, now = Date.now()) {
  const cached = problemColumnsCache.get(env.DB);
  if (cached && cached.expiresAt > now) return cached.value;
  let value = false;
  try {
    await env.DB.prepare('SELECT problem, note FROM inventory_items LIMIT 1').first();
    value = true;
  } catch { value = false; }
  problemColumnsCache.set(env.DB, { value, expiresAt: now + 60 * 1000 });
  return value;
}

// Inventory payloads are JSON {account,password}; tolerate legacy plain text.
function parseInventoryPayload(text) {
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === 'object') {
      return { account: String(obj.account || ''), password: String(obj.password || '') };
    }
  } catch { /* plain text */ }
  const lines = String(text || '').split(/\r?\n/);
  return { account: (lines[0] || '').trim(), password: lines.slice(1).join('\n').trim() };
}

// ------------------------------------------------------------------ expiry

export async function expireReservations(env, now) {
  // Orders about to expire: give coupon uses back and cancel their items.
  if (await hasV11(env, now)) {
    const { results: expiring } = await env.DB.prepare(
      `SELECT id FROM orders WHERE status = 'pending' AND expires_at < ?
       /*expiring-orders*/`
    ).bind(now).all();
    for (const o of expiring) {
      await returnCouponForOrder(env, o.id, now);
      await env.DB.prepare(
        `UPDATE order_items SET status = 'cancelled'
          WHERE order_id = ? AND status IN ('pending','reserved')
          /*order-items-cancel*/`
      ).bind(o.id).run();
    }
  }
  const inv = await env.DB.prepare(
    `UPDATE inventory_items
        SET status = 'available', reserved_order_id = NULL, reserved_until = NULL
      WHERE status = 'reserved' AND reserved_until < ?`
  ).bind(now).run();
  const ord = await env.DB.prepare(
    `UPDATE orders SET status = 'expired'
      WHERE status = 'pending' AND expires_at < ?`
  ).bind(now).run();
  return {
    inventoryReleased: inv.meta?.changes ?? 0,
    ordersExpired: ord.meta?.changes ?? 0,
  };
}


// ------------------------------------------------------- Firebase Auth
// Buyers sign in with Firebase Auth (Google / Email+password) on the
// frontend and send the Firebase ID token as `Authorization: Bearer <token>`.
// The Worker verifies the RS256 signature against Google's JWKS for
// securetoken, and checks aud (= env.FIREBASE_PROJECT_ID), iss and exp.
// No Firebase service-account secret is needed for verification.
const FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let jwksCache = { keys: null, expiresAt: 0 };

function base64UrlToBytes(text) {
  const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/')
    .padEnd(Math.ceil(String(text).length / 4) * 4, '=');
  return base64ToBytes(b64);
}
function decodeJwtPart(text) {
  return JSON.parse(dec.decode(base64UrlToBytes(text)));
}

async function fetchFirebaseJwks(fetchFn, now) {
  if (jwksCache.keys && jwksCache.expiresAt > now) return jwksCache.keys;
  const res = await fetchFn(FIREBASE_JWKS_URL);
  if (!res || !res.ok) throw new Error('jwks_fetch_failed');
  const data = await res.json();
  const keys = Array.isArray(data.keys) ? data.keys : [];
  // Respect Cache-Control max-age when present; default 1 hour.
  let ttlMs = 60 * 60 * 1000;
  const cc = res.headers?.get?.('cache-control') || '';
  const m = /max-age=(\d+)/.exec(cc);
  if (m) ttlMs = Math.max(60, Number(m[1])) * 1000;
  jwksCache = { keys, expiresAt: now + ttlMs };
  return keys;
}

// Returns { uid, email, emailVerified, name } or throws on any failure.
export async function verifyFirebaseIdToken(token, env, now = Date.now(), fetchFn = fetch) {
  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
  if (!projectId) throw new Error('firebase_not_configured');
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('malformed_token');
  const header = decodeJwtPart(parts[0]);
  const claims = decodeJwtPart(parts[1]);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('bad_alg_or_kid');
  if (claims.aud !== projectId) throw new Error('bad_aud');
  if (claims.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('bad_iss');
  const nowSec = Math.floor(now / 1000);
  if (!claims.exp || claims.exp <= nowSec) throw new Error('token_expired');
  if (claims.iat && claims.iat > nowSec + 300) throw new Error('token_not_yet_valid');
  if (!claims.sub) throw new Error('missing_sub');
  if (!validEmail(String(claims.email || ''))) throw new Error('missing_email');

  let keys = await fetchFirebaseJwks(fetchFn, now);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    // Key rotation: force one refresh before giving up.
    jwksCache = { keys: null, expiresAt: 0 };
    keys = await fetchFirebaseJwks(fetchFn, now);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) throw new Error('unknown_kid');
  const key = await crypto.subtle.importKey(
    'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key,
    base64UrlToBytes(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new Error('bad_signature');
  return {
    uid: String(claims.sub),
    email: String(claims.email).trim().toLowerCase(),
    emailVerified: claims.email_verified === true,
    name: String(claims.name || ''),
  };
}

// { user } on success, { error: Response(401) } otherwise.
async function requireUser(env, request, now) {
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) {
    return { error: json({ error: 'login_required', message: '請先登入後再下單。' }, 401) };
  }
  try {
    return { user: await verifyFirebaseIdToken(token, env, now) };
  } catch {
    return { error: json({ error: 'invalid_token', message: '登入已失效，請重新登入。' }, 401) };
  }
}


// Unit-level items with per-unit delivery tokens (cart), or a synthesized
// single item for legacy orders.
async function listDeliveryFiles(env, orderId) {
  try {
    const { results } = await env.DB.prepare(
      `SELECT id, order_id, order_item_id, filename, ext, content_type, size, created_at
         FROM delivery_files WHERE order_id = ? ORDER BY created_at ASC, id ASC
         /*delivery-files-list*/`
    ).bind(orderId).all();
    return results;
  } catch { return []; } // migration-v16 not applied yet
}
function deliveryFileView(f) {
  return { id: f.id, orderItemId: f.order_item_id || null,
    filename: f.filename, ext: f.ext, size: f.size, createdAt: f.created_at };
}
async function orderItemsView(env, order, now = Date.now()) {
  const items = await loadOrderItems(env, order.id, now);
  const deliveryFiles = await listDeliveryFiles(env, order.id);
  const deliveries = (await env.DB.prepare(
    'SELECT id, order_item_id, token_enc, token_iv, viewed_at FROM deliveries WHERE order_id = ? /*order-deliveries*/'
  ).bind(order.id).all()).results;
  const byItem = new Map(deliveries.filter((d) => d.order_item_id)
    .map((d) => [d.order_item_id, d]));
  if (!items.length) {
    const product = await env.DB.prepare(
      'SELECT id, name, variant_label, fulfillment FROM products WHERE id = ?'
    ).bind(order.product_id).first();
    const d = deliveries[0] || null;
    const item = {
      id: null, productId: order.product_id,
      productName: product?.name || order.product_id,
      variantLabel: product?.variant_label || '',
      qty: 1, unitPriceTwd: order.amount_twd,
      fulfillment: isMadeToOrder(product || order) ? 'made_to_order' : 'stock',
      status: order.status === 'delivered' ? 'delivered'
        : order.status === 'procuring' ? 'procuring' : order.status,
    };
    if (d) { item.deliveryToken = await decryptText(env, d.token_enc, d.token_iv); item.deliveryViewed = Boolean(d.viewed_at); }
    if (deliveryFiles.length) item.deliveryFiles = deliveryFiles.map(deliveryFileView);
    return [item];
  }
  const out = [];
  for (const item of items) {
    const view = {
      id: item.id, productId: item.product_id,
      productName: item.product_name || item.product_id,
      variantLabel: item.variant_label || '',
      qty: item.qty, unitPriceTwd: item.unit_price_twd,
      fulfillment: item.fulfillment, status: item.status,
    };
    const d = byItem.get(item.id)
      || deliveries.find((x) => x.id === item.delivery_id) || null;
    if (d) { view.deliveryToken = await decryptText(env, d.token_enc, d.token_iv); view.deliveryViewed = Boolean(d.viewed_at); }
    const files = deliveryFiles.filter((f) => !f.order_item_id || f.order_item_id === item.id);
    if (files.length) view.deliveryFiles = files.map(deliveryFileView);
    out.push(view);
  }
  return out;
}

async function handleMyOrders(env, request, now) {
  const { user, error } = await requireUser(env, request, now);
  if (error) return error;
  // Claim pre-login (legacy) orders only when the email is verified, so an
  // unverified registration cannot take over someone else's order history.
  if (user.emailVerified) {
    await env.DB.prepare(
      `UPDATE orders SET user_uid = ?
        WHERE user_uid IS NULL AND lower(email) = lower(?)`
    ).bind(user.uid, user.email).run();
  }
  const v21 = await hasV21(env, now);
  const { results } = await env.DB.prepare(
    `SELECT o.id, o.product_id, o.email, o.payment_method, o.total_twd,
            o.amount_twd, o.status, o.created_at, o.expires_at,
            o.merchant_order_no, o.udid, o.sign_tool,
            o.usdt_rate, o.usdt_amount, o.usdt_address, o.tx_id, o.redeem_code_id,
            ${v21 ? 'o.stars_amount, o.stars_invoice_url, o.stars_charge_id'
              : 'NULL AS stars_amount, NULL AS stars_invoice_url, NULL AS stars_charge_id'},
            p.name AS product_name, p.variant_label AS variant_label,
            p.fulfillment AS fulfillment
       FROM orders o LEFT JOIN products p ON p.id = o.product_id
      WHERE o.user_uid = ?
      ORDER BY o.created_at DESC LIMIT 100`
  ).bind(user.uid).all();
  const orders = [];
  for (const o of results) {
    const out = {
      id: o.id,
      productId: o.product_id,
      productName: o.product_name || o.product_id,
      variantLabel: o.variant_label || '',
      fulfillment: isMadeToOrder(o) ? 'made_to_order' : 'stock',
      email: o.email,
      paymentMethod: o.payment_method,
      totalTwd: o.total_twd,
      subtotalTwd: o.subtotal_twd ?? o.amount_twd ?? o.total_twd,
      memberDiscountTwd: o.member_discount_twd ?? 0,
      couponDiscountTwd: o.coupon_discount_twd ?? 0,
      couponCode: o.coupon_code ?? null,
      merchantOrderNo: o.merchant_order_no || null,
      udid: o.udid || null,
      usdtRate: o.usdt_rate ?? null,
      usdtAmount: o.usdt_amount ?? null,
      signTool: o.sign_tool || null,
      signToolLabel: signToolLabel(o.sign_tool),
      redeemCodeId: o.redeem_code_id || null,
      starsAmount: o.stars_amount ?? null,
      starsInvoiceUrl: o.stars_invoice_url || null,
      starsChargeId: o.stars_charge_id || null,
      status: o.status,
      createdAt: o.created_at,
      expiresAt: o.expires_at,
    };
    if (canReportProof(o, now)) {
      out.canReportProof = true;
      const pi = paymentInstructionsFor(env, o);
      out.paymentInstructions = pi.instructions;
      out.paymentRules = pi.rules;
      if (pi.usdt) out.usdtPayment = pi.usdt;
    }
    if (o.payment_method === 'stars' && o.status === 'pending'
        && o.expires_at >= now && o.stars_invoice_url) {
      out.starsPayment = starsPaymentView(o);
      const pi = paymentInstructionsFor(env, o);
      out.paymentInstructions = pi.instructions;
      out.paymentRules = pi.rules;
    }
    out.items = await orderItemsView(env, o, now);
    const firstToken = out.items.find((i) => i.deliveryToken);
    if (firstToken) out.deliveryToken = firstToken.deliveryToken;
    else if (out.items.some((i) => i.deliveryViewed)) out.deliveryViewed = true;
    orders.push(out);
  }
  const settings = await getSettings(env, now);
  const member = await memberInfo(env, user, settings, now);
  return json({ user: { uid: user.uid, email: user.email }, member, orders });
}


// ------------------------------------------- v11 features (migration probe)
// migration-v11-features.sql adds order_items/coupons/settings + discount
// columns. Probe (cached 60s) so legacy single-item orders keep working
// before the migration; cart/coupon/settings then return migration_required.
const v11Cache = new WeakMap();
async function hasV11(env, now = Date.now()) {
  const cached = v11Cache.get(env.DB);
  if (cached && cached.expiresAt > now) return cached.value;
  let value = false;
  try {
    await Promise.all([
      env.DB.prepare('SELECT key FROM settings LIMIT 1 /*v11-probe*/').first(),
      env.DB.prepare('SELECT id FROM order_items LIMIT 1 /*v11-probe-items*/').first(),
      env.DB.prepare('SELECT id FROM coupons LIMIT 1 /*v11-probe-coupons*/').first(),
    ]);
    value = true;
  } catch { value = false; }
  v11Cache.set(env.DB, { value, expiresAt: now + 60 * 1000 });
  return value;
}
function migrationRequired(what) {
  return json({ error: 'migration_required',
    message: `${what}需先執行 migration-v11-features.sql。` }, 503);
}

// ------------------------------------------- v13 features (migration probe)
// migration-v13-features.sql adds stock_alerts / blacklist tables and
// products sale columns. Probe (cached 60s) so ordering keeps working
// before the migration; the new features then return migration_required.
const v13Cache = new WeakMap();
async function hasV13(env, now = Date.now()) {
  const cached = v13Cache.get(env.DB);
  if (cached && cached.expiresAt > now) return cached.value;
  let value = false;
  try {
    await Promise.all([
      env.DB.prepare('SELECT id FROM stock_alerts LIMIT 1 /*v13-probe*/').first(),
      env.DB.prepare('SELECT id FROM blacklist LIMIT 1 /*v13-probe-blacklist*/').first(),
      env.DB.prepare('SELECT sale_price_twd FROM products LIMIT 1 /*v13-probe-sale*/').first(),
    ]);
    value = true;
  } catch { value = false; }
  v13Cache.set(env.DB, { value, expiresAt: now + 60 * 1000 });
  return value;
}
function migrationRequiredV13(what) {
  return json({ error: 'migration_required',
    message: `${what}需先執行 migration-v13-features.sql。` }, 503);
}

// ------------------------------------------- v14 security counters
// migration-v14-security.sql adds orders.proof_submit_count /
// proof_upload_count. Until it runs, proof resubmits still work but never
// extend the reservation or re-notify (anti-abuse degrade), and the strict
// per-order caps only take effect after the migration.
const v14Cache = new WeakMap();
async function hasV14(env, now = Date.now()) {
  const cached = v14Cache.get(env.DB);
  if (cached && cached.expiresAt > now) return cached.value;
  let value = false;
  try {
    await env.DB.prepare(
      'SELECT proof_submit_count, proof_upload_count FROM orders LIMIT 1 /*v14-probe*/').first();
    value = true;
  } catch { value = false; }
  v14Cache.set(env.DB, { value, expiresAt: now + 60 * 1000 });
  return value;
}

// 限時特價：sale window [sale_start_at, sale_end_at) in epoch ms; either
// bound may be null (open-ended). Effective price is the single source of
// truth for quote / order / cart / catalog.
function saleActive(product, now) {
  if (!product || product.sale_price_twd == null) return false;
  if (product.sale_start_at != null && now < product.sale_start_at) return false;
  if (product.sale_end_at != null && now >= product.sale_end_at) return false;
  return product.sale_price_twd > 0 && product.sale_price_twd < product.price_twd;
}
function effectivePrice(product, now) {
  return saleActive(product, now) ? product.sale_price_twd : product.price_twd;
}

const DEFAULT_MEMBER_TIERS = [
  { thresholdTwd: 0, rate: 1, name: '一般會員' },
  { thresholdTwd: 1000, rate: 0.95, name: '銀卡會員' },
  { thresholdTwd: 3000, rate: 0.9, name: '金卡會員' },
  { thresholdTwd: 10000, rate: 0.85, name: '鑽石會員' },
];
const DEFAULT_SETTINGS = {
  announcement: { enabled: false, text: '', url: '' },
  memberEnabled: true,
  memberTiers: DEFAULT_MEMBER_TIERS,
  lowStockThreshold: 5,
  usdtRate: DEFAULT_USDT_RATE,
  usdtAddress: DEFAULT_USDT_ADDRESS,
};

async function getSettings(env, now = Date.now()) {
  const out = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  if (!(await hasV11(env, now))) return out;
  try {
    const { results } = await env.DB.prepare(
      'SELECT key, value FROM settings /*settings*/').all();
    for (const row of results) {
      if (!(row.key in out)) continue;
      try { out[row.key] = JSON.parse(row.value); } catch { /* keep default */ }
    }
  } catch { /* defaults */ }
  if (!Array.isArray(out.memberTiers) || !out.memberTiers.length) {
    out.memberTiers = JSON.parse(JSON.stringify(DEFAULT_MEMBER_TIERS));
  }
  out.memberTiers.sort((a, b) => a.thresholdTwd - b.thresholdTwd);
  const rate = Number(out.usdtRate);
  out.usdtRate = Number.isFinite(rate) && rate > 0 && rate <= 1000
    ? rate : DEFAULT_USDT_RATE;
  out.usdtAddress = normalizeTronAddress(out.usdtAddress) || DEFAULT_USDT_ADDRESS;
  return out;
}

async function setSetting(env, key, value, now) {
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value,
       updated_at = excluded.updated_at /*setting-set*/`
  ).bind(key, JSON.stringify(value), now).run();
}

// ------------------------------------------------------- notifications
// Optional channels, silently disabled when env is unset; failures never
// break ordering/delivery. Telegram uses a NEW bot token Chang fills in
// (never the existing tg-order-bot). Email goes through Resend.
export async function sendEmail(env, to, subject, text) {
  if (!env.RESEND_API_KEY || !to) return false;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: env.RESEND_FROM || 'RM STUDIO <onboarding@resend.dev>',
        to: [to], subject, text,
      }),
    });
    return Boolean(res && res.ok);
  } catch { return false; }
}

// Telegram Bot API call; returns parsed JSON or null, never throws.
async function telegramApi(env, method, payload) {
  if (!env.TELEGRAM_BOT_TOKEN) return null;
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    return await res.json().catch(() => null);
  } catch { return null; }
}

// Webhook secret derived from the bot token (no extra env to configure);
// registered via setWebhook secret_token, echoed back by Telegram in the
// X-Telegram-Bot-Api-Secret-Token header.
export async function telegramWebhookSecret(env) {
  if (!env.TELEGRAM_BOT_TOKEN) return '';
  return sha256Hex(`rm-studio-telegram-webhook:${env.TELEGRAM_BOT_TOKEN}`);
}

export async function notifyAdmin(env, subject, lines, opts = {}) {
  const text = [subject, ...lines].filter(Boolean).join('\n');
  const result = { telegram: false, email: false };
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    const payload = { chat_id: env.TELEGRAM_CHAT_ID, text };
    // Inline buttons are Telegram-only; the email copy is unaffected.
    if (opts.replyMarkup) payload.reply_markup = opts.replyMarkup;
    const data = await telegramApi(env, 'sendMessage', payload);
    result.telegram = Boolean(data && data.ok);
  }
  if (env.RESEND_API_KEY && env.NOTIFY_EMAIL) {
    result.email = await sendEmail(env, env.NOTIFY_EMAIL, subject, text);
  }
  return result;
}

function adminLink(env) {
  return env.STORE_URL ? `${env.STORE_URL.replace(/\/?$/, '/')}#/admin` : '';
}
function orderNotifyLines(env, order, itemsText) {
  return [
    `訂單：${order.merchant_order_no}`,
    itemsText ? `商品：${itemsText}` : '',
    `金額：NT$${order.total_twd}`,
    order.payment_method ? `付款方式：${paymentMethodLabel(order.payment_method)}` : '',
    order.payment_method === 'usdt' && order.usdt_amount != null
      ? `應付：${Number(order.usdt_amount).toFixed(2)} USDT（匯率 1 USDT = NT$${order.usdt_rate}，TRC20）` : '',
    order.payment_method === 'stars' && order.stars_amount != null
      ? `應付：${order.stars_amount} 顆 Telegram 星星` : '',
    order.stars_charge_id ? `Stars 交易編號：${order.stars_charge_id}` : '',
    order.tx_id ? `TxID：${order.tx_id}` : '',
    order.tx_id ? `查鏈：https://tronscan.org/#/transaction/${order.tx_id}` : '',
    order.usdt_verified ? `查鏈結果：${usdtVerifyLabel(order.usdt_verified)}${order.usdt_verify_note ? '（' + order.usdt_verify_note + '）' : ''}` : '',
    `購買者：${order.email}`,
    order.udid ? `UDID：${order.udid}` : '',
    order.sign_tool ? `簽名工具：${signToolLabel(order.sign_tool)}` : '',
    `狀態：${order.status}`,
    adminLink(env) ? `後台：${adminLink(env)}` : '',
  ];
}

// ------------------------------------------------------- member pricing
async function memberInfo(env, user, settings, now) {
  let spent = 0;
  if (user?.uid) {
    const row = await env.DB.prepare(
      `SELECT COALESCE(SUM(total_twd), 0) AS spent FROM orders
        WHERE user_uid = ?
          AND status IN ('paid','procuring','delivered','paid_out_of_stock')
        /*member-spent*/`
    ).bind(user.uid).first();
    spent = Number(row?.spent || 0);
  }
  const tiers = settings.memberTiers;
  let tier = tiers[0];
  let next = null;
  for (const t of tiers) {
    if (spent >= t.thresholdTwd) tier = t;
    else if (!next) next = t;
  }
  const enabled = settings.memberEnabled !== false;
  return {
    spentTwd: spent,
    tierName: tier.name,
    rate: enabled ? tier.rate : 1,
    nextTier: next ? next.name : null,
    nextThresholdTwd: next ? next.thresholdTwd : null,
  };
}

function normalizeItemsInput(body) {
  let raw = Array.isArray(body.items) ? body.items : null;
  if (!raw && body.productId) raw = [{ productId: body.productId, qty: body.qty || 1 }];
  if (!raw || !raw.length) return null;
  const merged = new Map();
  for (const entry of raw) {
    const productId = String(entry?.productId || '').trim();
    const qty = Math.floor(Number(entry?.qty ?? 1));
    if (!productId || !Number.isFinite(qty) || qty < 1 || qty > 50) return null;
    merged.set(productId, (merged.get(productId) || 0) + qty);
  }
  const items = [...merged.entries()].map(([productId, qty]) => ({ productId, qty }));
  if (items.reduce((n, i) => n + i.qty, 0) > 50) return null;
  return items;
}

// Price a cart: member discount first, then coupon on the discounted base
// (restricted coupons only count their eligible lines, member rate applied
// proportionally). Total never drops below NT$1.
async function priceCart(env, user, itemsInput, couponCode, now) {
  const settings = await getSettings(env, now);
  const lines = [];
  for (const item of itemsInput) {
    const product = await env.DB.prepare(
      'SELECT * FROM products WHERE id = ?'
    ).bind(item.productId).first();
    if (!product || product.active !== 1 || product.price_twd <= 0) {
      return { error: json({ error: 'product_not_available',
        message: '有商品已下架或不存在，請重新整理購物車。' }, 404) };
    }
    const unitPrice = effectivePrice(product, now);
    lines.push({ product, qty: item.qty, unitPrice, lineTotal: unitPrice * item.qty });
  }
  const subtotal = lines.reduce((n, l) => n + l.lineTotal, 0);
  const v11 = await hasV11(env, now);
  const member = await memberInfo(env, user, settings, now);
  if (!v11) member.rate = 1; // discounts need the v11 columns to persist
  const memberDiscount = Math.floor(subtotal * (1 - member.rate));

  let coupon = null;
  let couponDiscount = 0;
  const code = String(couponCode || '').trim().toUpperCase();
  if (code) {
    const fail = (message) => ({ error: json({ error: 'coupon_invalid', message }, 400) });
    if (!v11) return { error: migrationRequired('優惠碼') };
    const row = await env.DB.prepare(
      'SELECT * FROM coupons WHERE code = ? /*coupon-by-code*/').bind(code).first();
    if (!row || row.active !== 1) return fail('優惠碼不存在或已停用。');
    if (row.expires_at && row.expires_at < now) return fail('優惠碼已過期。');
    if (subtotal < (row.min_spend_twd || 0)) {
      return fail(`此優惠碼需消費滿 NT$${row.min_spend_twd}。`);
    }
    if (row.max_uses !== null && row.max_uses !== undefined
        && row.used_count >= row.max_uses) return fail('優惠碼已達使用上限。');
    let productIds = [];
    try { productIds = JSON.parse(row.product_ids || '[]'); } catch { productIds = []; }
    const eligible = productIds.length
      ? lines.filter((l) => productIds.includes(l.product.id))
          .reduce((n, l) => n + l.lineTotal, 0)
      : subtotal;
    if (eligible <= 0) return fail('此優惠碼不適用於購物車內的商品。');
    if (row.per_user_limit) {
      const used = await env.DB.prepare(
        `SELECT COUNT(*) AS c FROM coupon_redemptions
          WHERE coupon_id = ? AND user_uid = ? AND returned = 0
          /*coupon-user-count*/`
      ).bind(row.id, user.uid).first();
      if ((used?.c ?? 0) >= row.per_user_limit) return fail('你已達此優惠碼的每人使用上限。');
    }
    const base = Math.floor(eligible * member.rate);
    couponDiscount = row.type === 'percent'
      ? Math.floor(base * row.value / 100)
      : Math.min(row.value, base);
    couponDiscount = Math.max(0, Math.min(couponDiscount,
      subtotal - memberDiscount - 1));
    coupon = { id: row.id, code: row.code, type: row.type, value: row.value };
  }
  const total = Math.max(1, subtotal - memberDiscount - couponDiscount);
  return { lines, subtotal, member, memberDiscount, coupon, couponDiscount, total, settings };
}

function quoteView(priced) {
  return {
    subtotalTwd: priced.subtotal,
    memberDiscountTwd: priced.memberDiscount,
    couponDiscountTwd: priced.couponDiscount,
    totalTwd: priced.total,
    member: priced.member,
    coupon: priced.coupon
      ? { code: priced.coupon.code, valid: true, message: '優惠碼已套用。' }
      : null,
    items: priced.lines.map((l) => ({
      productId: l.product.id, productName: l.product.name,
      variantLabel: l.product.variant_label, qty: l.qty,
      unitPriceTwd: l.unitPrice, lineTotalTwd: l.lineTotal,
      fulfillment: isMadeToOrder(l.product) ? 'made_to_order' : 'stock',
    })),
  };
}

// Give a coupon use back (reject / expire / failed payment), once.
async function returnCouponForOrder(env, orderId, now) {
  if (!(await hasV11(env, now))) return;
  const redemption = await env.DB.prepare(
    'SELECT id, coupon_id, returned FROM coupon_redemptions WHERE order_id = ? /*coupon-redemption*/'
  ).bind(orderId).first();
  if (!redemption || redemption.returned) return;
  const res = await env.DB.prepare(
    'UPDATE coupon_redemptions SET returned = 1 WHERE id = ? AND returned = 0 /*coupon-return*/'
  ).bind(redemption.id).run();
  if ((res.meta?.changes ?? 0) === 1) {
    await env.DB.prepare(
      `UPDATE coupons SET used_count = MAX(0, used_count - 1) WHERE id = ?
       /*coupon-decrement*/`
    ).bind(redemption.coupon_id).run();
  }
}

// Low-stock warning: overview always shows it; notification at most once
// per product per Taipei day while below threshold, reset when restocked.
async function checkLowStock(env, productIds, now) {
  if (!(await hasV11(env, now))) return;
  try {
    const settings = await getSettings(env, now);
    const threshold = Number(settings.lowStockThreshold ?? 5);
    const today = new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    for (const productId of [...new Set(productIds)]) {
      const product = await env.DB.prepare(
        'SELECT id, name, variant_label, active, fulfillment FROM products WHERE id = ?'
      ).bind(productId).first();
      if (!product || product.active !== 1 || isMadeToOrder(product)) continue;
      const notDisabled = await notDisabledSql(env, now);
      const stock = await env.DB.prepare(
        `SELECT COUNT(*) AS c FROM inventory_items
          WHERE product_id = ?
            AND (status = 'available' OR (status = 'reserved' AND reserved_until < ?))${notDisabled}`
      ).bind(productId, now).first();
      const available = stock?.c ?? 0;
      const key = `lowstock_notified:${productId}`;
      const marker = await env.DB.prepare(
        'SELECT value FROM settings WHERE key = ? /*setting-get*/').bind(key).first();
      if (available > threshold) {
        if (marker) {
          await env.DB.prepare('DELETE FROM settings WHERE key = ? /*setting-delete*/')
            .bind(key).run();
        }
        continue;
      }
      let lastDay = null;
      try { lastDay = marker ? JSON.parse(marker.value) : null; } catch { lastDay = null; }
      if (lastDay === today) continue;
      const sent = await notifyAdmin(env, '⚠️ RM STUDIO 庫存低量提醒', [
        `商品：${product.name}・${product.variant_label}`,
        `可用庫存：${available}（門檻 ${threshold}）`,
        adminLink(env) ? `後台：${adminLink(env)}` : '',
      ]);
      // Only mark as notified after a channel actually delivered, so
      // configuring Telegram later the same day still gets the alert.
      if (sent.telegram || sent.email) await setSetting(env, key, today, now);
    }
  } catch { /* never break the main flow */ }
}

// ------------------------------------------------------------------ orders

function validEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

async function reserveOneItem(env, productId, orderId, reservedUntil, now) {
  const notDisabled = await notDisabledSql(env, now);
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = await env.DB.prepare(
      `SELECT id FROM inventory_items
        WHERE product_id = ?
          AND (status = 'available' OR (status = 'reserved' AND reserved_until < ?))${notDisabled}
        ORDER BY created_at ASC LIMIT 1`
    ).bind(productId, now).first();
    if (!candidate) return null;
    const res = await env.DB.prepare(
      `UPDATE inventory_items
          SET status = 'reserved', reserved_order_id = ?, reserved_until = ?
        WHERE id = ?
          AND (status = 'available' OR (status = 'reserved' AND reserved_until < ?))`
    ).bind(orderId, reservedUntil, candidate.id, now).run();
    if ((res.meta?.changes ?? 0) === 1) return candidate.id;
    // Lost a race for that item; try the next one.
  }
  return null;
}

// 黑名單：email（不分大小寫）或 uid 命中即擋下單。Migration 未跑時放行。
async function isBlacklisted(env, user, now) {
  if (!(await hasV13(env, now))) return false;
  try {
    const row = await env.DB.prepare(
      `SELECT id FROM blacklist
        WHERE lower(email) = lower(?) OR (user_uid IS NOT NULL AND user_uid = ?)
        LIMIT 1 /*blacklist-check*/`
    ).bind(user.email, user.uid).first();
    return Boolean(row);
  } catch { return false; }
}

// 缺貨登記到貨通知：商品可用庫存 > 0 時寄 Email 給未通知的登記人，
// 寄成功才標記 notified_at（失敗保留，之後補貨/排程再重試）。
// 注意：Resend 未綁自有網域時寄給客人會失敗，屬已知限制，程式照常。
async function notifyStockAlerts(env, productIds, now) {
  if (!(await hasV13(env, now))) return { notified: 0 };
  let notified = 0;
  try {
    for (const productId of [...new Set(productIds)]) {
      const product = await env.DB.prepare(
        'SELECT * FROM products WHERE id = ?').bind(productId).first();
      if (!product || isMadeToOrder(product)) continue;
      const notDisabled = await notDisabledSql(env, now);
      const stock = await env.DB.prepare(
        `SELECT COUNT(*) AS c FROM inventory_items
          WHERE product_id = ?
            AND (status = 'available' OR (status = 'reserved' AND reserved_until < ?))${notDisabled}`
      ).bind(productId, now).first();
      if ((stock?.c ?? 0) <= 0) continue;
      const { results: alerts } = await env.DB.prepare(
        `SELECT id, email FROM stock_alerts
          WHERE product_id = ? AND notified_at IS NULL /*stock-alerts-pending*/`
      ).bind(productId).all();
      const store = (env.STORE_URL || '').replace(/\/?$/, '/');
      for (const alert of alerts) {
        const sent = await sendEmail(env, alert.email,
          `RM STUDIO 到貨通知：${product.name}・${product.variant_label}`,
          [
            '你好，你登記的商品已經補貨了。',
            `商品：${product.name}・${product.variant_label}`,
            `售價：NT$${effectivePrice(product, now)}`,
            store ? `商店：${store}` : '',
            '庫存有限，售完為止。',
          ].filter(Boolean).join('\n'));
        if (sent) {
          await env.DB.prepare(
            'UPDATE stock_alerts SET notified_at = ? WHERE id = ? /*stock-alert-notified*/'
          ).bind(now, alert.id).run();
          notified++;
        }
      }
    }
  } catch { /* never break inventory import / scheduling */ }
  return { notified };
}

async function handleStockAlert(env, request, now) {
  const { user, error } = await requireUser(env, request, now);
  if (error) return error;
  if (!(await hasV13(env, now))) return migrationRequiredV13('到貨通知登記');
  const body = await request.json().catch(() => ({}));
  const productId = String(body.productId || '').trim();
  const product = productId
    ? await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first()
    : null;
  if (!product || product.active !== 1) {
    return json({ error: 'product_not_found', message: '商品不存在或已下架。' }, 404);
  }
  if (isMadeToOrder(product)) {
    return json({ error: 'made_to_order_product',
      message: '此商品由客服處理交付，不需登記到貨通知。' }, 400);
  }
  // Email always from the verified token; same product+email dedupes via
  // UNIQUE(product_id, email) and re-registering resets notified_at.
  const existing = await env.DB.prepare(
    'SELECT id, notified_at FROM stock_alerts WHERE product_id = ? AND email = ? /*stock-alert-one*/'
  ).bind(productId, user.email).first();
  if (existing && !existing.notified_at) {
    return json({ ok: true, duplicate: true, productId, email: user.email });
  }
  if (existing) {
    await env.DB.prepare(
      `UPDATE stock_alerts SET notified_at = NULL, user_uid = ?, created_at = ?
        WHERE id = ? /*stock-alert-reset*/`
    ).bind(user.uid, now, existing.id).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO stock_alerts (id, product_id, email, user_uid, created_at, notified_at)
       VALUES (?, ?, ?, ?, ?, NULL) /*stock-alert-insert*/`
    ).bind(crypto.randomUUID(), productId, user.email, user.uid, now).run();
  }
  return json({ ok: true, duplicate: false, productId, email: user.email }, 201);
}


// ------------------------------------------------------- 兌換碼
// 私下付款後 Chang 在後台產生兌換碼給客人，客人在商店兌換拿商品。
// 碼格式 RM-XXXX-XXXX-XXXX（去混淆字元），DB 只存 SHA-256 hash，
// 明碼只在產生當下回傳一次。核銷原子 UPDATE 防並發重複兌換；
// 現貨不足不核銷（碼保留）；失敗次數限流防猜碼。
export const REDEEM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const MAX_REDEEM_FAILURES_PER_HOUR = 10;
export function generateRedemptionCode() {
  const chars = [];
  while (chars.length < 12) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b >= 248) continue; // rejection sampling: 248 = 31*8, 無偏差
      chars.push(REDEEM_CODE_ALPHABET[b % REDEEM_CODE_ALPHABET.length]);
      if (chars.length === 12) break;
    }
  }
  const raw = chars.join('');
  return `RM-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}
// 正規化客人輸入：大小寫/空白/連字號皆可省略，回 canonical 或 null。
export function normalizeRedemptionCode(value) {
  const compact = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const m = compact.match(/^RM([A-Z0-9]{12})$/);
  if (!m) return null;
  if ([...m[1]].some((c) => !REDEEM_CODE_ALPHABET.includes(c))) return null;
  return `RM-${m[1].slice(0, 4)}-${m[1].slice(4, 8)}-${m[1].slice(8, 12)}`;
}
const v19Cache = new WeakMap();
async function hasV19(env, now = Date.now()) {
  const cached = v19Cache.get(env.DB);
  if (cached && cached.expiresAt > now) return cached.value;
  let value = false;
  try {
    await env.DB.prepare('SELECT id FROM redemption_codes LIMIT 1 /*v19-probe*/').first();
    value = true;
  } catch { value = false; }
  v19Cache.set(env.DB, { value, expiresAt: now + 60 * 1000 });
  return value;
}
function migrationRequiredV19(what) {
  return json({ error: 'migration_required',
    message: `${what}需先執行 migration-v19-redemption-codes.sql。` }, 503);
}

// ------------------------------------------- v21 Telegram 星星付款
// migration-v21-telegram-stars.sql adds orders.stars_amount /
// stars_charge_id / stars_invoice_url + 'stars' in the payment_method
// CHECK. Probe (cached 60s): before the migration (or without a bot token /
// PUBLIC_API_BASE for the webhook) Stars checkout is refused with a clear
// Chinese error and no order/reservation is created; other payment
// methods keep working. /api/products exposes starsEnabled for the UI.
const v21Cache = new WeakMap();
async function hasV21(env, now = Date.now()) {
  const cached = v21Cache.get(env.DB);
  if (cached && cached.expiresAt > now) return cached.value;
  let value = false;
  try {
    await env.DB.prepare(
      'SELECT stars_amount FROM orders LIMIT 1 /*v21-probe*/').first();
    value = true;
  } catch { value = false; }
  v21Cache.set(env.DB, { value, expiresAt: now + 60 * 1000 });
  return value;
}
async function starsEnabled(env, now = Date.now()) {
  return Boolean(env.TELEGRAM_BOT_TOKEN && env.PUBLIC_API_BASE
    && await hasV21(env, now));
}
const TELEGRAM_ALLOWED_UPDATES = ['callback_query', 'pre_checkout_query', 'message'];
const STARS_WEBHOOK_SETTING_KEY = 'telegram_stars_webhook_v21';
// Make sure the bot webhook receives pre_checkout_query / message updates
// (the old registration only asked for callback_query). Runs once, guarded
// by a settings flag; failure never blocks checkout but is never silent:
// it notifies the admin so the registration can be fixed by hand.
async function ensureStarsWebhook(env, now) {
  try {
    const marker = await env.DB.prepare(
      'SELECT value FROM settings WHERE key = ? /*setting-get*/')
      .bind(STARS_WEBHOOK_SETTING_KEY).first();
    if (marker) return true;
    const base = String(env.PUBLIC_API_BASE || '').replace(/\/$/, '');
    if (!base || !env.TELEGRAM_BOT_TOKEN) return false;
    const data = await telegramApi(env, 'setWebhook', {
      url: `${base}/api/telegram/webhook`,
      secret_token: await telegramWebhookSecret(env),
      allowed_updates: TELEGRAM_ALLOWED_UPDATES,
    });
    if (data && data.ok) {
      await setSetting(env, STARS_WEBHOOK_SETTING_KEY, true, now);
      return true;
    }
    console.error('stars_webhook_register_failed', data?.description || 'no response');
    await notifyAdmin(env, '⚠️ RM STUDIO Telegram 星星 webhook 註冊失敗', [
      '客人已建立星星訂單，但 bot webhook 自動註冊失敗，付款通知可能收不到。',
      `原因：${data?.description || '連不上 Telegram'}`,
      '請到後台按「啟用 Telegram 按鈕」重新註冊，或檢查 PUBLIC_API_BASE。',
      adminLink(env) ? `後台：${adminLink(env)}` : '',
    ]);
    return false;
  } catch (err) {
    console.error('stars_webhook_register_failed', err?.message || err);
    return false;
  }
}
async function redeemFailureCount(env, user, now) {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM redemption_attempts
      WHERE user_uid = ? AND created_at > ? /*redeem-failure-count*/`
  ).bind(user.uid, now - 60 * 60 * 1000).first();
  return row?.c ?? 0;
}
async function recordRedeemFailure(env, user, now) {
  try {
    await env.DB.prepare(
      `INSERT INTO redemption_attempts (id, user_uid, email, created_at)
       VALUES (?, ?, ?, ?) /*redeem-attempt-insert*/`
    ).bind(crypto.randomUUID(), user.uid, user.email, now).run();
  } catch { /* 限流紀錄失敗不擋主流程 */ }
}
// 查碼 + 狀態檢查。失敗（格式錯/不存在/已用/停用/過期）記失敗次數。
async function lookupRedemptionCode(env, user, rawCode, now) {
  if ((await redeemFailureCount(env, user, now)) >= MAX_REDEEM_FAILURES_PER_HOUR) {
    return { error: json({ error: 'redeem_rate_limited',
      message: '兌換失敗次數太多，請一小時後再試，或聯絡客服協助。' }, 429) };
  }
  const fail = async (error, message, status = 400) => {
    await recordRedeemFailure(env, user, now);
    return { error: json({ error, message }, status) };
  };
  const code = normalizeRedemptionCode(rawCode);
  if (!code) return fail('invalid_redeem_code', '兌換碼格式不正確，請確認後再輸入（格式如 RM-XXXX-XXXX-XXXX）。');
  const row = await env.DB.prepare(
    'SELECT * FROM redemption_codes WHERE code_hash = ? /*redeem-by-hash*/'
  ).bind(await sha256Hex(code)).first();
  if (!row) return fail('redeem_code_not_found', '兌換碼不存在，請確認是否輸入正確。', 404);
  if (row.status === 'used') return fail('redeem_code_used', '此兌換碼已被使用，無法再次兌換。', 409);
  if (row.status === 'disabled') return fail('redeem_code_disabled', '此兌換碼已被停用，如有疑問請聯絡客服。', 409);
  if (row.expires_at && row.expires_at < now) {
    return fail('redeem_code_expired', '此兌換碼已過期，如有疑問請聯絡客服。', 409);
  }
  const product = await env.DB.prepare(
    'SELECT * FROM products WHERE id = ?').bind(row.product_id).first();
  if (!product) return fail('redeem_product_missing', '兌換商品不存在，請聯絡客服協助。', 404);
  return { code, row, product };
}
function redeemProductView(product) {
  return {
    productId: product.id, productName: product.name,
    variantLabel: product.variant_label || '',
    fulfillment: isMadeToOrder(product) ? 'made_to_order' : 'stock',
    isCert: isCertProductId(product.id),
  };
}
async function redeemGate(env, request, now) {
  const { user, error } = await requireUser(env, request, now);
  if (error) return { error };
  if (!(await hasV19(env, now))) return { error: migrationRequiredV19('兌換碼') };
  if (!user.emailVerified) {
    return { error: json({ error: 'email_not_verified',
      message: '兌換前請先驗證 Email：請至信箱點擊驗證信連結（Google 登入免驗證），驗證後重新登入再兌換。' }, 403) };
  }
  if (await isBlacklisted(env, user, now)) {
    return { error: json({ error: 'blacklisted',
      message: '此帳號已被限制下單，如有疑問請聯絡客服。' }, 403) };
  }
  return { user };
}
async function handleRedeemPreview(env, request, now) {
  const { user, error } = await redeemGate(env, request, now);
  if (error) return error;
  const body = await request.json().catch(() => ({}));
  const found = await lookupRedemptionCode(env, user, body.code, now);
  if (found.error) return found.error;
  return json({ ok: true, ...redeemProductView(found.product),
    expiresAt: found.row.expires_at ?? null });
}
async function handleRedeem(env, request, now) {
  const { user, error } = await redeemGate(env, request, now);
  if (error) return error;
  const body = await request.json().catch(() => ({}));
  const found = await lookupRedemptionCode(env, user, body.code, now);
  if (found.error) return found.error;
  const { row, product } = found;
  const hasCert = isCertProductId(product.id);
  const udid = hasCert ? normalizeUdid(body.udid) : null;
  if (hasCert && !udid) {
    return json({ error: 'invalid_udid',
      message: '證書兌換需要填寫正確的 UDID：請按「自動取得 UDID」安裝描述檔自動填入，或手動貼上（格式如 00008110-001A2B3C4D5E6F70）。UDID 填錯生成後不退，請確認是這台裝置的 UDID。' }, 400);
  }
  const signTool = hasCert ? normalizeSignTool(body.signTool) : null;
  if (hasCert && !signTool) {
    return json({ error: 'invalid_sign_tool',
      message: '證書兌換請選擇簽名工具：全能簽／萬能簽／GBox／RM 簽／只要證書檔案。' }, 400);
  }
  await expireReservations(env, now);
  const orderId = crypto.randomUUID();
  const madeToOrder = isMadeToOrder(product);
  // 現貨先保留：不足直接失敗、不核銷，碼保留可之後再兌換。
  let inventoryItemId = null;
  if (!madeToOrder) {
    inventoryItemId = await reserveOneItem(
      env, product.id, orderId, now + 30 * 60 * 1000, now);
    if (!inventoryItemId) {
      return json({ error: 'out_of_stock',
        message: `「${product.name}・${product.variant_label}」目前庫存不足，兌換碼尚未核銷，請稍後再試或聯絡客服。` }, 409);
    }
  }
  const releaseStock = async () => {
    if (!inventoryItemId) return;
    await env.DB.prepare(
      `UPDATE inventory_items
          SET status = 'available', reserved_order_id = NULL, reserved_until = NULL
        WHERE id = ? AND reserved_order_id = ?`
    ).bind(inventoryItemId, orderId).run();
  };
  // 原子核銷：並發同碼只有一筆成功。
  const claim = await env.DB.prepare(
    `UPDATE redemption_codes
        SET status = 'used', used_at = ?, used_by_uid = ?, used_by_email = ?,
            order_id = ?
      WHERE id = ? AND status = 'unused'
        AND (expires_at IS NULL OR expires_at >= ?) /*redeem-claim*/`
  ).bind(now, user.uid, user.email, orderId, row.id, now).run();
  if ((claim.meta?.changes ?? 0) !== 1) {
    await releaseStock();
    await recordRedeemFailure(env, user, now);
    return json({ error: 'redeem_code_used',
      message: '此兌換碼已被使用，無法再次兌換。' }, 409);
  }
  const unclaim = async () => {
    await env.DB.prepare(
      `UPDATE redemption_codes
          SET status = 'unused', used_at = NULL, used_by_uid = NULL,
              used_by_email = NULL, order_id = NULL
        WHERE id = ? AND order_id = ? /*redeem-unclaim*/`
    ).bind(row.id, orderId).run();
  };
  const order = {
    id: orderId, product_id: product.id, email: user.email, contact: '',
    payment_method: 'redeem', amount_twd: 0, fee_twd: 0, total_twd: 0,
    status: 'pending', user_uid: user.uid,
    merchant_order_no: ('RM' + now.toString(36) + randomTokenHex(4)).toUpperCase().slice(0, 30),
    udid, sign_tool: signTool, created_at: now, expires_at: now + 30 * 60 * 1000,
  };
  const orderToken = randomTokenHex(24);
  order.order_token_hash = await sha256Hex(orderToken);
  try {
    await env.DB.prepare(
      `INSERT INTO orders
         (id, product_id, email, contact, payment_method, amount_twd, fee_twd,
          total_twd, status, merchant_order_no, created_at, expires_at, order_token_hash,
          user_uid, subtotal_twd, member_discount_twd, coupon_discount_twd, coupon_code,
          udid, sign_tool, redeem_code_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       /*redeem-order-insert*/`
    ).bind(order.id, order.product_id, order.email, order.contact, order.payment_method,
      0, 0, 0, order.status, order.merchant_order_no, order.created_at,
      order.expires_at, order.order_token_hash, order.user_uid, 0, 0, 0, null,
      order.udid, order.sign_tool, row.id).run();
    const itemId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO order_items
         (id, order_id, product_id, qty, unit_price_twd, fulfillment, status,
          inventory_item_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) /*order-item-insert*/`
    ).bind(itemId, orderId, product.id, 1, 0,
      madeToOrder ? 'made_to_order' : 'stock',
      madeToOrder ? 'pending' : 'reserved', inventoryItemId, now).run();
  } catch (err) {
    await unclaim();
    await releaseStock();
    await env.DB.prepare('DELETE FROM order_items WHERE order_id = ? /*order-items-delete*/')
      .bind(orderId).run().catch(() => {});
    await env.DB.prepare('DELETE FROM orders WHERE id = ? /*order-delete*/')
      .bind(orderId).run().catch(() => {});
    throw err;
  }
  // 走既有已付款交付：現貨自動發號、Disney+/證書客服處理中。
  const delivery = await deliverPaidOrder(env, order, now);
  const fresh = await env.DB.prepare('SELECT status FROM orders WHERE id = ?')
    .bind(orderId).first();
  const status = fresh?.status || delivery.status || order.status;
  await notifyAdmin(env, '🎟️ RM STUDIO 兌換碼已兌換', [
    `訂單：${order.merchant_order_no}`,
    `商品：${product.name}・${product.variant_label}`,
    row.note ? `兌換碼備註：${row.note}` : '',
    `顧客：${user.email}`,
    order.udid ? `UDID：${order.udid}` : '',
    order.sign_tool ? `簽名工具：${signToolLabel(order.sign_tool)}` : '',
    `狀態：${status}${madeToOrder ? '（客服處理中，請至後台交付）' : ''}`,
    adminLink(env) ? `後台：${adminLink(env)}` : '',
  ]);
  return json({
    ok: true,
    order: {
      id: orderId, merchantOrderNo: order.merchant_order_no,
      ...redeemProductView(product), paymentMethod: 'redeem',
      totalTwd: 0, status, udid: order.udid,
      signTool: order.sign_tool, signToolLabel: signToolLabel(order.sign_tool),
    },
    delivered: status === 'delivered',
    procuring: status === 'procuring',
  }, 201);
}

async function createOrder(env, body, now, user) {
  const email = user.email; // always from the verified Firebase ID token
  const contact = String(body.contact || '').trim().slice(0, 200);
  const paymentMethod = String(body.paymentMethod || '');
  const itemsInput = normalizeItemsInput(body);
  if (!itemsInput) return json({ error: 'missing_product', message: '購物車是空的或數量不正確。' }, 400);
  if (!validEmail(email)) return json({ error: 'invalid_email' }, 400);
  if (!PAYMENT_METHODS.has(paymentMethod)) return json({ error: 'invalid_payment_method' }, 400);
  if (await isBlacklisted(env, user, now)) {
    return json({ error: 'blacklisted',
      message: '此帳號已被限制下單，如有疑問請聯絡客服。' }, 403);
  }

  if (!user.emailVerified) {
    return json({ error: 'email_not_verified',
      message: '下單前請先驗證 Email：請至信箱點擊驗證信連結（Google 登入免驗證），驗證後重新登入再下單。' }, 403);
  }
  await expireReservations(env, now);
  // Anti-abuse: cap simultaneously open (unpaid / awaiting confirmation)
  // orders and hourly order rate per account, so free accounts cannot
  // reserve the whole stock or flood notifications.
  const openRow = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM orders
      WHERE user_uid = ? AND status IN ('pending','awaiting_confirmation')
      /*order-open-count*/`).bind(user.uid).first();
  if ((openRow?.c ?? 0) >= MAX_OPEN_ORDERS_PER_USER) {
    return json({ error: 'too_many_open_orders',
      message: `你同時有 ${MAX_OPEN_ORDERS_PER_USER} 筆未付款／待確認訂單，請先完成付款回報或等訂單逾期後再下單。` }, 429);
  }
  const hourRow = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM orders
      WHERE user_uid = ? AND created_at > ? /*order-hour-count*/`)
    .bind(user.uid, now - 60 * 60 * 1000).first();
  if ((hourRow?.c ?? 0) >= MAX_ORDERS_PER_USER_PER_HOUR) {
    return json({ error: 'order_rate_limited',
      message: '下單太頻繁，請一小時後再試，或聯絡客服協助。' }, 429);
  }
  const v11 = await hasV11(env, now);
  const totalUnits = itemsInput.reduce((n, i) => n + i.qty, 0);
  if (!v11 && (itemsInput.length > 1 || totalUnits > 1)) {
    return migrationRequired('購物車多品項下單');
  }

  const priced = await priceCart(env, user, itemsInput, body.couponCode, now);
  if (priced.error) return priced.error;

  // 證書品項必填 UDID（綁裝置生成，填錯生成後不退）；非證書訂單不存 UDID。
  const hasCert = priced.lines.some((l) => isCertProductId(l.product.id));
  const udid = hasCert ? normalizeUdid(body.udid) : null;
  if (hasCert && !udid) {
    return json({ error: 'invalid_udid',
      message: '證書訂單需要填寫正確的 UDID：請按「自動取得 UDID」安裝描述檔自動填入，或手動貼上（格式如 00008110-001A2B3C4D5E6F70）。UDID 填錯生成後不退，請確認是這台裝置的 UDID。' }, 400);
  }
  // 證書訂單必選簽名工具；非證書訂單不存。證書（含混買）僅接受銀行匯款
  // 或 USDT (TRC20)，不接受 Apple 點數。
  const signTool = hasCert ? normalizeSignTool(body.signTool) : null;
  if (hasCert && !signTool) {
    return json({ error: 'invalid_sign_tool',
      message: '證書訂單請選擇簽名工具：全能簽／萬能簽／GBox／RM 簽／只要證書檔案。' }, 400);
  }
  if (hasCert && paymentMethod === 'apple') {
    return json({ error: 'cert_bank_only',
      message: '證書商品僅接受銀行匯款或 USDT (TRC20)，不接受 Apple 點數付款，請改選銀行匯款或 USDT。' }, 400);
  }
  // USDT：匯率/地址取 settings，下單當下鎖定進訂單。
  const usdtRate = paymentMethod === 'usdt' ? priced.settings.usdtRate : null;
  const usdtAmount = paymentMethod === 'usdt'
    ? usdtAmountFor(priced.total, usdtRate) : null;
  const usdtAddress = paymentMethod === 'usdt' ? priced.settings.usdtAddress : null;

  const reserveMinutes = Number(env.RESERVE_MINUTES || DEFAULT_RESERVE_MINUTES);
  const expiresAt = now + reserveMinutes * 60 * 1000;
  const orderId = crypto.randomUUID();

  // Telegram 星星：資格與設定驗證、invoice link 建立都在保留庫存之前；
  // 任一步失敗都不建單、不保留庫存。僅開放 CPM2 成品號（標準版／推薦版）
  // 全品項訂單，混買其他商品一律拒絕。
  let starsAmount = null;
  let starsInvoiceUrl = null;
  if (paymentMethod === 'stars') {
    if (!priced.lines.every((l) => STARS_PRODUCT_IDS.has(l.product.id))) {
      return json({ error: 'stars_cpm2_only',
        message: 'Telegram 星星目前僅開放 CPM2 成品號（標準版／推薦版）使用，此訂單含其他商品，請移除其他商品，或改用銀行匯款／Apple 點數／USDT 付款。' }, 400);
    }
    if (!(await hasV21(env, now))) {
      return json({ error: 'stars_not_available',
        message: 'Telegram 星星付款尚未啟用（需先執行 migration-v21-telegram-stars.sql），請改用其他付款方式。' }, 503);
    }
    if (!env.TELEGRAM_BOT_TOKEN) {
      return json({ error: 'stars_not_available',
        message: 'Telegram 星星付款尚未啟用（商店尚未設定 Telegram bot），請改用其他付款方式。' }, 503);
    }
    if (!env.PUBLIC_API_BASE) {
      return json({ error: 'stars_not_available',
        message: 'Telegram 星星付款尚未啟用（商店尚未設定 PUBLIC_API_BASE），請改用其他付款方式。' }, 503);
    }
    starsAmount = starsAmountFor(priced.total);
    const invoice = await telegramApi(env, 'createInvoiceLink', {
      title: 'RM STUDIO CPM2 成品號',
      description: `訂單金額 NT$${priced.total}，應付 ${starsAmount} 顆 Telegram 星星。付款完成後系統自動發號，請回商店訂單頁查看。`,
      payload: orderId,
      currency: 'XTR',
      prices: [{ label: 'CPM2 成品號', amount: starsAmount }],
    });
    if (!invoice || !invoice.ok || typeof invoice.result !== 'string'
        || !invoice.result) {
      return json({ error: 'stars_invoice_failed',
        message: 'Telegram 星星付款連結建立失敗，尚未建立訂單、未保留庫存，請稍後再試或改用其他付款方式。' }, 502);
    }
    starsInvoiceUrl = invoice.result;
  }

  // Reserve every stock unit up front; roll all back if any line is short.
  const reservations = []; // {line, itemId}
  for (const line of priced.lines) {
    if (isMadeToOrder(line.product)) continue;
    for (let i = 0; i < line.qty; i++) {
      const itemId = await reserveOneItem(env, line.product.id, orderId, expiresAt, now);
      if (!itemId) {
        for (const r of reservations) {
          await env.DB.prepare(
            `UPDATE inventory_items
                SET status = 'available', reserved_order_id = NULL, reserved_until = NULL
              WHERE id = ? AND reserved_order_id = ?`
          ).bind(r.itemId, orderId).run();
        }
        return json({ error: 'out_of_stock',
          message: `「${line.product.name}・${line.product.variant_label}」庫存不足，尚未付款。請調整數量或稍後再試。` }, 409);
      }
      reservations.push({ line, itemId });
    }
  }
  const releaseAll = async () => {
    for (const r of reservations) {
      await env.DB.prepare(
        `UPDATE inventory_items
            SET status = 'available', reserved_order_id = NULL, reserved_until = NULL
          WHERE id = ? AND reserved_order_id = ?`
      ).bind(r.itemId, orderId).run();
    }
  };

  const firstProduct = priced.lines[0].product;
  const order = {
    id: orderId,
    product_id: firstProduct.id,
    email,
    contact,
    payment_method: paymentMethod,
    amount_twd: priced.subtotal,
    fee_twd: 0,
    total_twd: priced.total,
    status: 'pending',
    user_uid: user.uid,
    merchant_order_no: ('RM' + now.toString(36) + randomTokenHex(4)).toUpperCase().slice(0, 30),
    udid,
    sign_tool: signTool,
    usdt_rate: usdtRate,
    usdt_amount: usdtAmount,
    usdt_address: usdtAddress,
    stars_amount: starsAmount,
    stars_invoice_url: starsInvoiceUrl,
    stars_charge_id: null,
    tx_id: null,
    created_at: now,
    expires_at: expiresAt,
  };
  const orderToken = randomTokenHex(24);
  order.order_token_hash = await sha256Hex(orderToken);
  try {
    if (v11 && await hasV21(env, now)) {
      await env.DB.prepare(
        `INSERT INTO orders
           (id, product_id, email, contact, payment_method, amount_twd, fee_twd,
            total_twd, status, merchant_order_no, created_at, expires_at, order_token_hash,
            user_uid, subtotal_twd, member_discount_twd, coupon_discount_twd, coupon_code, udid, sign_tool,
            usdt_rate, usdt_amount, usdt_address, stars_amount, stars_invoice_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         /*order-insert-v21*/`
      ).bind(order.id, order.product_id, order.email, order.contact, order.payment_method,
        order.amount_twd, order.fee_twd, order.total_twd, order.status,
        order.merchant_order_no, order.created_at, order.expires_at,
        order.order_token_hash, order.user_uid, priced.subtotal,
        priced.memberDiscount, priced.couponDiscount,
        priced.coupon ? priced.coupon.code : null, order.udid, order.sign_tool,
        order.usdt_rate, order.usdt_amount, order.usdt_address,
        order.stars_amount, order.stars_invoice_url).run();
    } else if (v11) {
      await env.DB.prepare(
        `INSERT INTO orders
           (id, product_id, email, contact, payment_method, amount_twd, fee_twd,
            total_twd, status, merchant_order_no, created_at, expires_at, order_token_hash,
            user_uid, subtotal_twd, member_discount_twd, coupon_discount_twd, coupon_code, udid, sign_tool,
            usdt_rate, usdt_amount, usdt_address)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         /*order-insert-v11*/`
      ).bind(order.id, order.product_id, order.email, order.contact, order.payment_method,
        order.amount_twd, order.fee_twd, order.total_twd, order.status,
        order.merchant_order_no, order.created_at, order.expires_at,
        order.order_token_hash, order.user_uid, priced.subtotal,
        priced.memberDiscount, priced.couponDiscount,
        priced.coupon ? priced.coupon.code : null, order.udid, order.sign_tool,
        order.usdt_rate, order.usdt_amount, order.usdt_address).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO orders
           (id, product_id, email, contact, payment_method, amount_twd, fee_twd,
            total_twd, status, merchant_order_no, created_at, expires_at, order_token_hash,
            user_uid, udid, sign_tool, usdt_rate, usdt_amount, usdt_address)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(order.id, order.product_id, order.email, order.contact, order.payment_method,
        order.amount_twd, order.fee_twd, order.total_twd, order.status,
        order.merchant_order_no, order.created_at, order.expires_at,
        order.order_token_hash, order.user_uid, order.udid, order.sign_tool,
        order.usdt_rate, order.usdt_amount, order.usdt_address).run();
    }
  } catch (err) {
    await releaseAll();
    throw err;
  }

  // One order_items row per unit (cart delivery is per unit).
  const orderItems = [];
  if (v11) {
    const reservedByProduct = new Map();
    for (const r of reservations) {
      if (!reservedByProduct.has(r.line.product.id)) reservedByProduct.set(r.line.product.id, []);
      reservedByProduct.get(r.line.product.id).push(r.itemId);
    }
    for (const line of priced.lines) {
      for (let i = 0; i < line.qty; i++) {
        const madeToOrder = isMadeToOrder(line.product);
        const item = {
          id: crypto.randomUUID(), order_id: orderId, product_id: line.product.id,
          qty: 1, unit_price_twd: line.unitPrice,
          fulfillment: madeToOrder ? 'made_to_order' : 'stock',
          status: madeToOrder ? 'pending' : 'reserved',
          inventory_item_id: madeToOrder
            ? null : (reservedByProduct.get(line.product.id) || []).shift() || null,
          created_at: now,
        };
        await env.DB.prepare(
          `INSERT INTO order_items
             (id, order_id, product_id, qty, unit_price_twd, fulfillment, status,
              inventory_item_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) /*order-item-insert*/`
        ).bind(item.id, item.order_id, item.product_id, item.qty, item.unit_price_twd,
          item.fulfillment, item.status, item.inventory_item_id, item.created_at).run();
        orderItems.push(item);
      }
    }
  }

  // Coupon: atomic total-use claim; per-user limit was checked in pricing.
  if (priced.coupon) {
    const claim = await env.DB.prepare(
      `UPDATE coupons SET used_count = used_count + 1
        WHERE id = ? AND active = 1
          AND (max_uses IS NULL OR used_count < max_uses)
        /*coupon-claim*/`
    ).bind(priced.coupon.id).run();
    if ((claim.meta?.changes ?? 0) !== 1) {
      await releaseAll();
      await env.DB.prepare('DELETE FROM order_items WHERE order_id = ? /*order-items-delete*/')
        .bind(orderId).run();
      await env.DB.prepare('DELETE FROM orders WHERE id = ? /*order-delete*/')
        .bind(orderId).run();
      return json({ error: 'coupon_invalid', message: '優惠碼已達使用上限，請移除後再下單。' }, 409);
    }
    await env.DB.prepare(
      `INSERT INTO coupon_redemptions
         (id, coupon_id, order_id, user_uid, email, returned, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?) /*coupon-redeem*/`
    ).bind(crypto.randomUUID(), priced.coupon.id, orderId, user.uid, email, now).run();
  }

  const anyMadeToOrder = priced.lines.some((l) => isMadeToOrder(l.product));
  const itemsText = priced.lines
    .map((l) => `${l.product.name}・${l.product.variant_label} ×${l.qty}`).join('、');
  const pi = paymentInstructionsFor(env, order);
  const payment = {
    mode: paymentMethod === 'stars' ? 'telegram_stars' : 'manual',
    method: paymentMethod,
    instructions: pi.instructions,
    ...(pi.usdt ? { usdt: pi.usdt } : {}),
    ...(pi.stars ? { stars: pi.stars } : {}),
    nextStep: paymentMethod === 'stars'
      ? `請點「開啟 Telegram 付款」按鈕，跳到 Telegram 支付 ${starsAmount} 顆星星；付完系統自動發號，不用上傳付款證明。付款後請回商店「我的訂單」或訂單查詢頁重新整理查看帳號資訊。星星退款將退回原 Telegram 帳號。`
      : (paymentMethod === 'bank'
      ? '匯款金額須與訂單金額完全一致，備註請填訂單編號；匯款後回訂單頁填寫匯款人姓名、末五碼、金額與時間，並上傳匯款成功明細截圖（須清楚顯示匯款人帳號、收款帳號與金額）。本店不接受代收代付／第三方匯款，金額不符或來源不明款項不予發貨，並將透過銀行退回原匯款帳戶。'
      : paymentMethod === 'usdt'
      ? '請用 TRC20 鏈轉帳應付 USDT 金額到收款地址（只收 TRC20，轉錯鏈無法找回），轉帳後回訂單頁填寫交易哈希（TxID）、金額與時間，並上傳轉帳成功截圖。客服查鏈確認到帳後交付。'
      : '請回訂單頁逐張手打 Apple 點數序號與面額，並上傳每張清楚顯示序號的照片（避免打錯），面額合計須達訂單金額。')
      + (paymentMethod === 'stars' ? '' : anyMadeToOrder
        ? '付款確認後由客服處理交付，請稍候客服通知（非即時交付），可至訂單查詢頁查看狀態。'
        : '客服確認收款後系統自動發號。'),
    orderToken,
  };

  if (paymentMethod === 'stars') await ensureStarsWebhook(env, now);
  await notifyAdmin(env, '🛒 RM STUDIO 新訂單', orderNotifyLines(env, order, itemsText));
  await checkLowStock(env, priced.lines.map((l) => l.product.id), now);

  return json({
    order: {
      id: order.id,
      productId: firstProduct.id,
      productName: firstProduct.name,
      variantLabel: firstProduct.variant_label,
      email,
      paymentMethod,
      amountTwd: priced.subtotal,
      subtotalTwd: priced.subtotal,
      memberDiscountTwd: priced.memberDiscount,
      couponDiscountTwd: priced.couponDiscount,
      couponCode: priced.coupon ? priced.coupon.code : null,
      feeTwd: 0,
      totalTwd: order.total_twd,
      status: order.status,
      merchantOrderNo: order.merchant_order_no,
      udid: order.udid,
      usdtRate: order.usdt_rate,
      usdtAmount: order.usdt_amount,
      starsAmount: order.stars_amount,
      starsInvoiceUrl: order.stars_invoice_url,
      signTool: order.sign_tool,
      signToolLabel: signToolLabel(order.sign_tool),
      fulfillment: anyMadeToOrder && priced.lines.length === 1 ? 'made_to_order' : 'stock',
      expiresAt,
      items: priced.lines.map((l) => ({
        productId: l.product.id, productName: l.product.name,
        variantLabel: l.product.variant_label, qty: l.qty,
        unitPriceTwd: l.unitPrice,
        fulfillment: isMadeToOrder(l.product) ? 'made_to_order' : 'stock',
        status: isMadeToOrder(l.product) ? 'pending' : 'reserved',
      })),
    },
    payment,
  }, 201);
}

// --------------------------------------------------------- payment webhook

async function claimItemForOrder(env, order, now, orderItem = null) {
  // Cart unit: claim exactly the item reserved for this unit when known.
  if (orderItem?.inventory_item_id) {
    const res = await env.DB.prepare(
      `UPDATE inventory_items
          SET status = 'delivered', delivered_order_id = ?
        WHERE id = ? AND status = 'reserved' AND reserved_order_id = ?`
    ).bind(order.id, orderItem.inventory_item_id, order.id).run();
    if ((res.meta?.changes ?? 0) === 1) return orderItem.inventory_item_id;
    // Reservation was lost (expired & retaken): fall through to any stock,
    // but never steal another unit's reservation of the same order.
    const still = await env.DB.prepare(
      'SELECT id, status, reserved_order_id FROM inventory_items WHERE id = ? /*inv-by-id*/'
    ).bind(orderItem.inventory_item_id).first();
    if (still && still.status === 'reserved' && still.reserved_order_id === order.id) {
      return null;
    }
  }
  // 1) The item reserved for this order (even if the reservation clock ran
  //    out while the buyer was paying, as long as nobody else took it).
  const reserved = await env.DB.prepare(
    `SELECT id FROM inventory_items
      WHERE reserved_order_id = ? AND status = 'reserved' LIMIT 1`
  ).bind(order.id).first();
  if (reserved) {
    const res = await env.DB.prepare(
      `UPDATE inventory_items
          SET status = 'delivered', delivered_order_id = ?
        WHERE id = ? AND status = 'reserved' AND reserved_order_id = ?`
    ).bind(order.id, reserved.id, order.id).run();
    if ((res.meta?.changes ?? 0) === 1) return reserved.id;
  }
  // 2) Fallback: claim any available / expired-reservation item atomically.
  const notDisabled = await notDisabledSql(env, now);
  for (let attempt = 0; attempt < 3; attempt++) {
    const productId = orderItem?.product_id || order.product_id;
    const candidate = await env.DB.prepare(
      `SELECT id FROM inventory_items
        WHERE product_id = ?
          AND (status = 'available' OR (status = 'reserved' AND reserved_until < ?))${notDisabled}
        ORDER BY created_at ASC LIMIT 1`
    ).bind(productId, now).first();
    if (!candidate) return null;
    const res = await env.DB.prepare(
      `UPDATE inventory_items
          SET status = 'delivered', delivered_order_id = ?
        WHERE id = ?
          AND (status = 'available' OR (status = 'reserved' AND reserved_until < ?))`
    ).bind(order.id, candidate.id, now).run();
    if ((res.meta?.changes ?? 0) === 1) return candidate.id;
  }
  return null;
}

async function handleNewebPayNotify(env, request, now) {
  if (!newebpayConfigured(env)) return json({ error: 'gateway_not_configured' }, 503);
  const form = await request.formData();
  const tradeInfo = String(form.get('TradeInfo') || '');
  const tradeSha = String(form.get('TradeSha') || '');
  if (!tradeInfo || !tradeSha) return json({ error: 'missing_trade_info' }, 400);

  const expectedSha = await newebpayTradeSha(env, tradeInfo);
  if (expectedSha !== tradeSha.toUpperCase()) {
    return json({ error: 'invalid_trade_sha' }, 400);
  }

  let data;
  try {
    data = JSON.parse(await newebpayDecrypt(env, tradeInfo));
  } catch {
    return json({ error: 'decrypt_failed' }, 400);
  }
  const result = data.Result || {};
  const merchantOrderNo = result.MerchantOrderNo || '';
  const order = await env.DB.prepare(
    'SELECT * FROM orders WHERE merchant_order_no = ?'
  ).bind(merchantOrderNo).first();
  if (!order) return json({ error: 'order_not_found' }, 404);

  if (data.Status !== 'SUCCESS') {
    if (order.status === 'pending') {
      await env.DB.prepare("UPDATE orders SET status = ? WHERE id = ?")
        .bind('failed', order.id).run();
      await returnCouponForOrder(env, order.id, now);
    }
    return json({ ok: true, status: data.Status });
  }

  if (Number(result.Amt) !== order.total_twd) {
    return json({ error: 'amount_mismatch' }, 400);
  }

  // Idempotent: duplicate webhook for an already-delivered order is a no-op.
  if (order.status === 'delivered') return json({ ok: true, duplicate: true });
  if (order.status === 'paid_out_of_stock') return json({ ok: true, duplicate: true, outOfStock: true });
  if (order.status === 'procuring') return json({ ok: true, duplicate: true, procuring: true });

  const delivery = await deliverPaidOrder(env, order, now);
  return json({ ok: true, ...delivery });
}

// Atomically claim one inventory item for a paid/confirmed order and create
// the one-time delivery token. Shared by admin 確認收款 and the dormant
// NewebPay webhook. Idempotent: an already-delivered order never delivers
// a second item.
async function loadOrderItems(env, orderId, now = Date.now()) {
  if (!(await hasV11(env, now))) return [];
  const { results } = await env.DB.prepare(
    `SELECT oi.id, oi.order_id, oi.product_id, oi.qty, oi.unit_price_twd,
            oi.fulfillment, oi.status, oi.inventory_item_id, oi.delivery_id,
            oi.created_at, p.name AS product_name, p.variant_label AS variant_label
       FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
      WHERE oi.order_id = ? ORDER BY oi.created_at ASC, oi.id ASC
      /*order-items*/`
  ).bind(orderId).all();
  return results;
}

// Aggregate order status from its units (cart): all delivered -> delivered;
// any客服處理中 -> procuring; any paid-but-no-stock -> paid_out_of_stock.
async function refreshOrderStatus(env, order, now) {
  const items = await loadOrderItems(env, order.id, now);
  if (!items.length) return order.status;
  let status;
  if (items.every((i) => i.status === 'delivered')) status = 'delivered';
  else if (items.some((i) => i.status === 'paid_out_of_stock')) status = 'paid_out_of_stock';
  else if (items.some((i) => i.status === 'procuring')) status = 'procuring';
  else status = 'paid';
  await env.DB.prepare(
    'UPDATE orders SET status = ?, paid_at = COALESCE(paid_at, ?) WHERE id = ? /*order-status-refresh*/'
  ).bind(status, now, order.id).run();
  order.status = status;
  return status;
}

// Confirm payment: deliver every stock unit, move made-to-order units to
// 客服處理中. Idempotent per unit — re-confirming never delivers twice.
export async function deliverPaidOrder(env, order, now) {
  if (order.status === 'delivered') return { duplicate: true };
  const items = await loadOrderItems(env, order.id, now);

  if (!items.length) {
    // Legacy single-item order.
    if (order.status === 'paid_out_of_stock') return { duplicate: true, outOfStock: true };
    const product = await env.DB.prepare(
      'SELECT id, fulfillment FROM products WHERE id = ?'
    ).bind(order.product_id).first();
    if (isMadeToOrder(product || order)) {
      if (order.status === 'procuring') return { duplicate: true, procuring: true };
      await env.DB.prepare(
        "UPDATE orders SET status = 'procuring', paid_at = ? WHERE id = ?"
      ).bind(now, order.id).run();
      return { procuring: true };
    }
    const itemId = await claimItemForOrder(env, order, now);
    if (!itemId) {
      await env.DB.prepare("UPDATE orders SET status = ? WHERE id = ?")
        .bind('paid_out_of_stock', order.id).run();
      await notifyAdmin(env, '⚠️ RM STUDIO 已付款但缺貨',
        orderNotifyLines(env, { ...order, status: 'paid_out_of_stock' }));
      return { outOfStock: true };
    }
    const delivery = await createDelivery(env, order, now, { inventoryItemId: itemId });
    if (delivery.delivered) {
      await env.DB.prepare(
        `UPDATE orders SET status = 'delivered',
           paid_at = COALESCE(paid_at, ?), delivery_token_hash = ?
          WHERE id = ?`
      ).bind(now, delivery.tokenHash, order.id).run();
    }
    await checkLowStock(env, [order.product_id], now);
    return delivery;
  }

  let deliveredCount = 0;
  let procuring = false;
  let outOfStock = false;
  let changed = false;
  for (const item of items) {
    if (item.status === 'delivered') { deliveredCount++; continue; }
    if (item.fulfillment === 'made_to_order') {
      if (item.status !== 'procuring') {
        changed = true;
        await env.DB.prepare(
          "UPDATE order_items SET status = 'procuring' WHERE id = ? /*order-item-status*/"
        ).bind(item.id).run();
      }
      procuring = true;
      continue;
    }
    const inventoryItemId = await claimItemForOrder(env, order, now, item);
    if (!inventoryItemId) {
      if (item.status !== 'paid_out_of_stock') changed = true;
      await env.DB.prepare(
        "UPDATE order_items SET status = 'paid_out_of_stock' WHERE id = ? /*order-item-status*/"
      ).bind(item.id).run();
      outOfStock = true;
      continue;
    }
    changed = true;
    const delivery = await createDelivery(env, order, now,
      { inventoryItemId, orderItemId: item.id });
    if (delivery.delivered || delivery.duplicate) {
      await env.DB.prepare(
        `UPDATE order_items SET status = 'delivered', delivery_id = ?
          WHERE id = ? /*order-item-delivered*/`
      ).bind(delivery.deliveryId || item.delivery_id || null, item.id).run();
      deliveredCount++;
    }
  }
  await env.DB.prepare(
    'UPDATE orders SET paid_at = COALESCE(paid_at, ?) WHERE id = ? /*order-paid-at*/'
  ).bind(now, order.id).run();
  const status = await refreshOrderStatus(env, order, now);
  if (outOfStock) {
    await notifyAdmin(env, '⚠️ RM STUDIO 已付款但缺貨',
      orderNotifyLines(env, { ...order, status }));
  }
  await checkLowStock(env, items.map((i) => i.product_id), now);
  return {
    delivered: status === 'delivered',
    procuring, outOfStock, deliveredCount, status,
    duplicate: !changed,
  };
}

// Create one delivery link (per unit for cart orders) and email
// the buyer the claim link only — credentials are never emailed.
export async function createDelivery(env, order, now,
  { inventoryItemId = null, payloadText = null, orderItemId = null } = {}) {
  const token = randomTokenHex(32);
  const tokenHash = await sha256Hex(token);
  const tokenCipher = await encryptText(env, token);
  const payloadCipher = payloadText === null ? null : await encryptText(env, payloadText);
  const deliveryId = crypto.randomUUID();
  const v11 = await hasV11(env, now);
  try {
    if (v11) {
      await env.DB.prepare(
        `INSERT INTO deliveries
           (id, order_id, order_item_id, inventory_item_id, payload_enc, payload_iv,
            token_hash, token_enc, token_iv, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) /*delivery-insert-v11*/`
      ).bind(deliveryId, order.id, orderItemId, inventoryItemId,
        payloadCipher?.enc ?? null, payloadCipher?.iv ?? null,
        tokenHash, tokenCipher.enc, tokenCipher.iv, now).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO deliveries
           (id, order_id, inventory_item_id, payload_enc, payload_iv,
            token_hash, token_enc, token_iv, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(deliveryId, order.id, inventoryItemId,
        payloadCipher?.enc ?? null, payloadCipher?.iv ?? null,
        tokenHash, tokenCipher.enc, tokenCipher.iv, now).run();
    }
  } catch {
    return { duplicate: true };
  }

  await env.DB.prepare(
    'UPDATE proof_uploads SET delete_after = ? WHERE order_id = ?'
  ).bind(now + PROOF_RETENTION_MS, order.id).run();

  if (env.RESEND_API_KEY && order.email) {
    const store = (env.STORE_URL || '').replace(/\/?$/, '/');
    const claimLink = store ? `${store}#/delivery?token=${token}` : '';
    const statusLink = store
      ? `${store}#/order-status?orderId=${encodeURIComponent(order.id)}` : '';
    await sendEmail(env, order.email,
      `RM STUDIO 訂單 ${order.merchant_order_no} 已交付`,
      [
        '你好，你的訂單已交付完成。',
        `訂單編號：${order.merchant_order_no}`,
        claimLink ? `領取連結（可重複開啟查看，請勿外流）：${claimLink}` : '',
        statusLink ? `訂單查詢：${statusLink}` : '',
        '如有問題請私訊客服 Facebook。',
      ].filter(Boolean).join('\n'));
  }
  return { delivered: true, deliveryId, tokenHash };
}

// --------------------------------------------------- proof images (KV/R2)
// 匯款明細截圖 / Apple 序號照片 are stored privately (binding PROOFS) under a
// random key. Default storage is Workers KV (PROOFS_STORAGE=kv, free plan,
// no payment method required); R2 also works with PROOFS_STORAGE=r2.
// There is no public URL: the only read path is the ADMIN_TOKEN-protected
// streaming endpoint. D1 keeps metadata only.
async function proofPut(env, key, bytes, contentType) {
  if (env.PROOFS_STORAGE === 'r2') {
    await env.PROOFS.put(key, bytes, { httpMetadata: { contentType } });
  } else {
    await env.PROOFS.put(key, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      { metadata: { contentType } });
  }
}
async function proofGetBody(env, key) {
  if (env.PROOFS_STORAGE === 'r2') {
    const object = await env.PROOFS.get(key);
    return object ? object.body : null;
  }
  return env.PROOFS.get(key, 'arrayBuffer');
}

function sniffImageType(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50
      && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 12
      && dec.decode(bytes.subarray(0, 4)) === 'RIFF'
      && dec.decode(bytes.subarray(8, 12)) === 'WEBP') return 'image/webp';
  if (bytes.length >= 12 && dec.decode(bytes.subarray(4, 8)) === 'ftyp') {
    // iPhone HEIC major brands: heic/heix/heim/heis (still), hevc/hevx/
    // hevm/hevs (sequence), mif1/mif2/msf1 (HEIF container). Also scan the
    // compatible-brands list in the ftyp box when the major brand is new.
    const heicBrands = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx',
      'hevm', 'hevs', 'mif1', 'mif2', 'msf1'];
    const boxSize = Math.min(bytes.length,
      ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0 || 16);
    const brands = [];
    for (let off = 8; off + 4 <= Math.max(12, boxSize); off += 4) {
      if (off === 12) continue; // minor version, not a brand
      brands.push(dec.decode(bytes.subarray(off, off + 4)));
    }
    if (brands.some((b) => heicBrands.includes(b))) return 'image/heic';
    if (brands.some((b) => ['heif', 'heifs'].includes(b))) return 'image/heif';
  }
  return null;
}

async function deleteProofUpload(env, row) {
  if (env.PROOFS && row.r2_key) {
    try { await env.PROOFS.delete(row.r2_key); } catch { /* metadata still removed */ }
  }
  await env.DB.prepare('DELETE FROM proof_uploads WHERE id = ?').bind(row.id).run();
}

// Scheduled/manual cleanup: remove R2 objects + metadata past delete_after
// (delivery + 30 days, reject + 30 days, abandoned upload + 7 days).
export async function cleanupProofUploads(env, now) {
  const { results } = await env.DB.prepare(
    `SELECT id, r2_key FROM proof_uploads
      WHERE delete_after IS NOT NULL AND delete_after <= ? LIMIT 200`
  ).bind(now).all();
  let deleted = 0;
  for (const row of results) {
    await deleteProofUpload(env, row);
    deleted++;
  }
  return { proofImagesDeleted: deleted };
}

// Buyer proof auth: order token (checkout page) OR logged-in owner
// (我的訂單／訂單查詢重新回報付款，orderToken 可能已不在 sessionStorage).
async function isOrderOwner(env, order, request, now) {
  if (!request) return false;
  const { user } = await requireUser(env, request, now);
  if (!user) return false;
  return Boolean((order.user_uid && user.uid === order.user_uid)
    || (!order.user_uid && user.emailVerified
      && user.email === order.email.toLowerCase()));
}
async function loadOrderForBuyer(env, orderId, email, orderToken, request = null, now = Date.now()) {
  const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
    .bind(orderId).first();
  if (!order) {
    return { error: json({ error: 'order_not_found',
      message: '查無此訂單，請確認訂單編號與 Email 是否正確。' }, 404) };
  }
  const tokenOk = Boolean(orderToken && order.order_token_hash
    && timingSafeEqualHex(await sha256Hex(String(orderToken)), order.order_token_hash));
  if (tokenOk) {
    if (order.email.toLowerCase() !== String(email || '').trim().toLowerCase()) {
      return { error: json({ error: 'order_not_found',
        message: '查無此訂單，請確認訂單編號與 Email 是否正確。' }, 404) };
    }
    return { order };
  }
  if (await isOrderOwner(env, order, request, now)) return { order };
  return { error: json({ error: 'invalid_order_token',
    message: '無法驗證這筆訂單，請登入下單帳號後從「我的訂單」重新回報付款，或聯絡客服協助。' }, 403) };
}
function canReportProof(order, now) {
  if (order.payment_method === 'stars') return false; // 星星付完自動發號，不回報證明
  return (order.status === 'pending' || order.status === 'awaiting_confirmation')
    && !(order.status === 'pending' && order.expires_at < now);
}
function usdtPaymentView(order) {
  if (order.payment_method !== 'usdt') return null;
  return {
    network: 'TRC20',
    address: order.usdt_address || DEFAULT_USDT_ADDRESS,
    amount: order.usdt_amount != null ? Number(order.usdt_amount)
      : usdtAmountFor(order.total_twd, order.usdt_rate || DEFAULT_USDT_RATE),
    rate: order.usdt_rate != null ? Number(order.usdt_rate) : DEFAULT_USDT_RATE,
  };
}
function paymentInstructionsFor(env, order) {
  if (order.payment_method === 'stars') {
    const st = starsPaymentView(order);
    return {
      instructions: `應付 Telegram 星星：${st.amount} 顆（訂單 NT$${order.total_twd}）\n`
        + '請點「開啟 Telegram 付款」按鈕，跳到 Telegram 完成付款；付完系統自動發號，不用上傳付款證明。',
      rules: '請於訂單期限內完成星星付款，逾期訂單將取消、保留庫存釋出。付款後請回商店「我的訂單」或訂單查詢頁重新整理查看帳號資訊。星星退款將退回原 Telegram 帳號。',
      stars: st,
    };
  }
  if (order.payment_method === 'usdt') {
    const u = usdtPaymentView(order);
    return {
      instructions: `USDT (TRC20) 收款地址：${u.address}\n`
        + `應付金額：${u.amount.toFixed(2)} USDT（訂單 NT$${order.total_twd}，匯率 1 USDT = NT$${u.rate}，下單時已鎖定）\n`
        + '⚠️ 只收 TRC20 鏈：請確認轉帳網路選 TRC20（TRON），轉錯鏈（如 ERC20／BEP20）無法找回，本店不負責。',
      rules: '請轉帳應付 USDT 金額（可多付、不可少付）到收款地址，只收 TRC20 鏈，轉錯鏈無法找回。'
        + '轉帳後請填寫交易哈希（TxID）、轉出金額與時間，並上傳轉帳成功截圖；客服查鏈確認到帳後交付。'
        + '退款以 USDT 退回原轉出地址。',
      usdt: u,
    };
  }
  return {
    instructions: order.payment_method === 'bank'
      ? (env.BANK_TRANSFER_INFO || '待填：銀行匯款帳號資訊（請聯絡客服確認）')
      : (env.APPLE_POINTS_INFO || APPLE_POINTS_DEFAULT_INFO),
    rules: order.payment_method === 'bank'
      ? '匯款金額須與訂單金額完全一致，備註請填訂單編號。匯款後請上傳匯款成功明細截圖，截圖須清楚顯示匯款人帳號、收款帳號與金額（餘額等無關資訊可遮住）。本店不接受代收代付／第三方匯款；金額不符或來源不明款項不予發貨，並將透過銀行退回原匯款帳戶。退款僅退回原付款帳戶。'
      : '超商機台選自訂金額（NT$50–6000），金額與訂單一致最方便；多張點數請逐張手打序號、面額並上傳每張序號照片，合計須達訂單金額。退款僅退回原付款方式。',
  };
}

async function handleProofImageUpload(env, orderId, request, now) {
  if (!env.PROOFS) return json({ error: 'proof_storage_not_configured', message: '證明圖片儲存尚未設定，請聯絡客服協助。' }, 503);
  const form = await request.formData().catch(() => null);
  if (!form) return json({ error: 'invalid_form', message: '上傳資料不完整，請重新選擇圖片再送出。' }, 400);
  const { order, error } = await loadOrderForBuyer(
    env, orderId, form.get('email'), form.get('orderToken'), request, now);
  if (error) return error;
  if (order.status === 'delivered') return json({ error: 'already_delivered',
    message: '此訂單已交付，不需再上傳付款證明。' }, 409);
  if (order.status === 'rejected' || order.status === 'failed') {
    return json({ error: 'order_closed',
      message: '此訂單已取消，無法上傳付款證明，如已付款請聯絡客服。' }, 409);
  }
  if (order.status === 'pending' && order.expires_at < now) {
    return json({ error: 'order_expired',
      message: '此訂單已逾期取消，無法上傳付款證明，如已付款請聯絡客服。' }, 410);
  }
  const kind = PROOF_KIND_BY_METHOD[order.payment_method];
  if (!kind) return json({ error: 'proof_image_not_supported',
    message: order.payment_method === 'stars'
      ? 'Telegram 星星訂單不用上傳付款證明，請點付款連結在 Telegram 完成付款，付完系統自動發號。'
      : '此訂單付款方式不支援上傳證明圖片，請聯絡客服。' }, 400);
  // Apple 點數 may be many small cards: one photo per serial, addressed by
  // slotIndex. Bank receipt is always slot 0.
  const slotIndex = kind === 'apple_serial'
    ? Math.max(0, Math.min(49, Math.floor(Number(form.get('slotIndex') || 0)) || 0))
    : 0;

  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') {
    return json({ error: 'missing_file',
      message: '請選擇付款證明圖片後再送出。' }, 400);
  }
  if (file.size > PROOF_IMAGE_MAX_BYTES) {
    return json({ error: 'file_too_large', maxBytes: PROOF_IMAGE_MAX_BYTES,
      message: '圖片超過 3MB，請壓縮或重新截圖後再上傳。' }, 413);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length === 0) return json({ error: 'missing_file',
    message: '請選擇付款證明圖片後再送出。' }, 400);
  if (bytes.length > PROOF_IMAGE_MAX_BYTES) {
    return json({ error: 'file_too_large', maxBytes: PROOF_IMAGE_MAX_BYTES,
      message: '圖片超過 3MB，請壓縮或重新截圖後再上傳。' }, 413);
  }
  // Magic bytes decide, declared type is ignored: iOS/WKWebView declares
  // HEIC photos as heic/heif/jpeg or even empty/octet-stream depending on
  // the picker, so requiring declared === sniffed rejected real iPhone
  // photos. Renamed non-images still fail the sniff.
  const sniffed = sniffImageType(bytes);
  if (!sniffed || !PROOF_IMAGE_TYPES[sniffed]) {
    return json({ error: 'invalid_image_type',
      message: '圖片格式不支援，請上傳 JPG／PNG／WebP／HEIC 圖片（截圖最穩）。' }, 400);
  }

  // Per-order upload cap (v14 counter, atomic increment): stops KV write
  // flooding via repeated re-uploads of the same slot.
  if (await hasV14(env, now)) {
    const inc = await env.DB.prepare(
      `UPDATE orders SET proof_upload_count = proof_upload_count + 1
        WHERE id = ? AND proof_upload_count < ? /*proof-upload-count*/`)
      .bind(order.id, MAX_PROOF_UPLOADS_PER_ORDER).run();
    if ((inc.meta?.changes ?? 0) !== 1) {
      return json({ error: 'proof_upload_limit',
        message: `此訂單圖片上傳次數已達上限（${MAX_PROOF_UPLOADS_PER_ORDER} 次），請聯絡客服協助。` }, 429);
    }
  }

  // One active proof image per slot: re-uploading the same slot replaces it
  // (e.g. first screenshot was blurry), deleting the old object + metadata.
  // Other Apple serial photos (different slots) are kept.
  const { results: existing } = await env.DB.prepare(
    'SELECT id, r2_key FROM proof_uploads WHERE order_id = ? AND kind = ? AND slot_index = ?'
  ).bind(order.id, kind, slotIndex).all();
  for (const row of existing) await deleteProofUpload(env, row);

  const id = crypto.randomUUID();
  const r2Key = `proofs/${order.id}/${randomTokenHex(16)}.${PROOF_IMAGE_TYPES[sniffed]}`;
  await proofPut(env, r2Key, bytes, sniffed);
  try {
    await env.DB.prepare(
      `INSERT INTO proof_uploads
         (id, order_id, kind, r2_key, content_type, size, slot_index, created_at, delete_after)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, order.id, kind, r2Key, sniffed, bytes.length, slotIndex, now,
      now + PROOF_ABANDONED_MS).run();
  } catch (err) {
    try { await env.PROOFS.delete(r2Key); } catch { /* ignore */ }
    throw err;
  }
  return json({ ok: true, proofUploadId: id, kind, slotIndex, size: bytes.length }, 201);
}

// ---------------------------------------------------------- payment proof
// Buyer submits proof after paying manually. The proof (especially Apple
// 點數序號) is AES-GCM encrypted at rest and only decrypted for the admin
// order list; it is never written to logs in plaintext.
async function handlePaymentProof(env, orderId, body, now, request = null) {
  const { order, error: authError } = await loadOrderForBuyer(
    env, orderId, body.email, body.orderToken, request, now);
  if (authError) return authError;
  if (order.status === 'delivered') return json({ error: 'already_delivered',
    message: '此訂單已交付，不需再回報付款。' }, 409);
  if (order.status === 'rejected' || order.status === 'failed') {
    return json({ error: 'order_closed',
      message: '此訂單已取消，無法回報付款，如已付款請聯絡客服。' }, 409);
  }
  if (order.status === 'pending' && order.expires_at < now) {
    return json({ error: 'order_expired',
      message: '此訂單已逾期取消，無法回報付款，如已付款請聯絡客服。' }, 410);
  }
  if (order.payment_method === 'stars') {
    return json({ error: 'stars_no_proof',
      message: 'Telegram 星星訂單不用回報付款證明，請點付款連結在 Telegram 完成付款，付完系統自動發號。' }, 400);
  }
  // Proof image(s) are mandatory for both methods (Chang's requirement):
  // bank = 匯款成功明細截圖, apple = one 序號照片 per serial entry.
  const kind = PROOF_KIND_BY_METHOD[order.payment_method];
  const { results: proofImages } = kind
    ? await env.DB.prepare(
      `SELECT id, slot_index FROM proof_uploads WHERE order_id = ? AND kind = ?
        ORDER BY slot_index ASC, created_at ASC`
    ).bind(order.id, kind).all()
    : { results: [] };
  if (!proofImages.length) {
    return json({
      error: 'proof_image_required',
      message: order.payment_method === 'bank'
        ? '請先上傳匯款成功明細截圖（須清楚顯示匯款人帳號、收款帳號與金額）。'
        : order.payment_method === 'usdt'
        ? '請先上傳 USDT 轉帳成功截圖（須清楚顯示金額與收款地址）。'
        : '請先上傳清楚顯示 Apple 點數序號的照片（每張序號一張照片）。',
    }, 400);
  }
  const proof = body.proof || {};
  let normalized;
  let proofImageIds;
  if (order.payment_method === 'bank') {
    const lastFive = String(proof.lastFive || '').trim();
    const amount = Number(proof.amount);
    const paidAtText = String(proof.paidAtText || '').trim().slice(0, 60);
    const payerName = String(proof.payerName || '').trim().slice(0, 60);
    if (!/^\d{5}$/.test(lastFive)) return json({ error: 'invalid_last_five', message: '請填寫匯款帳號末五碼（5 位數字）。' }, 400);
    if (!Number.isFinite(amount) || amount <= 0) return json({ error: 'invalid_amount', message: '請填寫匯款金額。' }, 400);
    if (!paidAtText) return json({ error: 'missing_paid_at', message: '請填寫匯款時間。' }, 400);
    if (!payerName) return json({ error: 'missing_payer_name', message: '請填寫匯款人姓名。' }, 400);
    proofImageIds = [proofImages[0].id];
    normalized = { method: 'bank', lastFive, amount, paidAtText, payerName, proofUploadId: proofImages[0].id };
  } else if (order.payment_method === 'usdt') {
    const txId = normalizeTxId(proof.txId);
    const fromAddressRaw = String(proof.fromAddress || '').trim();
    const fromAddress = fromAddressRaw ? normalizeTronAddress(fromAddressRaw) : '';
    const amount = Number(proof.amount);
    const paidAtText = String(proof.paidAtText || '').trim().slice(0, 60);
    if (!txId) return json({ error: 'invalid_tx_id',
      message: '請填寫正確的交易哈希 TxID（64 位英數字，可在錢包／交易所轉帳紀錄複製）。' }, 400);
    if (!fromAddressRaw) {
      // 相容：已送過證明且重送同一 TxID 的舊訂單不因缺轉出地址報錯
      const legacyResubmit = Boolean(order.proof_submitted_at)
        && order.tx_id && String(order.tx_id).toLowerCase() === txId;
      if (!legacyResubmit) return json({ error: 'missing_from_address',
        message: '請填寫轉出地址（你轉出 USDT 的 TRC20 地址，T 開頭 34 字元）。' }, 400);
    } else if (!fromAddress) return json({ error: 'invalid_from_address',
      message: '轉出地址格式不正確（TRC20 地址為 T 開頭 34 字元）。' }, 400);
    if (!Number.isFinite(amount) || amount <= 0) return json({ error: 'invalid_amount',
      message: '請填寫轉出 USDT 金額。' }, 400);
    if (!paidAtText) return json({ error: 'missing_paid_at', message: '請填寫轉帳時間。' }, 400);
    proofImageIds = [proofImages[0].id];
    normalized = { method: 'usdt', txId, fromAddress, amount, paidAtText,
      proofUploadId: proofImages[0].id };
  } else {
    // Multiple cards supported (e.g. many NT$50): entries[] each with a
    // typed serial, its amount, and its own photo. Legacy single-serial
    // shape {serial} is normalized to one entry for compatibility.
    let rawEntries = Array.isArray(proof.entries) ? proof.entries : null;
    if (!rawEntries && proof.serial) {
      rawEntries = [{ serial: proof.serial, amount: order.total_twd, proofUploadId: proofImages[0].id }];
    }
    if (!rawEntries || rawEntries.length === 0 || rawEntries.length > 50) {
      return json({ error: 'invalid_serial_entries', message: '請填寫 Apple 點數序號與面額。' }, 400);
    }
    const imageById = new Map(proofImages.map((u) => [u.id, u]));
    const usedImageIds = new Set();
    const entries = [];
    for (const raw of rawEntries) {
      const serial = String(raw?.serial || '').trim();
      const amount = Number(raw?.amount);
      const proofUploadId = String(raw?.proofUploadId || '');
      if (serial.length < 8 || serial.length > 64) {
        return json({ error: 'invalid_serial', message: '請填寫完整的 Apple 點數序號。' }, 400);
      }
      if (!Number.isFinite(amount) || amount <= 0 || amount > 6000) {
        return json({ error: 'invalid_serial_amount', message: '每張 Apple 點數面額須為 NT$1–6000。' }, 400);
      }
      if (!imageById.has(proofUploadId) || usedImageIds.has(proofUploadId)) {
        return json({
          error: 'proof_image_required',
          message: '每張 Apple 點數序號都須上傳一張清楚顯示序號的照片。',
        }, 400);
      }
      usedImageIds.add(proofUploadId);
      entries.push({ serial, amount, proofUploadId });
    }
    const entriesTotal = entries.reduce((sum, e) => sum + e.amount, 0);
    const totalAmount = proof.totalAmount === undefined
      ? entriesTotal : Number(proof.totalAmount);
    if (!Number.isFinite(totalAmount) || totalAmount !== entriesTotal) {
      return json({ error: 'apple_total_mismatch', message: 'Apple 點數面額合計與逐張面額加總不符，請檢查。' }, 400);
    }
    if (totalAmount < order.total_twd) {
      return json({
        error: 'apple_total_insufficient',
        message: `Apple 點數面額合計 NT$${totalAmount} 不足訂單金額 NT$${order.total_twd}，請補足後再送出。`,
      }, 400);
    }
    proofImageIds = entries.map((e) => e.proofUploadId);
    normalized = {
      method: 'apple', entries, totalAmount,
      serial: entries[0].serial, // compat for export/admin summaries
      proofUploadId: entries[0].proofUploadId,
      proofUploadIds: proofImageIds,
    };
  }
  // USDT TxID 查重 + 自動查鏈（同一訂單重送同 TxID 允許更新證明）。
  let usdtVerify = null;
  if (normalized.method === 'usdt') {
    const dup = await env.DB.prepare(
      `SELECT id FROM orders WHERE tx_id IS NOT NULL AND lower(tx_id) = ?
         AND id != ? LIMIT 1 /*tx-id-dup*/`).bind(normalized.txId, order.id).first();
    if (dup) return json({ error: 'tx_id_reused',
      message: '此交易哈希 TxID 已被其他訂單使用，無法重複回報。如填錯請更正，確實已付款請聯絡客服。' }, 409);
    usdtVerify = await verifyUsdtOnChain(env, order, normalized.txId, normalized.fromAddress);
    normalized.usdtVerified = usdtVerify.status;
    normalized.usdtChainAmount = usdtVerify.chainAmount;
    normalized.usdtVerifyNote = usdtVerify.note;
  }
  // At most 2 proof submits per order (v14 atomic counter). First submit
  // extends the reservation 24h + notifies; a resubmit only updates the
  // proof content, never extends the hold, and its notice is labelled as
  // an update (no notification flooding / permanent stock hold).
  const isResubmit = order.status === 'awaiting_confirmation' || Boolean(order.proof_submitted_at);
  if (await hasV14(env, now)) {
    const inc = await env.DB.prepare(
      `UPDATE orders SET proof_submit_count = proof_submit_count + 1
        WHERE id = ? AND proof_submit_count < ? /*proof-submit-count*/`)
      .bind(order.id, MAX_PROOF_SUBMITS_PER_ORDER).run();
    if ((inc.meta?.changes ?? 0) !== 1) {
      return json({ error: 'proof_submit_limit',
        message: `付款證明最多送出 ${MAX_PROOF_SUBMITS_PER_ORDER} 次，此訂單已達上限，請聯絡客服協助。` }, 429);
    }
  }
  const cipher = await encryptText(env, JSON.stringify(normalized));
  const holdUntil = isResubmit
    ? order.expires_at
    : now + PROOF_HOLD_HOURS * 60 * 60 * 1000;
  try {
    await env.DB.prepare(
      `UPDATE orders
          SET status = 'awaiting_confirmation', payment_proof_enc = ?,
              payment_proof_iv = ?, proof_submitted_at = ?, expires_at = ?, tx_id = ?,
              usdt_verified = ?, usdt_chain_amount = ?, usdt_verify_note = ?
        WHERE id = ?`
    ).bind(cipher.enc, cipher.iv, now, holdUntil,
      normalized.txId || order.tx_id || null,
      usdtVerify?.status ?? order.usdt_verified ?? null,
      usdtVerify?.chainAmount ?? order.usdt_chain_amount ?? null,
      usdtVerify?.note ?? order.usdt_verify_note ?? null, order.id).run();
  } catch (err) {
    if (!/usdt_verified|no such column/i.test(String(err?.message || err))) throw err;
    await env.DB.prepare(
      `UPDATE orders
          SET status = 'awaiting_confirmation', payment_proof_enc = ?,
              payment_proof_iv = ?, proof_submitted_at = ?, expires_at = ?, tx_id = ?
        WHERE id = ?`
    ).bind(cipher.enc, cipher.iv, now, holdUntil,
      normalized.txId || order.tx_id || null, order.id).run();
  }
  // Images now belong to a submitted proof: keep until delivery + 30 days
  // (createDelivery sets the final delete_after); cap pending at 90 days.
  for (const imageId of proofImageIds) {
    await env.DB.prepare(
      'UPDATE proof_uploads SET delete_after = ? WHERE id = ?'
    ).bind(now + PROOF_PENDING_MS, imageId).run();
  }
  if (!isResubmit) {
    // Keep the reserved item held while the admin confirms (first submit only).
    await env.DB.prepare(
      `UPDATE inventory_items SET reserved_until = ?
        WHERE reserved_order_id = ? AND status = 'reserved'`
    ).bind(holdUntil, order.id).run();
  }
  await notifyAdmin(env,
    isResubmit ? '💳 RM STUDIO 客人更新了付款證明' : '💳 RM STUDIO 付款證明待確認',
    orderNotifyLines(env, { ...order, status: 'awaiting_confirmation',
      tx_id: normalized.txId || order.tx_id || null,
      usdt_verified: usdtVerify?.status ?? order.usdt_verified ?? null,
      usdt_verify_note: usdtVerify?.note ?? order.usdt_verify_note ?? null }), {
      replyMarkup: { inline_keyboard: [[
        { text: '✅ 確認收款發號', callback_data: `confirm:${order.id}` },
        { text: '❌ 拒絕訂單', callback_data: `reject:${order.id}` },
      ]] },
    });
  return json({ ok: true, status: 'awaiting_confirmation', resubmit: isResubmit,
    ...(usdtVerify ? { usdtVerified: usdtVerify.status } : {}) });
}

// Payment instructions (incl. bank details) are revealed only to whoever
// holds the order token issued at order creation — never on public pages.
async function handlePaymentInstructions(env, orderId, token) {
  const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
    .bind(orderId).first();
  if (!order || !token || !order.order_token_hash
      || (await sha256Hex(String(token))) !== order.order_token_hash) {
    return json({ error: 'order_not_found' }, 404);
  }
  return json({
    orderId: order.id,
    merchantOrderNo: order.merchant_order_no,
    status: order.status,
    totalTwd: order.total_twd,
    paymentMethod: order.payment_method,
    ...paymentInstructionsFor(env, order),
    proofImageRequired: Boolean(PROOF_KIND_BY_METHOD[order.payment_method]),
    proofImageKind: PROOF_KIND_BY_METHOD[order.payment_method] || null,
  });
}

// ---------------------------------------------------------------- delivery

async function handleDelivery(env, token, now) {
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT d.id AS delivery_id, d.order_id, d.order_item_id, d.viewed_at,
            COALESCE(d.payload_enc, i.payload_enc) AS payload_enc,
            COALESCE(d.payload_iv, i.payload_iv) AS payload_iv,
            o.product_id AS product_id
       FROM deliveries d
       JOIN orders o ON o.id = d.order_id
       LEFT JOIN inventory_items i ON i.id = d.inventory_item_id
      WHERE d.token_hash = ?`
  ).bind(tokenHash).first();
  if (!row) return json({ error: 'invalid_token' }, 404);
  // 客人買的帳號可重複查看（我的訂單隨時回來看）；viewed_at 只記首次開啟。
  if (!row.viewed_at) {
    await env.DB.prepare(
      'UPDATE deliveries SET viewed_at = ? WHERE id = ? AND viewed_at IS NULL'
    ).bind(now, row.delivery_id).run();
  }

  let payload = '';
  if (row.payload_enc && row.payload_iv) {
    const payloadText = await decryptText(env, row.payload_enc, row.payload_iv);
    payload = payloadText;
    try { payload = JSON.parse(payloadText); } catch { /* plain-text payload */ }
  }
  const orderRow = await env.DB.prepare('SELECT sign_tool FROM orders WHERE id = ?')
    .bind(row.order_id).first().catch(() => null);
  const files = (await listDeliveryFiles(env, row.order_id))
    .filter((f) => !f.order_item_id || !row.order_item_id || f.order_item_id === row.order_item_id)
    .map(deliveryFileView);
  return json({ productId: row.product_id, orderId: row.order_id, payload,
    signTool: orderRow?.sign_tool || null,
    signToolLabel: signToolLabel(orderRow?.sign_tool), files });
}

// Buyer downloads a delivery file with the delivery token (repeatable).
// File bytes are AES-GCM encrypted in private KV; never a public URL.
async function handleDeliveryFileDownload(env, token, fileId) {
  const tokenHash = await sha256Hex(token);
  const delivery = await env.DB.prepare(
    'SELECT id, order_id, order_item_id FROM deliveries WHERE token_hash = ? /*delivery-by-token*/'
  ).bind(tokenHash).first();
  if (!delivery) return json({ error: 'invalid_token' }, 404);
  let file = null;
  try {
    file = await env.DB.prepare(
      `SELECT id, order_id, order_item_id, filename, ext, content_type, size,
              storage_key, iv FROM delivery_files WHERE id = ? /*delivery-file-one*/`
    ).bind(fileId).first();
  } catch { file = null; }
  if (!file || file.order_id !== delivery.order_id
      || (file.order_item_id && delivery.order_item_id
        && file.order_item_id !== delivery.order_item_id)) {
    return json({ error: 'file_not_found' }, 404);
  }
  if (!env.PROOFS) return json({ error: 'file_storage_not_configured' }, 503);
  const cipherBody = await proofGetBody(env, file.storage_key);
  if (!cipherBody) return json({ error: 'file_object_missing' }, 404);
  const cipherBytes = cipherBody instanceof ArrayBuffer
    ? new Uint8Array(cipherBody)
    : new Uint8Array(await new Response(cipherBody).arrayBuffer());
  let plain;
  try { plain = await decryptBytes(env, cipherBytes, file.iv); }
  catch { return json({ error: 'decrypt_failed' }, 500); }
  const asciiName = file.filename.replace(/[^A-Za-z0-9._-]/g, '_') || `delivery.${file.ext}`;
  return new Response(plain, {
    headers: {
      'content-type': file.content_type,
      'content-length': String(plain.byteLength),
      'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function handleOrderStatus(env, orderId, email, orderToken = '', request = null, now = Date.now()) {
  const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
    .bind(orderId).first();
  if (!order || order.email.toLowerCase() !== String(email || '').trim().toLowerCase()) {
    return json({ error: 'order_not_found' }, 404);
  }
  const product = await env.DB.prepare(
    'SELECT id, fulfillment FROM products WHERE id = ?'
  ).bind(order.product_id).first();
  const out = {
    id: order.id,
    productId: order.product_id,
    fulfillment: isMadeToOrder(product || order) ? 'made_to_order' : 'stock',
    status: order.status,
    totalTwd: order.total_twd,
    subtotalTwd: order.subtotal_twd ?? order.amount_twd ?? order.total_twd,
    memberDiscountTwd: order.member_discount_twd ?? 0,
    couponDiscountTwd: order.coupon_discount_twd ?? 0,
    couponCode: order.coupon_code ?? null,
    merchantOrderNo: order.merchant_order_no || null,
    paymentMethod: order.payment_method,
    starsAmount: order.stars_amount ?? null,
    expiresAt: order.expires_at,
  };
  out.items = await orderItemsView(env, order, now);
  // Delivery tokens are credentials: only reveal them to whoever holds the
  // order token (issued at checkout) or is logged in as the buyer. Knowing
  // order id + email alone returns status only.
  let canRevealDelivery = Boolean(orderToken && order.order_token_hash
    && timingSafeEqualHex(await sha256Hex(String(orderToken)), order.order_token_hash));
  if (!canRevealDelivery && request) {
    const { user } = await requireUser(env, request, now);
    if (user && ((order.user_uid && user.uid === order.user_uid)
        || (!order.user_uid && user.emailVerified
          && user.email === order.email.toLowerCase()))) {
      canRevealDelivery = true;
    }
  }
  const hasDelivery = out.items.some((i) => i.deliveryToken);
  if (canRevealDelivery) {
    const firstToken = out.items.find((i) => i.deliveryToken);
    if (firstToken) out.deliveryToken = firstToken.deliveryToken;
  } else {
    for (const item of out.items) { delete item.deliveryToken; delete item.deliveryFiles; }
    if (hasDelivery) out.deliveryRequiresLogin = true;
  }
  if (out.items.some((i) => i.deliveryViewed)) out.deliveryViewed = true;
  // UDID 是裝置識別：只有持 orderToken 或本人登入才回傳，id+email 不給。
  if (canRevealDelivery) {
    out.udid = order.udid || null;
    out.usdtRate = order.usdt_rate ?? null;
    out.usdtAmount = order.usdt_amount ?? null;
    out.signTool = order.sign_tool || null;
    out.signToolLabel = signToolLabel(order.sign_tool);
    out.email = order.email;
    if (canReportProof(order, now)) {
      out.canReportProof = true;
      const pi = paymentInstructionsFor(env, order);
      out.paymentInstructions = pi.instructions;
      out.paymentRules = pi.rules;
      if (pi.usdt) out.usdtPayment = pi.usdt;
    }
    if (order.payment_method === 'stars' && order.status === 'pending'
        && order.expires_at >= now && order.stars_invoice_url) {
      out.starsPayment = starsPaymentView(order);
      const pi = paymentInstructionsFor(env, order);
      out.paymentInstructions = pi.instructions;
      out.paymentRules = pi.rules;
    }
  }
  return json({ order: out });
}

// ------------------------------------------------------------------- admin

function adminEmails(env) {
  return String(env.ADMIN_EMAILS || '').split(',')
    .map((e) => e.trim().toLowerCase()).filter(Boolean);
}

// Admin auth: legacy ADMIN_TOKEN bearer, or a Firebase ID token whose
// verified email is listed in env.ADMIN_EMAILS (comma-separated).
async function adminIdentity(env, request, now) {
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return null;
  if (env.ADMIN_TOKEN
      && timingSafeEqualHex(await sha256Hex(token), await sha256Hex(env.ADMIN_TOKEN))) {
    return { via: 'token' };
  }
  const emails = adminEmails(env);
  if (!emails.length || !env.FIREBASE_PROJECT_ID) return null;
  try {
    const user = await verifyFirebaseIdToken(token, env, now);
    if (user.emailVerified && emails.includes(user.email)) {
      return { via: 'firebase', email: user.email, uid: user.uid };
    }
  } catch { /* not a valid Firebase token */ }
  return null;
}


// ------------------------------------------------- admin stats / inventory
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000; // Asia/Taipei, no DST
function taipeiDayStart(now) {
  return Math.floor((now + TAIPEI_OFFSET_MS) / 86400000) * 86400000 - TAIPEI_OFFSET_MS;
}
function taipeiMonthStart(now) {
  const d = new Date(now + TAIPEI_OFFSET_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - TAIPEI_OFFSET_MS;
}
const REVENUE_STATUSES = new Set(['paid', 'procuring', 'delivered', 'paid_out_of_stock']);

async function handleAdminStats(env, now) {
  const dayStart = taipeiDayStart(now);
  const monthStart = taipeiMonthStart(now);
  const { results: orders } = await env.DB.prepare(
    `SELECT product_id, status, total_twd, created_at, paid_at, user_uid
       FROM orders /*stats*/`).all();
  const stats = {
    todayOrders: 0, todayRevenue: 0, monthOrders: 0, monthRevenue: 0,
    totalOrders: orders.length, totalRevenue: 0,
    awaitingConfirmation: 0, procuring: 0, pendingPayment: 0, delivered: 0,
    memberOrders: 0, members: 0,
    byProduct: {}, last7Days: [],
  };
  const memberUids = new Set();
  for (let i = 6; i >= 0; i--) {
    const start = dayStart - i * 86400000;
    const d = new Date(start + TAIPEI_OFFSET_MS);
    stats.last7Days.push({
      date: `${d.getUTCMonth() + 1}/${d.getUTCDate()}`,
      start, orders: 0, revenue: 0,
    });
  }
  for (const o of orders) {
    const paidAt = o.paid_at ?? o.created_at;
    const isRevenue = REVENUE_STATUSES.has(o.status);
    if (o.created_at >= dayStart) stats.todayOrders++;
    if (o.created_at >= monthStart) stats.monthOrders++;
    if (isRevenue) {
      stats.totalRevenue += o.total_twd;
      if (paidAt >= dayStart) stats.todayRevenue += o.total_twd;
      if (paidAt >= monthStart) stats.monthRevenue += o.total_twd;
      const bp = stats.byProduct[o.product_id]
        || (stats.byProduct[o.product_id] = { orders: 0, revenue: 0 });
      bp.orders++; bp.revenue += o.total_twd;
    }
    if (o.status === 'awaiting_confirmation') stats.awaitingConfirmation++;
    if (o.status === 'procuring') stats.procuring++;
    if (o.status === 'pending') stats.pendingPayment++;
    if (o.status === 'delivered') stats.delivered++;
    if (o.user_uid) { stats.memberOrders++; memberUids.add(o.user_uid); }
    for (const day of stats.last7Days) {
      if (o.created_at >= day.start && o.created_at < day.start + 86400000) day.orders++;
      if (isRevenue && paidAt >= day.start && paidAt < day.start + 86400000) {
        day.revenue += o.total_twd;
      }
    }
  }
  stats.members = memberUids.size;
  for (const day of stats.last7Days) delete day.start;

  const hasDisabled = await hasDisabledColumn(env, now);
  const hasProblem = await hasProblemColumns(env, now);
  const { results: invRows } = await env.DB.prepare(
    `SELECT product_id, status,
            ${hasDisabled ? 'disabled' : '0 AS disabled'},
            ${hasProblem ? 'problem' : '0 AS problem'}
       FROM inventory_items /*stats-inv*/`
  ).all();
  const stock = {};
  stats.problemItems = 0;
  for (const row of invRows) {
    const s = stock[row.product_id] || (stock[row.product_id] = {
      productId: row.product_id, available: 0, reserved: 0, delivered: 0,
      disabled: 0, problem: 0, total: 0,
    });
    s.total++;
    if (row.problem) { s.problem++; stats.problemItems++; }
    if (row.disabled) s.disabled++;
    else if (s[row.status] !== undefined) s[row.status]++;
  }
  const { results: products } = await env.DB.prepare(
    'SELECT id, name, variant_label, fulfillment, active FROM products ORDER BY sort ASC /*stats-products*/'
  ).all();
  const settings = await getSettings(env, now);
  stats.lowStockThreshold = Number(settings.lowStockThreshold ?? 5);
  stats.stock = products
    .filter((p) => !isMadeToOrder(p) && p.active !== 0)
    .map((p) => ({
      productId: p.id, name: p.name, variantLabel: p.variant_label,
      ...(stock[p.id] || { available: 0, reserved: 0, delivered: 0, disabled: 0, problem: 0, total: 0 }),
    }));
  stats.lowStock = stats.stock
    .filter((entry) => entry.available <= stats.lowStockThreshold)
    .map((entry) => ({ ...entry, threshold: stats.lowStockThreshold }));
  // 缺貨登記人數（未通知）；migration 未跑時為 0。
  stats.stockAlerts = 0;
  if (await hasV13(env, now)) {
    try {
      const { results: alertRows } = await env.DB.prepare(
        `SELECT product_id, COUNT(*) AS c FROM stock_alerts
          WHERE notified_at IS NULL GROUP BY product_id /*stock-alert-counts*/`
      ).all();
      const byProduct = Object.fromEntries(alertRows.map((r) => [r.product_id, r.c]));
      for (const entry of stats.stock) {
        entry.stockAlerts = byProduct[entry.productId] || 0;
        stats.stockAlerts += entry.stockAlerts;
      }
    } catch { /* counts are best-effort */ }
  }
  for (const entry of stats.stock) entry.stockAlerts = entry.stockAlerts || 0;
  stats.generatedAt = now;
  return json({ stats });
}

function inventoryView(row, payload, reveal) {
  const disabled = Boolean(row.disabled);
  // Buyer info for reserved/delivered items, joined from orders/deliveries
  // (delivered_order_id / reserved_order_id written at claim/reserve time).
  const buyer = row.buyer_order_id ? {
    orderId: row.buyer_order_id,
    orderNo: row.buyer_order_no || null, // merchant_order_no, e.g. RM…
    email: row.buyer_email || null,
    contact: row.buyer_contact || '',
    orderStatus: row.buyer_order_status || null,
    amountTwd: row.buyer_total_twd ?? null,
    orderCreatedAt: row.buyer_order_created_at ?? null,
    paidAt: row.buyer_paid_at ?? null,
    deliveredAt: row.buyer_delivered_at ?? row.buyer_paid_at ?? null,
  } : null;
  return {
    id: row.id,
    productId: row.product_id,
    status: disabled ? 'disabled' : row.status,
    rawStatus: row.status,
    disabled,
    problem: Boolean(row.problem),
    note: row.note || '',
    account: payload.account,
    password: reveal ? payload.password : null,
    passwordMasked: '••••••••',
    reservedOrderId: row.reserved_order_id || null,
    deliveredOrderId: row.delivered_order_id || null,
    buyer,
    createdAt: row.created_at,
  };
}

// Inventory SELECT with buyer join. Aliases match inventoryView's buyer_*
// fields. Delivery row is a fallback link if delivered_order_id is missing
// on legacy rows.
function inventorySelectSql(hasDisabled, hasProblem, whereSql, tailSql) {
  return `SELECT i.id, i.product_id, i.status,
            ${hasDisabled ? 'i.disabled' : '0 AS disabled'},
            ${hasProblem ? 'i.problem, i.note' : '0 AS problem, NULL AS note'},
            i.payload_enc, i.payload_iv, i.account_hash, i.reserved_order_id,
            i.delivered_order_id, i.created_at,
            o.id AS buyer_order_id, o.merchant_order_no AS buyer_order_no,
            o.email AS buyer_email, o.contact AS buyer_contact,
            o.status AS buyer_order_status, o.total_twd AS buyer_total_twd,
            o.created_at AS buyer_order_created_at, o.paid_at AS buyer_paid_at,
            d.created_at AS buyer_delivered_at
       FROM inventory_items i
       LEFT JOIN deliveries d ON d.inventory_item_id = i.id
       LEFT JOIN orders o ON o.id = CASE
         WHEN i.status = 'delivered'
           THEN COALESCE(i.delivered_order_id, d.order_id)
         WHEN i.status = 'reserved' THEN i.reserved_order_id
         ELSE NULL END
      WHERE ${whereSql} ${tailSql}`;
}

async function decryptInventoryRow(env, row) {
  try {
    return parseInventoryPayload(await decryptText(env, row.payload_enc, row.payload_iv));
  } catch {
    return { account: '(解密失敗)', password: '' };
  }
}

async function loadInventoryItem(env, id, now) {
  const hasDisabled = await hasDisabledColumn(env, now);
  const hasProblem = await hasProblemColumns(env, now);
  return env.DB.prepare(
    `${inventorySelectSql(hasDisabled, hasProblem, 'i.id = ?', '')} /*inv-one*/`
  ).bind(id).first();
}

async function handleAdminInventoryList(env, request, now) {
  const url = new URL(request.url);
  const product = String(url.searchParams.get('product') || '').trim();
  const status = String(url.searchParams.get('status') || '').trim();
  const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
  const page = Math.max(1, Math.floor(Number(url.searchParams.get('page') || 1)) || 1);
  const pageSize = Math.min(100, Math.max(1,
    Math.floor(Number(url.searchParams.get('pageSize') || 50)) || 50));
  if (status && !['available', 'reserved', 'delivered', 'disabled', 'problem'].includes(status)) {
    return json({ error: 'invalid_status' }, 400);
  }
  const hasDisabled = await hasDisabledColumn(env, now);
  const hasProblem = await hasProblemColumns(env, now);
  if ((status === 'disabled' && !hasDisabled) || (status === 'problem' && !hasProblem)) {
    return json({ items: [], total: 0, page, pageSize, totalPages: 1 });
  }
  const where = ['1=1'];
  const params = [];
  if (product) { where.push('i.product_id = ?'); params.push(product); }
  if (status === 'disabled') where.push('COALESCE(i.disabled, 0) = 1');
  else if (status === 'problem') where.push('COALESCE(i.problem, 0) = 1');
  else if (status) {
    where.push('i.status = ?'); params.push(status);
    if (hasDisabled) where.push('COALESCE(i.disabled, 0) = 0');
  }
  const whereSql = where.join(' AND ');

  if (q) {
    // Search: account is encrypted, so decrypt candidates (product/status
    // already filtered in SQL) and substring-match in the Worker; buyer
    // email / order no / note match too. A few thousand rows decrypt in
    // well under a second; capped at 20000.
    const { results } = await env.DB.prepare(
      `${inventorySelectSql(hasDisabled, hasProblem, whereSql,
        'ORDER BY i.created_at DESC, i.id DESC LIMIT 20000')} /*inv-list*/`
    ).bind(...params).all();
    const matched = [];
    for (let i = 0; i < results.length; i += 100) {
      const chunk = results.slice(i, i + 100);
      const payloads = await Promise.all(chunk.map((r) => decryptInventoryRow(env, r)));
      chunk.forEach((row, j) => {
        const haystack = [payloads[j].account, row.id, row.note || '',
          row.buyer_email || '', row.buyer_order_no || '']
          .join('\n').toLowerCase();
        if (haystack.includes(q)) {
          matched.push(inventoryView(row, payloads[j], false));
        }
      });
    }
    const total = matched.length;
    return json({
      items: matched.slice((page - 1) * pageSize, page * pageSize),
      total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)),
    });
  }

  const countRow = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM inventory_items i WHERE ${whereSql} /*inv-count*/`
  ).bind(...params).first();
  const total = countRow?.c ?? 0;
  const { results } = await env.DB.prepare(
    `${inventorySelectSql(hasDisabled, hasProblem, whereSql,
      'ORDER BY i.created_at DESC, i.id DESC LIMIT ? OFFSET ?')} /*inv-list*/`
  ).bind(...params, pageSize, (page - 1) * pageSize).all();
  const items = [];
  for (const row of results) {
    items.push(inventoryView(row, await decryptInventoryRow(env, row), false));
  }
  return json({
    items, total, page, pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
}

async function patchInventoryItem(env, id, body, now) {
  const row = await loadInventoryItem(env, id, now);
  if (!row) return { status: 404, body: { error: 'inventory_not_found' } };
  const wantsDisable = body.disabled === true || body.status === 'disabled';
  const wantsEnable = body.disabled === false || body.status === 'available';
  const editsPayload = body.account !== undefined || body.password !== undefined
    || body.productId !== undefined;
  // Problem flag + note can be set on ANY status (incl. delivered/reserved)
  // and don't loosen the account-edit lock below.
  const editsProblem = body.problem !== undefined || body.note !== undefined;
  if (body.problem !== undefined
      && ![true, false, 1, 0].includes(body.problem)) {
    return { status: 400, body: { error: 'invalid_problem', message: 'problem 須為 true 或 false。' } };
  }
  const note = body.note === undefined ? undefined
    : String(body.note ?? '').trim().slice(0, 500);
  if ((editsPayload || wantsDisable) && row.status !== 'available') {
    return { status: 409, body: {
      error: 'inventory_locked',
      message: row.status === 'delivered' ? '已售出的帳號不可編輯或停用。' : '保留中的帳號不可編輯或停用。',
    } };
  }
  // Migration gates up front so a combined PATCH never half-applies.
  if ((wantsDisable || wantsEnable) && !(await hasDisabledColumn(env, now))) {
    return { status: 503, body: {
      error: 'migration_required',
      message: '停用功能需先執行 migration-inventory-disabled.sql。',
    } };
  }
  if (editsProblem && !(await hasProblemColumns(env, now))) {
    return { status: 503, body: {
      error: 'migration_required',
      message: '問題標示需先執行 migration-inventory-note.sql。',
    } };
  }
  if (editsPayload) {
    const current = await decryptInventoryRow(env, row);
    const account = body.account !== undefined ? String(body.account).trim() : current.account;
    const password = body.password !== undefined ? String(body.password) : current.password;
    const productId = body.productId !== undefined ? String(body.productId) : row.product_id;
    if (!account || !password) {
      return { status: 400, body: { error: 'missing_account_or_password', message: '帳號與密碼不可空白。' } };
    }
    const product = await env.DB.prepare(
      'SELECT id, fulfillment FROM products WHERE id = ?').bind(productId).first();
    if (!product) return { status: 404, body: { error: 'product_not_found' } };
    if (isMadeToOrder(product)) {
      return { status: 400, body: { error: 'made_to_order_product', message: '此商品由客服逐單處理，不放庫存。' } };
    }
    const hash = await accountHash(productId, account);
    const dupe = await env.DB.prepare(
      'SELECT id FROM inventory_items WHERE product_id = ? AND account_hash = ? LIMIT 1'
    ).bind(productId, hash).first();
    if (dupe && dupe.id !== id) {
      return { status: 409, body: { error: 'duplicate_account', message: '該商品已有相同帳號。' } };
    }
    const cipher = await encryptText(env, JSON.stringify({ account, password }));
    await env.DB.prepare(
      `UPDATE inventory_items
          SET product_id = ?, payload_enc = ?, payload_iv = ?, account_hash = ?
        WHERE id = ? /*inv-patch*/`
    ).bind(productId, cipher.enc, cipher.iv, hash, id).run();
  }
  if (wantsDisable || wantsEnable) {
    await env.DB.prepare(
      'UPDATE inventory_items SET disabled = ? WHERE id = ? /*inv-disable*/'
    ).bind(wantsDisable ? 1 : 0, id).run();
  }
  if (editsProblem) {
    const problem = body.problem === undefined
      ? (row.problem ? 1 : 0) : (body.problem ? 1 : 0);
    await env.DB.prepare(
      'UPDATE inventory_items SET problem = ?, note = ? WHERE id = ? /*inv-problem*/'
    ).bind(problem, note === undefined ? (row.note || null) : (note || null), id).run();
  }
  const updated = await loadInventoryItem(env, id, now);
  return { status: 200, body: {
    ok: true,
    item: inventoryView(updated, await decryptInventoryRow(env, updated), true),
  } };
}

async function deleteInventoryItem(env, id, now) {
  const row = await loadInventoryItem(env, id, now);
  if (!row) return { status: 404, body: { error: 'inventory_not_found' } };
  // Delivered/reserved items back order records and stay undeletable.
  if (row.status !== 'available') {
    return { status: 409, body: {
      error: 'inventory_locked',
      message: row.status === 'delivered'
        ? '已售出的帳號不可刪除。' : '保留中的帳號不可刪除（進行中訂單使用中）。',
    } };
  }
  await env.DB.prepare('DELETE FROM inventory_items WHERE id = ? /*inv-delete*/')
    .bind(id).run();
  await checkLowStock(env, [row.product_id], now);
  return { status: 200, body: { ok: true, deleted: id } };
}

async function handleAdmin(env, request, path, now) {
  if (path === '/api/admin/me' && request.method === 'GET') {
    const identity = await adminIdentity(env, request, now);
    return json({ admin: Boolean(identity), via: identity?.via || null,
      email: identity?.email || null });
  }
  if (!env.ADMIN_TOKEN && !adminEmails(env).length) {
    return json({ error: 'admin_not_configured' }, 503);
  }
  if (!(await adminIdentity(env, request, now))) {
    return json({ error: 'unauthorized' }, 401);
  }


  // ------------------------------------------------ 商品管理
  if (path === '/api/admin/products' && request.method === 'GET') {
    const v11 = await hasV11(env, now);
    const v13 = await hasV13(env, now);
    const { results } = await env.DB.prepare(
      `SELECT id, name, variant_label, price_twd, active, sort, fulfillment
         ${v11 ? ', description' : ", '' AS description"}
         ${v13 ? ', sale_price_twd, sale_start_at, sale_end_at'
           : ', NULL AS sale_price_twd, NULL AS sale_start_at, NULL AS sale_end_at'}
         FROM products ORDER BY sort ASC, id ASC /*admin-products*/`
    ).all();
    let alertCounts = {};
    if (v13) {
      try {
        const { results: alertRows } = await env.DB.prepare(
          `SELECT product_id, COUNT(*) AS c FROM stock_alerts
            WHERE notified_at IS NULL GROUP BY product_id /*stock-alert-counts*/`
        ).all();
        alertCounts = Object.fromEntries(alertRows.map((r) => [r.product_id, r.c]));
      } catch { alertCounts = {}; }
    }
    const products = [];
    for (const prod of results) {
      const notDisabled = await notDisabledSql(env, now);
      const stock = await env.DB.prepare(
        `SELECT COUNT(*) AS c FROM inventory_items
          WHERE product_id = ?
            AND (status = 'available' OR (status = 'reserved' AND reserved_until < ?))${notDisabled}`
      ).bind(prod.id, now).first();
      products.push({ ...prod, description: prod.description || '',
        salePriceTwd: prod.sale_price_twd ?? null,
        saleStartAt: prod.sale_start_at ?? null,
        saleEndAt: prod.sale_end_at ?? null,
        effectivePriceTwd: effectivePrice(prod, now),
        stockAlerts: alertCounts[prod.id] || 0,
        stockAvailable: isMadeToOrder(prod) ? null : (stock?.c ?? 0) });
    }
    return json({ products });
  }
  const productBody = (body, existing = {}) => {
    const name = body.name !== undefined ? String(body.name).trim().slice(0, 100) : existing.name;
    const variantLabel = body.variantLabel !== undefined
      ? String(body.variantLabel).trim().slice(0, 60) : (existing.variant_label || '');
    const priceTwd = body.priceTwd !== undefined
      ? Math.floor(Number(body.priceTwd)) : existing.price_twd;
    const description = body.description !== undefined
      ? String(body.description).slice(0, 1000) : (existing.description || '');
    const fulfillment = body.fulfillment !== undefined
      ? String(body.fulfillment) : (existing.fulfillment || 'stock');
    const active = body.active !== undefined ? (body.active ? 1 : 0) : (existing.active ?? 1);
    const sort = body.sort !== undefined ? Math.floor(Number(body.sort)) : (existing.sort ?? 100);
    if (!name) return { error: '商品名稱不可空白。' };
    if (!Number.isFinite(priceTwd) || priceTwd < 0 || priceTwd > 1000000) {
      return { error: '價格須為 0 以上的整數。' };
    }
    if (active && priceTwd <= 0) return { error: '上架商品價格須大於 0。' };
    if (!['stock', 'made_to_order'].includes(fulfillment)) return { error: '交付類型不正確。' };
    if (!Number.isFinite(sort)) return { error: '排序須為數字。' };
    // 限時特價：salePriceTwd 留空/null = 清除特價；起訖 epoch ms 或 ISO。
    const parseSaleTime = (v) => (v === null || v === undefined || v === ''
      ? null
      : (Number.isFinite(Number(v)) && !String(v).includes('T')
        ? Number(v) : Date.parse(v)));
    const saleTouched = body.salePriceTwd !== undefined
      || body.saleStartAt !== undefined || body.saleEndAt !== undefined;
    let salePriceTwd = existing.sale_price_twd ?? null;
    let saleStartAt = existing.sale_start_at ?? null;
    let saleEndAt = existing.sale_end_at ?? null;
    if (saleTouched) {
      salePriceTwd = body.salePriceTwd === null || body.salePriceTwd === ''
        || body.salePriceTwd === undefined
        ? null : Math.floor(Number(body.salePriceTwd));
      saleStartAt = parseSaleTime(body.saleStartAt);
      saleEndAt = parseSaleTime(body.saleEndAt);
      if (salePriceTwd === null) { saleStartAt = null; saleEndAt = null; }
    }
    if (salePriceTwd !== null) {
      if (!Number.isFinite(salePriceTwd) || salePriceTwd <= 0) {
        return { error: '特價須大於 0。' };
      }
      if (salePriceTwd >= priceTwd) return { error: '特價須低於原價。' };
      if ((saleStartAt !== null && !Number.isFinite(saleStartAt))
          || (saleEndAt !== null && !Number.isFinite(saleEndAt))) {
        return { error: '特價起訖時間不正確。' };
      }
      if (saleStartAt !== null && saleEndAt !== null && saleEndAt <= saleStartAt) {
        return { error: '特價結束時間須晚於開始時間。' };
      }
    }
    return { name, variantLabel, priceTwd, description, fulfillment, active, sort,
      salePriceTwd, saleStartAt, saleEndAt, saleTouched };
  };
  if (path === '/api/admin/products' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const v = productBody(body);
    if (v.error) return json({ error: 'invalid_product', message: v.error }, 400);
    let id = String(body.id || '').trim().toLowerCase();
    if (id && !/^[a-z0-9][a-z0-9-]{1,49}$/.test(id)) {
      return json({ error: 'invalid_product_id', message: '商品 ID 只能用小寫英文、數字與連字號。' }, 400);
    }
    if (!id) id = `p-${randomTokenHex(4)}`;
    const existing = await env.DB.prepare(
      'SELECT id FROM products WHERE id = ?').bind(id).first();
    if (existing) return json({ error: 'product_exists', message: '商品 ID 已存在。' }, 409);
    const v11 = await hasV11(env, now);
    const v13 = await hasV13(env, now);
    if (v.saleTouched && v.salePriceTwd !== null && !v13) {
      return migrationRequiredV13('限時特價');
    }
    if (v11 && v13) {
      await env.DB.prepare(
        `INSERT INTO products (id, name, variant_label, price_twd, active, sort, fulfillment, description,
           sale_price_twd, sale_start_at, sale_end_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) /*product-insert-v13*/`
      ).bind(id, v.name, v.variantLabel, v.priceTwd, v.active, v.sort, v.fulfillment,
        v.description, v.salePriceTwd, v.saleStartAt, v.saleEndAt).run();
    } else if (v11) {
      await env.DB.prepare(
        `INSERT INTO products (id, name, variant_label, price_twd, active, sort, fulfillment, description)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) /*product-insert*/`
      ).bind(id, v.name, v.variantLabel, v.priceTwd, v.active, v.sort, v.fulfillment, v.description).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO products (id, name, variant_label, price_twd, active, sort, fulfillment)
         VALUES (?, ?, ?, ?, ?, ?, ?) /*product-insert-legacy*/`
      ).bind(id, v.name, v.variantLabel, v.priceTwd, v.active, v.sort, v.fulfillment).run();
    }
    return json({ ok: true, product: { id, ...v } }, 201);
  }
  const adminProductMatch = path.match(/^\/api\/admin\/products\/([^/]+)$/);
  if (adminProductMatch && ['PATCH', 'DELETE'].includes(request.method)) {
    const id = decodeURIComponent(adminProductMatch[1]);
    const existing = await env.DB.prepare(
      'SELECT * FROM products WHERE id = ?').bind(id).first();
    if (!existing) return json({ error: 'product_not_found' }, 404);
    if (request.method === 'DELETE') {
      const refs = await env.DB.prepare(
        `SELECT (SELECT COUNT(*) FROM orders WHERE product_id = ?) AS orders,
                (SELECT COUNT(*) FROM inventory_items WHERE product_id = ?) AS inventory
         /*product-refs*/`
      ).bind(id, id).first();
      let itemRefs = 0;
      if (await hasV11(env, now)) {
        const r = await env.DB.prepare(
          'SELECT COUNT(*) AS c FROM order_items WHERE product_id = ? /*product-item-refs*/'
        ).bind(id).first();
        itemRefs = r?.c ?? 0;
      }
      if ((refs?.orders ?? 0) > 0 || (refs?.inventory ?? 0) > 0 || itemRefs > 0) {
        return json({ error: 'product_in_use',
          message: '此商品已有訂單或庫存，只能下架、不能刪除。' }, 409);
      }
      await env.DB.prepare('DELETE FROM products WHERE id = ? /*product-delete*/')
        .bind(id).run();
      return json({ ok: true, deleted: id });
    }
    const body = await request.json().catch(() => ({}));
    const v = productBody(body, existing);
    if (v.error) return json({ error: 'invalid_product', message: v.error }, 400);
    if (v.fulfillment !== existing.fulfillment) {
      const inv = await env.DB.prepare(
        'SELECT COUNT(*) AS c FROM inventory_items WHERE product_id = ? /*product-inv-count*/'
      ).bind(id).first();
      if ((inv?.c ?? 0) > 0) {
        return json({ error: 'fulfillment_locked',
          message: '已有庫存的商品不能改交付類型。' }, 409);
      }
    }
    const v11 = await hasV11(env, now);
    const v13 = await hasV13(env, now);
    if (v.saleTouched && !v13) return migrationRequiredV13('限時特價');
    if (v11 && v13) {
      await env.DB.prepare(
        `UPDATE products SET name = ?, variant_label = ?, price_twd = ?, active = ?,
           sort = ?, fulfillment = ?, description = ?,
           sale_price_twd = ?, sale_start_at = ?, sale_end_at = ?
          WHERE id = ? /*product-update-v13*/`
      ).bind(v.name, v.variantLabel, v.priceTwd, v.active, v.sort, v.fulfillment,
        v.description, v.salePriceTwd, v.saleStartAt, v.saleEndAt, id).run();
    } else if (v11) {
      await env.DB.prepare(
        `UPDATE products SET name = ?, variant_label = ?, price_twd = ?, active = ?,
           sort = ?, fulfillment = ?, description = ? WHERE id = ? /*product-update*/`
      ).bind(v.name, v.variantLabel, v.priceTwd, v.active, v.sort, v.fulfillment, v.description, id).run();
    } else {
      await env.DB.prepare(
        `UPDATE products SET name = ?, variant_label = ?, price_twd = ?, active = ?,
           sort = ?, fulfillment = ? WHERE id = ? /*product-update-legacy*/`
      ).bind(v.name, v.variantLabel, v.priceTwd, v.active, v.sort, v.fulfillment, id).run();
    }
    return json({ ok: true, product: { id, ...v } });
  }


  // ------------------------------------------------ 兌換碼管理
  if (path === '/api/admin/redemption-codes'
      || path.startsWith('/api/admin/redemption-codes/')) {
    if (!(await hasV19(env, now))) return migrationRequiredV19('兌換碼');
    const redeemView = (row) => ({
      id: row.id, productId: row.product_id,
      productName: row.product_name || row.product_id,
      variantLabel: row.variant_label || '',
      note: row.note || '', status: row.status,
      expiresAt: row.expires_at ?? null, createdAt: row.created_at,
      usedAt: row.used_at ?? null, usedByEmail: row.used_by_email || null,
      orderId: row.order_id || null,
    });
    if (path === '/api/admin/redemption-codes' && request.method === 'GET') {
      const { results } = await env.DB.prepare(
        `SELECT rc.*, p.name AS product_name, p.variant_label AS variant_label
           FROM redemption_codes rc
           LEFT JOIN products p ON p.id = rc.product_id
          ORDER BY rc.created_at DESC LIMIT 200 /*redeem-list*/`
      ).all();
      return json({ codes: results.map(redeemView) });
    }
    if (path === '/api/admin/redemption-codes' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const productId = String(body.productId || '').trim();
      const qty = Math.floor(Number(body.qty ?? 1));
      const note = String(body.note || '').trim().slice(0, 200);
      const expiresAt = body.expiresAt === null || body.expiresAt === undefined
        || body.expiresAt === '' ? null
        : (Number.isFinite(Number(body.expiresAt))
          && !String(body.expiresAt).includes('T')
          ? Number(body.expiresAt) : Date.parse(body.expiresAt));
      const product = productId
        ? await env.DB.prepare('SELECT * FROM products WHERE id = ?')
          .bind(productId).first()
        : null;
      if (!product) {
        return json({ error: 'product_not_found', message: '請選擇兌換商品。' }, 400);
      }
      if (!Number.isFinite(qty) || qty < 1 || qty > 100) {
        return json({ error: 'invalid_qty', message: '產生數量須為 1–100。' }, 400);
      }
      if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= now)) {
        return json({ error: 'invalid_expires_at', message: '有效期限須晚於現在。' }, 400);
      }
      const codes = [];
      for (let i = 0; i < qty; i++) {
        let inserted = false;
        for (let attempt = 0; attempt < 5 && !inserted; attempt++) {
          const code = generateRedemptionCode();
          try {
            await env.DB.prepare(
              `INSERT INTO redemption_codes
                 (id, code_hash, product_id, note, status, expires_at, created_at)
               VALUES (?, ?, ?, ?, 'unused', ?, ?) /*redeem-insert*/`
            ).bind(crypto.randomUUID(), await sha256Hex(code), productId,
              note, expiresAt, now).run();
            codes.push(code);
            inserted = true;
          } catch { /* hash 碰撞極罕見，換一組重試 */ }
        }
        if (!inserted) {
          return json({ error: 'redeem_generate_failed',
            message: '兌換碼產生失敗，請稍後再試。', codes }, 500);
        }
      }
      return json({ ok: true, codes,
        product: redeemProductView(product), note, expiresAt }, 201);
    }
    const redeemDisableMatch = path.match(
      /^\/api\/admin\/redemption-codes\/([^/]+)\/disable$/);
    if (redeemDisableMatch && request.method === 'POST') {
      const id = decodeURIComponent(redeemDisableMatch[1]);
      const row = await env.DB.prepare(
        'SELECT * FROM redemption_codes WHERE id = ? /*redeem-by-id*/'
      ).bind(id).first();
      if (!row) return json({ error: 'redeem_code_not_found' }, 404);
      if (row.status === 'used') {
        return json({ error: 'redeem_code_used',
          message: '此兌換碼已被使用，無法停用。' }, 409);
      }
      if (row.status === 'disabled') return json({ ok: true, duplicate: true });
      const res = await env.DB.prepare(
        `UPDATE redemption_codes SET status = 'disabled'
          WHERE id = ? AND status = 'unused' /*redeem-disable*/`
      ).bind(id).run();
      if ((res.meta?.changes ?? 0) !== 1) {
        return json({ error: 'redeem_code_used',
          message: '此兌換碼已被使用，無法停用。' }, 409);
      }
      return json({ ok: true, disabled: id });
    }
    return json({ error: 'not_found' }, 404);
  }

  // ------------------------------------------------ 優惠碼管理
  if (path.startsWith('/api/admin/coupons') && !(await hasV11(env, now))) {
    return migrationRequired('優惠碼');
  }
  const couponView = (row) => ({
    id: row.id, code: row.code, type: row.type, value: row.value,
    minSpendTwd: row.min_spend_twd || 0,
    maxUses: row.max_uses ?? null, perUserLimit: row.per_user_limit ?? null,
    usedCount: row.used_count || 0,
    productIds: (() => { try { return JSON.parse(row.product_ids || '[]'); } catch { return []; } })(),
    active: row.active === 1, expiresAt: row.expires_at ?? null,
    createdAt: row.created_at,
  });
  const couponBody = (body, existing = null) => {
    const code = body.code !== undefined
      ? String(body.code).trim().toUpperCase().slice(0, 40) : existing?.code;
    const type = body.type !== undefined ? String(body.type) : existing?.type;
    const value = body.value !== undefined ? Math.floor(Number(body.value)) : existing?.value;
    const minSpendTwd = body.minSpendTwd !== undefined
      ? Math.floor(Number(body.minSpendTwd)) : (existing?.min_spend_twd || 0);
    const maxUses = body.maxUses !== undefined
      ? (body.maxUses === null || body.maxUses === '' ? null : Math.floor(Number(body.maxUses)))
      : (existing?.max_uses ?? null);
    const perUserLimit = body.perUserLimit !== undefined
      ? (body.perUserLimit === null || body.perUserLimit === '' ? null : Math.floor(Number(body.perUserLimit)))
      : (existing?.per_user_limit ?? null);
    const productIds = body.productIds !== undefined
      ? (Array.isArray(body.productIds) ? body.productIds.map(String) : null)
      : (() => { try { return JSON.parse(existing?.product_ids || '[]'); } catch { return []; } })();
    const active = body.active !== undefined ? (body.active ? 1 : 0) : (existing?.active ?? 1);
    const expiresAt = body.expiresAt !== undefined
      ? (body.expiresAt === null || body.expiresAt === '' ? null
        : (Number.isFinite(Number(body.expiresAt)) && String(body.expiresAt).trim() !== ''
          && !String(body.expiresAt).includes('T')
          ? Number(body.expiresAt) : Date.parse(body.expiresAt)))
      : (existing?.expires_at ?? null);
    if (!code || !/^[A-Z0-9_-]+$/.test(code)) return { error: '優惠碼只能用英文、數字、- 與 _。' };
    if (!['fixed', 'percent'].includes(type)) return { error: '折扣類型須為固定金額或百分比。' };
    if (!Number.isFinite(value) || value <= 0) return { error: '折扣值須大於 0。' };
    if (type === 'percent' && value > 90) return { error: '百分比折扣上限 90%。' };
    if (!Number.isFinite(minSpendTwd) || minSpendTwd < 0) return { error: '最低消費不正確。' };
    if (maxUses !== null && (!Number.isFinite(maxUses) || maxUses < 1)) return { error: '總使用上限不正確。' };
    if (perUserLimit !== null && (!Number.isFinite(perUserLimit) || perUserLimit < 1)) {
      return { error: '每人上限不正確。' };
    }
    if (!productIds) return { error: '適用商品格式不正確。' };
    if (expiresAt !== null && !Number.isFinite(expiresAt)) return { error: '到期日不正確。' };
    return { code, type, value, minSpendTwd, maxUses, perUserLimit, productIds, active, expiresAt };
  };
  if (path === '/api/admin/coupons' && request.method === 'GET') {
    const { results } = await env.DB.prepare(
      'SELECT * FROM coupons ORDER BY created_at DESC /*coupons*/').all();
    return json({ coupons: results.map(couponView) });
  }
  if (path === '/api/admin/coupons' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const v = couponBody(body);
    if (v.error) return json({ error: 'invalid_coupon', message: v.error }, 400);
    const dupe = await env.DB.prepare(
      'SELECT id FROM coupons WHERE code = ? /*coupon-by-code*/').bind(v.code).first();
    if (dupe) return json({ error: 'coupon_exists', message: '優惠碼已存在。' }, 409);
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO coupons
         (id, code, type, value, min_spend_twd, max_uses, per_user_limit,
          used_count, product_ids, active, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?) /*coupon-insert*/`
    ).bind(id, v.code, v.type, v.value, v.minSpendTwd, v.maxUses, v.perUserLimit,
      JSON.stringify(v.productIds), v.active, v.expiresAt, now).run();
    const row = await env.DB.prepare(
      'SELECT * FROM coupons WHERE id = ? /*coupon-one*/').bind(id).first();
    return json({ ok: true, coupon: couponView(row) }, 201);
  }
  const adminCouponMatch = path.match(/^\/api\/admin\/coupons\/([^/]+)$/);
  if (adminCouponMatch && ['PATCH', 'DELETE'].includes(request.method)) {
    const id = decodeURIComponent(adminCouponMatch[1]);
    const existing = await env.DB.prepare(
      'SELECT * FROM coupons WHERE id = ? /*coupon-one*/').bind(id).first();
    if (!existing) return json({ error: 'coupon_not_found' }, 404);
    if (request.method === 'DELETE') {
      await env.DB.prepare('DELETE FROM coupons WHERE id = ? /*coupon-delete*/')
        .bind(id).run();
      return json({ ok: true, deleted: id });
    }
    const body = await request.json().catch(() => ({}));
    const v = couponBody(body, existing);
    if (v.error) return json({ error: 'invalid_coupon', message: v.error }, 400);
    if (v.code !== existing.code) {
      const dupe = await env.DB.prepare(
        'SELECT id FROM coupons WHERE code = ? /*coupon-by-code*/').bind(v.code).first();
      if (dupe) return json({ error: 'coupon_exists', message: '優惠碼已存在。' }, 409);
    }
    await env.DB.prepare(
      `UPDATE coupons SET code = ?, type = ?, value = ?, min_spend_twd = ?,
         max_uses = ?, per_user_limit = ?, product_ids = ?, active = ?, expires_at = ?
        WHERE id = ? /*coupon-update*/`
    ).bind(v.code, v.type, v.value, v.minSpendTwd, v.maxUses, v.perUserLimit,
      JSON.stringify(v.productIds), v.active, v.expiresAt, id).run();
    const row = await env.DB.prepare(
      'SELECT * FROM coupons WHERE id = ? /*coupon-one*/').bind(id).first();
    return json({ ok: true, coupon: couponView(row) });
  }

  // ------------------------------------------------ 商店設定
  if (path === '/api/admin/settings' && request.method === 'GET') {
    return json({ settings: await getSettings(env, now) });
  }
  if (path === '/api/admin/settings' && request.method === 'PUT') {
    if (!(await hasV11(env, now))) return migrationRequired('商店設定');
    const rawBody = await request.json().catch(() => ({}));
    const body = rawBody.settings && typeof rawBody.settings === 'object'
      ? rawBody.settings : rawBody;
    const current = await getSettings(env, now);
    const next = { ...current };
    if (body.announcement !== undefined) {
      const a = body.announcement || {};
      const url = String(a.url || '').trim().slice(0, 500);
      if (url && !/^https?:\/\//.test(url)) {
        return json({ error: 'invalid_announcement_url', message: '公告連結須以 http(s):// 開頭。' }, 400);
      }
      next.announcement = {
        enabled: Boolean(a.enabled),
        text: String(a.text || '').trim().slice(0, 200), url,
      };
    }
    if (body.memberEnabled !== undefined) next.memberEnabled = Boolean(body.memberEnabled);
    if (body.memberTiers !== undefined) {
      if (!Array.isArray(body.memberTiers) || !body.memberTiers.length
          || body.memberTiers.length > 10) {
        return json({ error: 'invalid_member_tiers', message: '會員分級格式不正確。' }, 400);
      }
      const tiers = [];
      for (const t of body.memberTiers) {
        const thresholdTwd = Math.floor(Number(t.thresholdTwd));
        const rate = Number(t.rate);
        const name = String(t.name || '').trim().slice(0, 30);
        if (!Number.isFinite(thresholdTwd) || thresholdTwd < 0
            || !Number.isFinite(rate) || rate < 0.5 || rate > 1 || !name) {
          return json({ error: 'invalid_member_tiers',
            message: '每級需門檻、名稱與 0.5–1 的折扣率。' }, 400);
        }
        tiers.push({ thresholdTwd, rate, name });
      }
      tiers.sort((a, b) => a.thresholdTwd - b.thresholdTwd);
      next.memberTiers = tiers;
    }
    if (body.lowStockThreshold !== undefined) {
      const threshold = Math.floor(Number(body.lowStockThreshold));
      if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1000) {
        return json({ error: 'invalid_threshold', message: '低量門檻須為 0–1000。' }, 400);
      }
      next.lowStockThreshold = threshold;
    }
    if (body.usdtRate !== undefined) {
      const rate = Number(body.usdtRate);
      if (!Number.isFinite(rate) || rate <= 0 || rate > 1000) {
        return json({ error: 'invalid_usdt_rate',
          message: 'USDT 匯率須為大於 0 的數字（1 USDT = NT$X）。' }, 400);
      }
      next.usdtRate = rate;
    }
    if (body.usdtAddress !== undefined) {
      const address = normalizeTronAddress(body.usdtAddress);
      if (!address) {
        return json({ error: 'invalid_usdt_address',
          message: 'USDT 收款地址格式不正確（TRC20 地址為 T 開頭 34 字元）。' }, 400);
      }
      next.usdtAddress = address;
    }
    for (const key of ['announcement', 'memberEnabled', 'memberTiers',
      'lowStockThreshold', 'usdtRate', 'usdtAddress']) {
      if (body[key] !== undefined) await setSetting(env, key, next[key], now);
    }
    return json({ ok: true, settings: await getSettings(env, now) });
  }

  if (path === '/api/admin/test-notify' && request.method === 'POST') {
    const result = await notifyAdmin(env, '🔔 RM STUDIO 通知測試', [
      '這是測試通知，收到代表通知設定正常。',
      adminLink(env) ? `後台：${adminLink(env)}` : '',
    ]);
    return json({ ok: true, result,
      configured: {
        telegram: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
        email: Boolean(env.RESEND_API_KEY && env.NOTIFY_EMAIL),
      } });
  }

  // ------------------------------------------------ 黑名單
  if (path === '/api/admin/blacklist' || path.startsWith('/api/admin/blacklist/')) {
    if (!(await hasV13(env, now))) return migrationRequiredV13('黑名單');
    const blacklistView = (row) => ({ id: row.id, email: row.email,
      userUid: row.user_uid || null, reason: row.reason || '',
      createdAt: row.created_at });
    if (path === '/api/admin/blacklist' && request.method === 'GET') {
      const { results } = await env.DB.prepare(
        'SELECT * FROM blacklist ORDER BY created_at DESC /*blacklist*/').all();
      return json({ blacklist: results.map(blacklistView) });
    }
    if (path === '/api/admin/blacklist' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const email = String(body.email || '').trim().toLowerCase();
      const reason = String(body.reason || '').trim().slice(0, 300);
      const userUid = body.userUid ? String(body.userUid).trim().slice(0, 200) : null;
      if (!validEmail(email)) {
        return json({ error: 'invalid_email', message: '請填寫正確的 Email。' }, 400);
      }
      const existing = await env.DB.prepare(
        'SELECT * FROM blacklist WHERE lower(email) = lower(?) /*blacklist-one*/'
      ).bind(email).first();
      if (existing) {
        await env.DB.prepare(
          'UPDATE blacklist SET reason = ?, user_uid = COALESCE(?, user_uid) WHERE id = ? /*blacklist-update*/'
        ).bind(reason || existing.reason || '', userUid, existing.id).run();
        const row = await env.DB.prepare(
          'SELECT * FROM blacklist WHERE id = ? /*blacklist-by-id*/').bind(existing.id).first();
        return json({ ok: true, duplicate: true, entry: blacklistView(row) });
      }
      const id = crypto.randomUUID();
      await env.DB.prepare(
        `INSERT INTO blacklist (id, email, user_uid, reason, created_at)
         VALUES (?, ?, ?, ?, ?) /*blacklist-insert*/`
      ).bind(id, email, userUid, reason, now).run();
      const row = await env.DB.prepare(
        'SELECT * FROM blacklist WHERE id = ? /*blacklist-by-id*/').bind(id).first();
      return json({ ok: true, entry: blacklistView(row) }, 201);
    }
    const blacklistMatch = path.match(/^\/api\/admin\/blacklist\/([^/]+)$/);
    if (blacklistMatch && request.method === 'DELETE') {
      const res = await env.DB.prepare(
        'DELETE FROM blacklist WHERE id = ? /*blacklist-delete*/'
      ).bind(decodeURIComponent(blacklistMatch[1])).run();
      if ((res.meta?.changes ?? 0) !== 1) {
        return json({ error: 'blacklist_not_found' }, 404);
      }
      return json({ ok: true, deleted: decodeURIComponent(blacklistMatch[1]) });
    }
    return json({ error: 'not_found' }, 404);
  }

  // ------------------------------------------------ Telegram 按鈕啟用
  if (path === '/api/admin/telegram/enable-webhook' && request.method === 'POST') {
    if (!env.TELEGRAM_BOT_TOKEN) {
      return json({ error: 'telegram_not_configured',
        message: '尚未設定 TELEGRAM_BOT_TOKEN，請先在 Cloudflare 填入 bot token。' }, 400);
    }
    if (!env.TELEGRAM_CHAT_ID) {
      return json({ error: 'telegram_not_configured',
        message: '尚未設定 TELEGRAM_CHAT_ID，請先在 Cloudflare 填入 chat id。' }, 400);
    }
    const base = String(env.PUBLIC_API_BASE || '').replace(/\/$/, '');
    if (!base) {
      return json({ error: 'public_api_base_not_configured',
        message: '尚未設定 PUBLIC_API_BASE，無法註冊 webhook。' }, 400);
    }
    const url = `${base}/api/telegram/webhook`;
    const data = await telegramApi(env, 'setWebhook', {
      url,
      secret_token: await telegramWebhookSecret(env),
      allowed_updates: TELEGRAM_ALLOWED_UPDATES,
    });
    if (!data || !data.ok) {
      return json({ error: 'telegram_set_webhook_failed',
        message: `Telegram setWebhook 失敗：${data?.description || '連不上 Telegram'}。` }, 502);
    }
    try { await setSetting(env, STARS_WEBHOOK_SETTING_KEY, true, now); } catch { /* flag only */ }
    return json({ ok: true, url });
  }

  if (path === '/api/admin/stats' && request.method === 'GET') {
    return handleAdminStats(env, now);
  }

  if (path === '/api/admin/inventory' && request.method === 'GET') {
    return handleAdminInventoryList(env, request, now);
  }

  if (path === '/api/admin/inventory/batch' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const action = String(body.action || '');
    const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 500) : [];
    if (!['delete', 'disable', 'enable'].includes(action) || !ids.length) {
      return json({ error: 'invalid_batch', message: '批次操作參數不正確，請先勾選帳號再操作。' }, 400);
    }
    let done = 0;
    const skipped = [];
    for (const id of ids) {
      const r = action === 'delete'
        ? await deleteInventoryItem(env, id, now)
        : await patchInventoryItem(env, id, { disabled: action === 'disable' }, now);
      if (r.status === 200) done++;
      else skipped.push({ id, error: r.body.error, message: r.body.message || r.body.error });
    }
    return json({ ok: true, action, done, skipped });
  }

  const invItemMatch = path.match(/^\/api\/admin\/inventory\/([^/]+)$/);
  if (invItemMatch && ['GET', 'PATCH', 'DELETE'].includes(request.method)) {
    const id = decodeURIComponent(invItemMatch[1]);
    if (request.method === 'GET') {
      const row = await loadInventoryItem(env, id, now);
      if (!row) return json({ error: 'inventory_not_found' }, 404);
      return json({ item: inventoryView(row, await decryptInventoryRow(env, row), true) });
    }
    if (request.method === 'DELETE') {
      const r = await deleteInventoryItem(env, id, now);
      return json(r.body, r.status);
    }
    const body = await request.json().catch(() => ({}));
    const r = await patchInventoryItem(env, id, body, now);
    return json(r.body, r.status);
  }

  if (path === '/api/admin/inventory/bulk' && request.method === 'POST') {
    // Bulk import (CPM2 thousands of accounts): paste/upload lines of
    // account,password or account----password. Encrypted in batches,
    // deduped by account hash within the batch and against existing stock.
    const body = await request.json().catch(() => ({}));
    const productId = String(body.productId || '');
    const text = String(body.text || '');
    if (!productId || !text.trim()) {
      return json({ error: 'missing_product_or_text' }, 400);
    }
    const product = await env.DB.prepare(
      'SELECT id, fulfillment FROM products WHERE id = ?'
    ).bind(productId).first();
    if (!product) return json({ error: 'product_not_found' }, 404);
    if (isMadeToOrder(product)) {
      return json({ error: 'made_to_order_product', message: '此商品由客服逐單處理交付，不需匯入庫存。' }, 400);
    }
    const parsed = parseBulkInventory(text);
    if (parsed.entries.length > 20000) {
      return json({ error: 'too_many_rows', message: '單次匯入上限 20000 筆，請分批匯入。' }, 400);
    }
    const { results: existingRows } = await env.DB.prepare(
      'SELECT account_hash FROM inventory_items WHERE product_id = ? AND account_hash IS NOT NULL'
    ).bind(productId).all();
    const existingHashes = new Set(existingRows.map((r) => r.account_hash));
    let duplicatesExisting = 0;
    const toInsert = [];
    for (const entry of parsed.entries) {
      const hash = await accountHash(productId, entry.account);
      if (existingHashes.has(hash)) { duplicatesExisting++; continue; }
      existingHashes.add(hash);
      toInsert.push({ ...entry, hash });
    }
    let added = 0;
    const BATCH = 100;
    for (let i = 0; i < toInsert.length; i += BATCH) {
      const chunk = toInsert.slice(i, i + BATCH);
      const statements = [];
      for (const entry of chunk) {
        const cipher = await encryptText(env, JSON.stringify(
          { account: entry.account, password: entry.password }));
        statements.push(env.DB.prepare(
          `INSERT INTO inventory_items
             (id, product_id, payload_enc, payload_iv, status, account_hash, created_at)
           VALUES (?, ?, ?, ?, 'available', ?, ?)`
        ).bind(crypto.randomUUID(), productId, cipher.enc, cipher.iv, entry.hash, now));
      }
      if (typeof env.DB.batch === 'function') {
        await env.DB.batch(statements);
      } else {
        for (const stmt of statements) await stmt.run();
      }
      added += chunk.length;
    }
    if (added > 0) await notifyStockAlerts(env, [productId], now);
    return json({
      ok: true, productId, added,
      duplicatesInBatch: parsed.duplicatesInBatch,
      duplicatesExisting,
      invalid: parsed.errors.length,
      errors: parsed.errors.slice(0, 20),
      parsed: parsed.entries.length + parsed.duplicatesInBatch,
    }, 201);
  }

  if (path === '/api/admin/inventory' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const items = Array.isArray(body.items) ? body.items : [body];
    const ids = [];
    const addedProductIds = [];
    let duplicates = 0;
    for (const item of items) {
      const productId = String(item.productId || '');
      const payload = typeof item.payload === 'string'
        ? item.payload
        : JSON.stringify(item.payload ?? '');
      if (!productId || !payload || payload === '""') {
        return json({ error: 'missing_product_or_payload' }, 400);
      }
      const account = item.payload && typeof item.payload === 'object'
        ? String(item.payload.account || '').trim() : '';
      const hash = account ? await accountHash(productId, account) : null;
      if (hash) {
        const existing = await env.DB.prepare(
          'SELECT id FROM inventory_items WHERE product_id = ? AND account_hash = ? LIMIT 1'
        ).bind(productId, hash).first();
        if (existing) { duplicates++; continue; }
      }
      const cipher = await encryptText(env, payload);
      const id = crypto.randomUUID();
      await env.DB.prepare(
        `INSERT INTO inventory_items
           (id, product_id, payload_enc, payload_iv, status, account_hash, created_at)
         VALUES (?, ?, ?, ?, 'available', ?, ?)`
      ).bind(id, productId, cipher.enc, cipher.iv, hash, now).run();
      ids.push(id);
      if (!addedProductIds.includes(productId)) addedProductIds.push(productId);
    }
    if (ids.length) await notifyStockAlerts(env, addedProductIds, now);
    return json({ added: ids.length, duplicates, ids }, 201);
  }

  if (path === '/api/admin/orders' && request.method === 'GET') {
    const url = new URL(request.url);
    const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200);
    const v21 = await hasV21(env, now);
    const { results } = await env.DB.prepare(
      `SELECT o.id, o.product_id, o.email, o.contact, o.payment_method, o.amount_twd, o.total_twd,
              o.status, o.merchant_order_no, o.created_at, o.paid_at, o.udid, o.sign_tool,
              o.usdt_rate, o.usdt_amount, o.usdt_address, o.tx_id, o.usdt_verified, o.usdt_chain_amount, o.usdt_verify_note,
              o.redeem_code_id, rc.note AS redeem_note,
              ${v21 ? 'o.stars_amount, o.stars_invoice_url, o.stars_charge_id'
                : 'NULL AS stars_amount, NULL AS stars_invoice_url, NULL AS stars_charge_id'},
              o.payment_proof_enc, o.payment_proof_iv, o.proof_submitted_at
         FROM orders o LEFT JOIN redemption_codes rc ON rc.id = o.redeem_code_id
         ORDER BY o.created_at DESC LIMIT ?`
    ).bind(limit).all();
    const orders = [];
    for (const row of results) {
      const { payment_proof_enc, payment_proof_iv, ...rest } = row;
      let proof = null;
      if (payment_proof_enc && payment_proof_iv) {
        try {
          proof = JSON.parse(await decryptText(env, payment_proof_enc, payment_proof_iv));
        } catch { proof = { error: 'decrypt_failed' }; }
      }
      const { results: uploads } = await env.DB.prepare(
        `SELECT id, kind, content_type, size, slot_index, created_at, delete_after
           FROM proof_uploads WHERE order_id = ? ORDER BY slot_index ASC, created_at ASC`
      ).bind(rest.id).all();
      orders.push({
        ...rest, proof, proofUploads: uploads,
        signTool: rest.sign_tool || null,
        signToolLabel: signToolLabel(rest.sign_tool),
        starsAmount: rest.stars_amount ?? null,
        starsInvoiceUrl: rest.stars_invoice_url || null,
        starsChargeId: rest.stars_charge_id || null,
        starsPayment: rest.payment_method === 'stars' && rest.status === 'pending'
          ? starsPaymentView(rest) : null,
        deliveryFiles: (await listDeliveryFiles(env, rest.id)).map(deliveryFileView),
        subtotalTwd: rest.subtotal_twd ?? rest.amount_twd ?? rest.total_twd,
        memberDiscountTwd: rest.member_discount_twd ?? 0,
        couponDiscountTwd: rest.coupon_discount_twd ?? 0,
        couponCode: rest.coupon_code ?? null,
        items: await orderItemsView(env, rest, now),
        amountMismatch: Boolean(rest.usdt_verified === 'mismatch' || (proof && (
          (proof.method === 'bank' && Number(proof.amount) !== rest.total_twd)
          || (proof.method === 'usdt' && rest.usdt_amount != null
            && Number(proof.amount) < Number(rest.usdt_amount) - 1e-9)
          || (proof.method === 'apple' && Number(proof.totalAmount ?? 0) < rest.total_twd)))),
      });
    }
    return json({ orders });
  }

  if (path === '/api/admin/stock' && request.method === 'GET') {
    const { results } = await env.DB.prepare(
      `SELECT product_id, status, COUNT(*) AS c
         FROM inventory_items GROUP BY product_id, status`
    ).all();
    return json({ stock: results });
  }

  if (path === '/api/admin/expire' && request.method === 'POST') {
    return json(await expireReservations(env, now));
  }

  if (path === '/api/admin/export' && request.method === 'GET') {
    // Order/payment/delivery records for dispute evidence. Admin-only.
    // Proof is decrypted here for matching; treat the export as sensitive.
    const { results } = await env.DB.prepare(
      `SELECT o.id, o.product_id, o.email, o.contact, o.payment_method,
              o.amount_twd, o.fee_twd, o.total_twd, o.status,
              o.merchant_order_no, o.created_at, o.proof_submitted_at, o.udid, o.sign_tool,
              o.usdt_rate, o.usdt_amount, o.tx_id,
              o.paid_at, o.payment_proof_enc, o.payment_proof_iv,
              d.id AS delivery_id, d.inventory_item_id, d.viewed_at,
              d.created_at AS delivered_at
         FROM orders o
         LEFT JOIN deliveries d ON d.order_id = o.id
        ORDER BY o.created_at ASC`
    ).all();
    const records = [];
    for (const row of results) {
      const { payment_proof_enc, payment_proof_iv, ...rest } = row;
      let proof = null;
      if (payment_proof_enc && payment_proof_iv) {
        try {
          proof = JSON.parse(await decryptText(env, payment_proof_enc, payment_proof_iv));
        } catch { proof = { error: 'decrypt_failed' }; }
      }
      records.push({ ...rest, proof });
    }
    const format = new URL(request.url).searchParams.get('format') || 'json';
    if (format === 'csv') {
      const cols = ['id', 'product_id', 'email', 'contact', 'payment_method',
        'total_twd', 'status', 'merchant_order_no', 'created_at',
        'proof_submitted_at', 'paid_at', 'proof_payer_name', 'proof_last_five',
        'proof_amount', 'proof_paid_at_text', 'proof_serial', 'proof_serials', 'proof_apple_total',
        'delivery_id', 'inventory_item_id', 'delivered_at', 'viewed_at', 'udid', 'sign_tool',
        'usdt_rate', 'usdt_amount', 'tx_id'];
      const esc = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
      const lines = [cols.join(',')];
      for (const r of records) {
        lines.push([
          r.id, r.product_id, r.email, r.contact, r.payment_method, r.total_twd,
          r.status, r.merchant_order_no, r.created_at, r.proof_submitted_at,
          r.paid_at, r.proof?.payerName, r.proof?.lastFive, r.proof?.amount,
          r.proof?.paidAtText, r.proof?.serial,
          (r.proof?.entries || []).map((e) => `${e.serial} (${e.amount})`).join(' | '),
          r.proof?.totalAmount, r.delivery_id,
          r.inventory_item_id, r.delivered_at, r.viewed_at, r.udid, r.sign_tool,
          r.usdt_rate, r.usdt_amount, r.tx_id || r.proof?.txId,
        ].map(esc).join(','));
      }
      return new Response(lines.join('\n'), {
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="rm-studio-orders.csv"',
        },
      });
    }
    return json({ exportedAt: now, records });
  }

  if (path === '/api/admin/proof-cleanup' && request.method === 'POST') {
    return json(await cleanupProofUploads(env, now));
  }

  const proofFileMatch = path.match(/^\/api\/admin\/proof-uploads\/([^/]+)$/);
  if (proofFileMatch && (request.method === 'GET' || request.method === 'DELETE')) {
    const row = await env.DB.prepare(
      'SELECT id, order_id, kind, r2_key, content_type, size FROM proof_uploads WHERE id = ?'
    ).bind(decodeURIComponent(proofFileMatch[1])).first();
    if (!row) return json({ error: 'proof_upload_not_found' }, 404);
    if (request.method === 'DELETE') {
      await deleteProofUpload(env, row);
      return json({ ok: true, deleted: row.id });
    }
    if (!env.PROOFS) return json({ error: 'proof_storage_not_configured', message: '證明圖片儲存尚未設定，請聯絡客服協助。' }, 503);
    const body = await proofGetBody(env, row.r2_key);
    if (!body) return json({ error: 'proof_object_missing' }, 404);
    return new Response(body, {
      headers: {
        'content-type': row.content_type,
        'content-length': String(row.size),
        'content-disposition': `inline; filename="proof-${row.kind}"`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  const deliveryFileUploadMatch = path.match(/^\/api\/admin\/orders\/([^/]+)\/delivery-files$/);
  if (deliveryFileUploadMatch && request.method === 'POST') {
    if (!env.PROOFS) return json({ error: 'file_storage_not_configured' }, 503);
    const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
      .bind(decodeURIComponent(deliveryFileUploadMatch[1])).first();
    if (!order) return json({ error: 'order_not_found' }, 404);
    if (!['procuring', 'delivered', 'paid'].includes(order.status)) {
      return json({ error: 'order_not_procuring',
        message: '訂單尚未進入客服處理中，請先確認收款再上傳交付檔案。' }, 409);
    }
    const form = await request.formData().catch(() => null);
    if (!form) return json({ error: 'invalid_form', message: '上傳資料不完整，請重新選擇圖片再送出。' }, 400);
    const file = form.get('file');
    if (!file || typeof file.arrayBuffer !== 'function') {
      return json({ error: 'missing_file', message: '請選擇要上傳的交付檔案。' }, 400);
    }
    if (file.size > DELIVERY_FILE_MAX_BYTES) {
      return json({ error: 'file_too_large', maxBytes: DELIVERY_FILE_MAX_BYTES,
        message: '交付檔案超過 5MB 上限。' }, 413);
    }
    const safe = sanitizeDeliveryFilename(file.name);
    if (!safe) {
      return json({ error: 'invalid_file_type',
        message: '只接受 .p12／.mobileprovision／.zip／.txt 交付檔案。' }, 400);
    }
    let orderItemId = String(form.get('orderItemId') || '').trim() || null;
    if (orderItemId) {
      const items = await loadOrderItems(env, order.id, now);
      if (!items.some((i) => i.id === orderItemId)) {
        return json({ error: 'order_item_not_found', message: '找不到要交付的品項。' }, 404);
      }
    }
    const existing = await listDeliveryFiles(env, order.id);
    if (existing.length >= MAX_DELIVERY_FILES_PER_ORDER) {
      return json({ error: 'too_many_files',
        message: `每筆訂單最多 ${MAX_DELIVERY_FILES_PER_ORDER} 個交付檔案，請先刪除舊檔。` }, 429);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!bytes.length) return json({ error: 'missing_file' }, 400);
    if (bytes.length > DELIVERY_FILE_MAX_BYTES) {
      return json({ error: 'file_too_large', maxBytes: DELIVERY_FILE_MAX_BYTES }, 413);
    }
    const { cipher, iv } = await encryptBytes(env, bytes);
    const id = crypto.randomUUID();
    const storageKey = `delivery-files/${order.id}/${randomTokenHex(16)}`;
    await proofPut(env, storageKey, cipher, 'application/octet-stream');
    try {
      await env.DB.prepare(
        `INSERT INTO delivery_files
           (id, order_id, order_item_id, filename, ext, content_type, size, storage_key, iv, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) /*delivery-file-insert*/`
      ).bind(id, order.id, orderItemId, safe.filename, safe.ext, safe.contentType,
        bytes.length, storageKey, iv, now).run();
    } catch (err) {
      try { await env.PROOFS.delete(storageKey); } catch { /* ignore */ }
      throw err;
    }
    return json({ ok: true, file: deliveryFileView({ id, order_item_id: orderItemId,
      filename: safe.filename, ext: safe.ext, size: bytes.length, created_at: now }) }, 201);
  }

  const deliveryFileDeleteMatch = path.match(/^\/api\/admin\/delivery-files\/([^/]+)$/);
  if (deliveryFileDeleteMatch && request.method === 'DELETE') {
    let row = null;
    try {
      row = await env.DB.prepare(
        'SELECT id, storage_key FROM delivery_files WHERE id = ? /*delivery-file-del-one*/'
      ).bind(decodeURIComponent(deliveryFileDeleteMatch[1])).first();
    } catch { row = null; }
    if (!row) return json({ error: 'file_not_found' }, 404);
    if (env.PROOFS && row.storage_key) {
      try { await env.PROOFS.delete(row.storage_key); } catch { /* metadata still removed */ }
    }
    await env.DB.prepare('DELETE FROM delivery_files WHERE id = ? /*delivery-file-delete*/')
      .bind(row.id).run();
    return json({ ok: true, deleted: row.id });
  }

  const fulfillMatch = path.match(/^\/api\/admin\/orders\/([^/]+)\/fulfill$/);
  if (fulfillMatch && request.method === 'POST') {
    // Made-to-order (Disney+): admin pastes the delivery payload per unit;
    // cart orders fulfill one orderItemId at a time.
    const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
      .bind(decodeURIComponent(fulfillMatch[1])).first();
    if (!order) return json({ error: 'order_not_found' }, 404);
    if (order.status === 'delivered') return json({ ok: true, duplicate: true });
    const body = await request.json().catch(() => ({}));
    const payloadText = typeof body.payload === 'string'
      ? body.payload.trim()
      : (body.payload ? JSON.stringify(body.payload) : '');
    const items = await loadOrderItems(env, order.id, now);
    // 文字交付與檔案交付可並存：已上傳交付檔案時文字可留空
    // （只要證書檔案時文字寫密碼、選工具時貼安裝連結）。
    const uploadedFiles = await listDeliveryFiles(env, order.id);
    const targetItemId = body.orderItemId ? String(body.orderItemId) : null;
    const hasFiles = uploadedFiles.some((f) => !f.order_item_id
      || !targetItemId || f.order_item_id === targetItemId);
    if ((!payloadText || payloadText === '{}') && !hasFiles) {
      return json({ error: 'missing_payload',
        message: '請填寫交付內容，或先上傳交付檔案（p12／描述檔／zip）。' }, 400);
    }
    if (!items.length) {
      if (order.status !== 'procuring') {
        return json({ error: 'order_not_procuring', message: '訂單尚未進入客服處理中，請先確認收款。' }, 409);
      }
      const result = await createDelivery(env, order, now, { payloadText });
      if (result.delivered) {
        await env.DB.prepare(
          `UPDATE orders SET status = 'delivered',
             paid_at = COALESCE(paid_at, ?), delivery_token_hash = ?
            WHERE id = ?`
        ).bind(now, result.tokenHash, order.id).run();
      }
      return json({ ok: true, orderId: order.id, ...result });
    }
    const item = body.orderItemId
      ? items.find((i) => i.id === String(body.orderItemId))
      : items.find((i) => i.status === 'procuring');
    if (!item) return json({ error: 'order_item_not_found', message: '找不到要交付的品項。' }, 404);
    if (item.status === 'delivered') return json({ ok: true, duplicate: true, orderId: order.id });
    if (item.status !== 'procuring') {
      return json({ error: 'order_not_procuring', message: '此品項尚未進入客服處理中，請先確認收款。' }, 409);
    }
    const result = await createDelivery(env, order, now,
      { payloadText, orderItemId: item.id });
    if (result.delivered || result.duplicate) {
      await env.DB.prepare(
        `UPDATE order_items SET status = 'delivered', delivery_id = ?
          WHERE id = ? /*order-item-delivered*/`
      ).bind(result.deliveryId || item.delivery_id || null, item.id).run();
    }
    const status = await refreshOrderStatus(env, order, now);
    return json({ ok: true, orderId: order.id, orderItemId: item.id, status, ...result });
  }

  const confirmMatch = path.match(/^\/api\/admin\/orders\/([^/]+)\/confirm$/);
  if (confirmMatch && request.method === 'POST') {
    const r = await confirmOrderCore(env, decodeURIComponent(confirmMatch[1]), now);
    return json(r.body, r.status);
  }

  const rejectMatch = path.match(/^\/api\/admin\/orders\/([^/]+)\/reject$/);
  if (rejectMatch && request.method === 'POST') {
    const r = await rejectOrderCore(env, decodeURIComponent(rejectMatch[1]), now);
    return json(r.body, r.status);
  }

  return json({ error: 'not_found' }, 404);
}

// Confirm/reject core shared by the admin routes and the Telegram
// inline-button webhook. Idempotent exactly like the admin routes were.
async function confirmOrderCore(env, orderId, now) {
  const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
    .bind(orderId).first();
  if (!order) return { status: 404, body: { error: 'order_not_found' } };
  if (order.status === 'rejected' || order.status === 'failed') {
    return { status: 409, body: { error: 'order_closed',
      orderId: order.id, merchantOrderNo: order.merchant_order_no, orderStatus: order.status } };
  }
  // Only an order with submitted proof may be confirmed. Already-confirmed
  // states stay idempotent (duplicate tap returns the original result).
  if (!['awaiting_confirmation', 'delivered', 'procuring', 'paid',
        'paid_out_of_stock'].includes(order.status)) {
    return { status: 409, body: { error: 'order_not_awaiting_confirmation',
      message: '此訂單尚未送出付款證明，不能確認收款。',
      orderId: order.id, merchantOrderNo: order.merchant_order_no, orderStatus: order.status } };
  }
  const result = await deliverPaidOrder(env, order, now);
  const fresh = await env.DB.prepare('SELECT status FROM orders WHERE id = ?')
    .bind(order.id).first();
  return { status: 200, body: { ok: true, orderId: order.id,
    merchantOrderNo: order.merchant_order_no,
    orderStatus: fresh?.status || result.status || order.status, ...result } };
}

async function rejectOrderCore(env, orderId, now) {
  const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
    .bind(orderId).first();
  if (!order) return { status: 404, body: { error: 'order_not_found' } };
  if (order.status === 'delivered') {
    return { status: 409, body: { error: 'already_delivered',
      orderId: order.id, merchantOrderNo: order.merchant_order_no, orderStatus: order.status } };
  }
  if (order.status === 'rejected') {
    return { status: 200, body: { ok: true, duplicate: true, orderId: order.id,
      merchantOrderNo: order.merchant_order_no, orderStatus: 'rejected' } };
  }
  await env.DB.prepare("UPDATE orders SET status = ? WHERE id = ?")
    .bind('rejected', order.id).run();
  await env.DB.prepare(
    'UPDATE proof_uploads SET delete_after = ? WHERE order_id = ?'
  ).bind(now + PROOF_RETENTION_MS, order.id).run();
  await returnCouponForOrder(env, order.id, now);
  if (await hasV11(env, now)) {
    await env.DB.prepare(
      `UPDATE order_items SET status = 'cancelled'
        WHERE order_id = ? AND status IN ('pending','reserved','procuring')
        /*order-items-cancel*/`
    ).bind(order.id).run();
  }
  // Release the reserved item so it can be sold again.
  const released = await env.DB.prepare(
    `UPDATE inventory_items
        SET status = 'available', reserved_order_id = NULL, reserved_until = NULL
      WHERE reserved_order_id = ? AND status = 'reserved'`
  ).bind(order.id).run();
  return { status: 200, body: { ok: true, orderId: order.id,
    merchantOrderNo: order.merchant_order_no, orderStatus: 'rejected',
    released: released.meta?.changes ?? 0 } };
}

// Telegram Stars 付款驗證：payload 必須是本店星星訂單、幣別 XTR、金額與
// 下單時鎖定的 stars_amount 完全一致。回 {order} 或 {reason}（中文）。
async function loadStarsOrderForPayment(env, payload, currency, totalAmount) {
  const orderId = String(payload || '');
  if (!orderId) return { reason: '訂單不存在，請回商店重新下單。' };
  const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
    .bind(orderId).first();
  if (!order || order.payment_method !== 'stars') {
    return { reason: '訂單不存在，請回商店重新下單。' };
  }
  if (currency !== 'XTR' || Number(totalAmount) !== Number(order.stars_amount)) {
    return { order, reason: '付款金額與訂單應付星星數不符，請回商店確認後重新付款。' };
  }
  return { order };
}

// pre_checkout_query：客人按下付款後 Telegram 先問 bot 是否接受，必須在
// 10 秒內 answerPreCheckoutQuery。訂單 pending 且未逾期才放行。
async function handleStarsPreCheckout(env, query, now) {
  const answer = async (ok, errorMessage) => {
    await telegramApi(env, 'answerPreCheckoutQuery', {
      pre_checkout_query_id: query.id, ok,
      ...(ok ? {} : { error_message: errorMessage }),
    });
    return json({ ok: true, action: 'pre_checkout', accepted: ok });
  };
  const { order, reason } = await loadStarsOrderForPayment(
    env, query.invoice_payload, query.currency, query.total_amount);
  if (!order || reason) return answer(false, reason);
  if (order.status !== 'pending') {
    return answer(false, '此訂單已付款或已取消，請回商店訂單頁查看狀態，不要重複付款。');
  }
  if (order.expires_at < now) {
    return answer(false, '此訂單已逾期取消，請回商店重新下單。');
  }
  return answer(true);
}

// successful_payment：星星已扣款。驗證通過且訂單 pending 就原子標記
// awaiting_confirmation 並走 confirmOrderCore 自動發號；同 charge_id
// 重複 webhook 冪等不重發；已交付但不同 charge_id（重複付款）不發號、
// 通知管理員人工退款；金額不符不發號並通知管理員。
async function handleStarsSuccessfulPayment(env, payment, now) {
  const chargeId = String(payment.telegram_payment_charge_id || '');
  const { order, reason } = await loadStarsOrderForPayment(
    env, payment.invoice_payload, payment.currency, payment.total_amount);
  if (!order) {
    await notifyAdmin(env, '⚠️ RM STUDIO Telegram 星星付款查無訂單', [
      `payload：${String(payment.invoice_payload || '')}`,
      `金額：${payment.total_amount} ${payment.currency || ''}`,
      chargeId ? `Stars 交易編號：${chargeId}` : '',
      '請人工核對，必要時以 refundStarPayment 退回原 Telegram 帳號。',
    ]);
    return json({ ok: true, action: 'stars_payment', ignored: true });
  }
  if (reason || !chargeId) {
    await notifyAdmin(env, '⚠️ RM STUDIO Telegram 星星付款金額不符，未發號',
      orderNotifyLines(env, { ...order, stars_charge_id: chargeId || null })
        .concat([`收到：${payment.total_amount} ${payment.currency || ''}`,
          '請人工核對，必要時退回原 Telegram 帳號。']));
    return json({ ok: true, action: 'stars_payment', orderId: order.id,
      mismatch: true });
  }
  if (order.stars_charge_id && order.stars_charge_id === chargeId) {
    // 同一筆付款重送 webhook：已交付直接冪等回覆；還卡在待確認（上次
    // 發號中斷）就再跑一次確認，deliverPaidOrder 本身冪等不重發。
    if (order.status === 'awaiting_confirmation') {
      const r = await confirmOrderCore(env, order.id, now);
      return json({ ok: true, action: 'stars_payment', orderId: order.id,
        duplicate: true, status: r.body.orderStatus || order.status });
    }
    return json({ ok: true, action: 'stars_payment', orderId: order.id,
      duplicate: true, status: order.status });
  }
  if (order.status !== 'pending' || order.stars_charge_id) {
    await notifyAdmin(env, '⚠️ RM STUDIO Telegram 星星重複付款，需人工退款',
      orderNotifyLines(env, { ...order, stars_charge_id: chargeId })
        .concat(['此訂單已處理或已交付，本次付款未重複發號，請人工退款退回原 Telegram 帳號。']));
    return json({ ok: true, action: 'stars_payment', orderId: order.id,
      duplicatePayment: true, status: order.status });
  }
  const claim = await env.DB.prepare(
    `UPDATE orders SET status = 'awaiting_confirmation', stars_charge_id = ?
      WHERE id = ? AND status = 'pending' AND stars_charge_id IS NULL
      /*stars-payment-claim*/`).bind(chargeId, order.id).run();
  if ((claim.meta?.changes ?? 0) !== 1) {
    const fresh = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
      .bind(order.id).first();
    if (fresh?.stars_charge_id === chargeId) {
      return json({ ok: true, action: 'stars_payment', orderId: order.id,
        duplicate: true, status: fresh.status });
    }
    await notifyAdmin(env, '⚠️ RM STUDIO Telegram 星星重複付款，需人工退款',
      orderNotifyLines(env, { ...(fresh || order), stars_charge_id: chargeId })
        .concat(['此訂單已處理或已交付，本次付款未重複發號，請人工退款退回原 Telegram 帳號。']));
    return json({ ok: true, action: 'stars_payment', orderId: order.id,
      duplicatePayment: true, status: fresh?.status || order.status });
  }
  const r = await confirmOrderCore(env, order.id, now);
  const status = r.body.orderStatus || order.status;
  await notifyAdmin(env, '⭐ RM STUDIO Telegram 星星已收款',
    orderNotifyLines(env, { ...order, stars_charge_id: chargeId, status })
      .concat([status === 'delivered' ? '已自動發號。'
        : status === 'paid_out_of_stock' ? '⚠️ 已收款但缺貨，待人工處理。'
        : `狀態：${status}`]));
  return json({ ok: true, action: 'stars_payment', orderId: order.id, status });
}

// Telegram webhook. Authenticated by the secret_token header (derived from
// the bot token); inline-button callbacks additionally require the chat id
// matching env.TELEGRAM_CHAT_ID before any order action runs. Stars
// pre_checkout_query / successful_payment are validated against the order
// row (payload + amount + currency) instead of a chat id.
async function handleTelegramWebhook(env, request, now) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    return json({ error: 'telegram_not_configured' }, 401);
  }
  const expected = await telegramWebhookSecret(env);
  const provided = request.headers.get('x-telegram-bot-api-secret-token') || '';
  if (!provided || provided !== expected) {
    return json({ error: 'invalid_secret' }, 401);
  }
  const update = await request.json().catch(() => ({}));
  if (update.pre_checkout_query) {
    return handleStarsPreCheckout(env, update.pre_checkout_query, now);
  }
  if (update.message?.successful_payment) {
    return handleStarsSuccessfulPayment(
      env, update.message.successful_payment, now);
  }
  const cb = update.callback_query;
  if (!cb) return json({ ok: true, ignored: true });
  const chatId = cb.message?.chat?.id;
  if (String(chatId) !== String(env.TELEGRAM_CHAT_ID)) {
    return json({ ok: true, ignored: true });
  }
  const [action, orderId] = String(cb.data || '').split(':');
  if (!['confirm', 'reject'].includes(action) || !orderId) {
    await telegramApi(env, 'answerCallbackQuery',
      { callback_query_id: cb.id, text: '無法辨識的操作' });
    return json({ ok: true, ignored: true });
  }
  const r = action === 'confirm'
    ? await confirmOrderCore(env, orderId, now)
    : await rejectOrderCore(env, orderId, now);
  const orderNo = r.body.merchantOrderNo || orderId;
  let text;
  if (r.status !== 200) {
    text = `⚠️ 操作失敗（${r.body.error || r.status}）\n訂單：${orderNo}`
      + (r.body.orderStatus ? `\n狀態：${r.body.orderStatus}` : '');
  } else if (action === 'confirm') {
    text = r.body.duplicate
      ? `ℹ️ 此訂單已處理過\n訂單：${orderNo}\n狀態：${r.body.orderStatus}`
      : `✅ 已確認收款${r.body.procuring ? '，進入客服處理中' : '並發號'}`
        + `\n訂單：${orderNo}\n狀態：${r.body.orderStatus}`;
    if (r.body.outOfStock) {
      text = `⚠️ 已確認收款但缺貨，待人工處理\n訂單：${orderNo}\n狀態：${r.body.orderStatus}`;
    }
  } else {
    text = r.body.duplicate
      ? `ℹ️ 此訂單已拒絕過\n訂單：${orderNo}\n狀態：rejected`
      : `❌ 已拒絕訂單\n訂單：${orderNo}\n狀態：rejected`;
  }
  await telegramApi(env, 'answerCallbackQuery',
    { callback_query_id: cb.id, text: text.split('\n')[0].slice(0, 190) });
  const messageId = cb.message?.message_id;
  const original = cb.message?.text || '';
  let edited = null;
  if (messageId) {
    edited = await telegramApi(env, 'editMessageText', {
      chat_id: env.TELEGRAM_CHAT_ID, message_id: messageId,
      text: original ? `${original}\n\n${text}` : text,
    });
  }
  if (!edited || !edited.ok) {
    await telegramApi(env, 'sendMessage',
      { chat_id: env.TELEGRAM_CHAT_ID, text });
  }
  return json({ ok: true, action, orderId, status: r.body.orderStatus || null });
}

// ------------------------------------------------------------------ router

export async function handleRequest(request, env, now = Date.now()) {
  const url = new URL(request.url);
  const path = url.pathname;
  const cors = corsHeaders(env, request);
  const withCors = (res) => {
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  };

  try {
    if (request.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }));
    if (path === '/health') return withCors(json({ ok: true, service: 'rm-studio-store' }));

    if (path === '/api/products' && request.method === 'GET') {
      // 效能：以前逐商品查庫存（13 商品 = 13+ 次循序 D1 查詢，實測約 5 秒）。
      // 改單一 JOIN 查詢算庫存，探測/settings/stars 並行。
      const [v11, v13, notDisabled, settings, stars] = await Promise.all([
        hasV11(env, now), hasV13(env, now), notDisabledSql(env, now),
        getSettings(env, now), starsEnabled(env, now),
      ]);
      const { results } = await env.DB.prepare(
        `SELECT p.id, p.name, p.variant_label, p.price_twd, p.fulfillment
           ${v11 ? ', p.description' : ", '' AS description"}
           ${v13 ? ', p.sale_price_twd, p.sale_start_at, p.sale_end_at'
             : ', NULL AS sale_price_twd, NULL AS sale_start_at, NULL AS sale_end_at'}
           , COUNT(i.id) AS stock_count
           FROM products p
           LEFT JOIN inventory_items i ON i.product_id = p.id
             AND (i.status = 'available'
               OR (i.status = 'reserved' AND i.reserved_until < ?))${notDisabled.replace(/disabled/g, 'i.disabled')}
           WHERE p.active = 1
           GROUP BY p.id ORDER BY p.sort ASC /*products*/`
      ).bind(now).all();
      const products = results.map((p) => {
        const madeToOrder = isMadeToOrder(p);
        const { stock_count, ...rest } = p;
        return {
          ...rest,
          description: p.description || '',
          fulfillment: madeToOrder ? 'made_to_order' : 'stock',
          salePriceTwd: p.sale_price_twd ?? null,
          saleStartAt: p.sale_start_at ?? null,
          saleEndAt: p.sale_end_at ?? null,
          effectivePriceTwd: effectivePrice(p, now),
          stockAvailable: madeToOrder ? null : (stock_count ?? 0),
        };
      });
      const announcement = settings.announcement?.enabled && settings.announcement.text
        ? settings.announcement : null;
      return withCors(json({ products, announcement, starsEnabled: stars }));
    }

    if (path === '/api/quote' && request.method === 'POST') {
      const { user, error } = await requireUser(env, request, now);
      if (error) return withCors(error);
      const body = await request.json().catch(() => ({}));
      const itemsInput = normalizeItemsInput(body);
      if (!itemsInput) {
        return withCors(json({ error: 'missing_product', message: '購物車是空的或數量不正確。' }, 400));
      }
      const priced = await priceCart(env, user, itemsInput, body.couponCode, now);
      if (priced.error) return withCors(priced.error);
      return withCors(json(quoteView(priced)));
    }

    if (path === '/api/orders' && request.method === 'POST') {
      // Forced login: ordering requires a valid Firebase ID token.
      const { user, error } = await requireUser(env, request, now);
      if (error) return withCors(error);
      const body = await request.json().catch(() => ({}));
      return withCors(await createOrder(env, body, now, user));
    }

    if (path === '/api/redeem/preview' && request.method === 'POST') {
      return withCors(await handleRedeemPreview(env, request, now));
    }

    if (path === '/api/redeem' && request.method === 'POST') {
      return withCors(await handleRedeem(env, request, now));
    }

    if (path === '/api/stock-alerts' && request.method === 'POST') {
      return withCors(await handleStockAlert(env, request, now));
    }

    if (path === '/api/telegram/webhook' && request.method === 'POST') {
      return await handleTelegramWebhook(env, request, now);
    }

    if (path === '/api/my/orders' && request.method === 'GET') {
      return withCors(await handleMyOrders(env, request, now));
    }

    const statusMatch = path.match(/^\/api\/orders\/([^/]+)\/status$/);
    if (statusMatch && request.method === 'GET') {
      return withCors(await handleOrderStatus(
        env, decodeURIComponent(statusMatch[1]), url.searchParams.get('email'),
        url.searchParams.get('orderToken') || url.searchParams.get('token') || '',
        request, now));
    }

    const instrMatch = path.match(/^\/api\/orders\/([^/]+)\/payment-instructions$/);
    if (instrMatch && request.method === 'GET') {
      return withCors(await handlePaymentInstructions(
        env, decodeURIComponent(instrMatch[1]), url.searchParams.get('token')));
    }

    const proofImageMatch = path.match(/^\/api\/orders\/([^/]+)\/proof-image$/);
    if (proofImageMatch && request.method === 'POST') {
      return withCors(await handleProofImageUpload(
        env, decodeURIComponent(proofImageMatch[1]), request, now));
    }

    const proofMatch = path.match(/^\/api\/orders\/([^/]+)\/payment-proof$/);
    if (proofMatch && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      return withCors(await handlePaymentProof(
        env, decodeURIComponent(proofMatch[1]), body, now, request));
    }

    // [未啟用 / future] NewebPay webhook — dormant until gateway is enabled.
    if (path === '/api/payments/newebpay/notify' && request.method === 'POST') {
      return await handleNewebPayNotify(env, request, now);
    }

    const deliveryFileMatch = path.match(/^\/api\/delivery\/([^/]+)\/files\/([^/]+)$/);
    if (deliveryFileMatch && request.method === 'GET') {
      return withCors(await handleDeliveryFileDownload(env,
        decodeURIComponent(deliveryFileMatch[1]),
        decodeURIComponent(deliveryFileMatch[2])));
    }
    const deliveryMatch = path.match(/^\/api\/delivery\/([^/]+)$/);
    if (deliveryMatch && request.method === 'GET') {
      return withCors(await handleDelivery(env, decodeURIComponent(deliveryMatch[1]), now));
    }

    if (path.startsWith('/api/admin/')) {
      return withCors(await handleAdmin(env, request, path, now));
    }

    return withCors(json({ error: 'not_found' }, 404));
  } catch (err) {
    console.error('internal_error', err);
    return withCors(json({ error: 'internal_error', message: '伺服器忙碌，請稍後再試。' }, 500));
  }
}

export default {
  fetch(request, env) {
    return handleRequest(request, env, Date.now());
  },
  async scheduled(_event, env) {
    const now = Date.now();
    await expireReservations(env, now);
    // Delete proof images past delete_after (delivery + 30 days etc.).
    await cleanupProofUploads(env, now);
    // Daily low-stock sweep (deduped per product per Taipei day).
    try {
      const { results } = await env.DB.prepare(
        "SELECT id FROM products WHERE active = 1 AND fulfillment = 'stock' /*lowstock-products*/"
      ).all();
      await checkLowStock(env, results.map((r) => r.id), now);
    } catch { /* settings table may not exist yet */ }
    // Retry pending 到貨通知 (e.g. email failed at import time).
    try {
      if (await hasV13(env, now)) {
        const { results } = await env.DB.prepare(
          `SELECT DISTINCT product_id FROM stock_alerts
            WHERE notified_at IS NULL /*stock-alert-products*/`
        ).all();
        await notifyStockAlerts(env, results.map((r) => r.product_id), now);
      }
    } catch { /* stock_alerts may not exist yet */ }
  },
};
