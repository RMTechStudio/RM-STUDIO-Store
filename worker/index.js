// RM STUDIO store — Cloudflare Worker backend skeleton (v2026.12.12-9)
//
// Semi-automatic digital-goods flow (launch payment methods: 銀行匯款 / Apple 點數):
//   POST /api/orders                     (Firebase ID token) create order + reserve item
//   GET  /api/my/orders                  (Firebase ID token) signed-in user's orders
//   POST /api/orders/:id/proof-image     buyer uploads 匯款明細截圖 / Apple 序號照片 (private R2, order token)
//   POST /api/orders/:id/payment-proof   buyer submits 匯款姓名/末五碼/金額/時間 or Apple 手打序號 (encrypted);
//                                        rejected unless the proof image was uploaded first
//   POST /api/admin/orders/:id/confirm   (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) 確認收款 -> claim item -> delivery token
//   POST /api/admin/orders/:id/reject    (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) 取消/拒絕 -> release reservation
//   POST /api/payments/newebpay/notify   [未啟用/future] gateway webhook, dormant until NewebPay is enabled
//   GET  /api/orders/:id/status?email=   buyer polls status / retrieves delivery link
//   GET  /api/delivery/:token            one-time reveal of the delivered payload
//   GET  /api/products                   catalog + live stock counts
//   POST /api/admin/inventory            (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) add encrypted inventory
//   POST /api/admin/inventory/bulk       (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) bulk import account/password lines, deduped
//   POST /api/admin/orders/:id/fulfill   (admin: ADMIN_TOKEN or verified ADMIN_EMAILS Firebase account) made-to-order: paste per-order payload -> delivery link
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
//
// Secrets come ONLY from env (wrangler secret / .dev.vars). Nothing real is
// hard-coded here. See ../.dev.vars.example and ../../README.md.

const PAYMENT_METHODS = new Set(['bank', 'apple']); // 銀行匯款 / Apple 點數 (launch methods)
const DEFAULT_RESERVE_MINUTES = 30;
const PROOF_HOLD_HOURS = 24; // reservation extension once payment proof is submitted
const PROOF_IMAGE_MAX_BYTES = 8 * 1024 * 1024; // 8MB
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
const PROOF_KIND_BY_METHOD = { bank: 'bank_receipt', apple: 'apple_serial' };
const APPLE_POINTS_DEFAULT_INFO =
  'Apple 點數可於超商機台購買，選「自訂金額」可買 NT$50–6000（也有 NT$300 面額）。'
  + '建議自訂金額與訂單金額一致最方便；若用多張小額點數（例如多張 NT$50），'
  + '請在訂單頁逐張填寫序號、面額並上傳每張序號照片，面額合計須達訂單金額。';

// Disney+ is fulfilled per-order by customer service after payment is
// confirmed (no pre-stocked inventory); CPM2 is stocked and auto-delivered.
// Customer-facing copy must only say 客服處理交付 / 客服處理中 for Disney+.
function isMadeToOrder(productOrOrder) {
  if (!productOrOrder) return false;
  if (productOrOrder.fulfillment) return productOrOrder.fulfillment === 'made_to_order';
  return String(productOrOrder.product_id || productOrOrder.id || '').startsWith('disney-');
}

// ---------------------------------------------------------------- utilities

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

function corsHeaders(env, request) {
  const allowed = (env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim());
  const origin = request.headers.get('origin') || '';
  const allowOrigin = allowed.includes('*') ? '*' : (allowed.includes(origin) ? origin : allowed[0]);
  return {
    'access-control-allow-origin': allowOrigin,
    'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization',
  };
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
  const { results } = await env.DB.prepare(
    `SELECT o.id, o.product_id, o.email, o.payment_method, o.total_twd,
            o.status, o.created_at, o.expires_at,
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
      status: o.status,
      createdAt: o.created_at,
      expiresAt: o.expires_at,
    };
    if (o.status === 'delivered') {
      const delivery = await env.DB.prepare(
        'SELECT token_enc, token_iv, viewed_at FROM deliveries WHERE order_id = ?'
      ).bind(o.id).first();
      if (delivery && !delivery.viewed_at) {
        out.deliveryToken = await decryptText(env, delivery.token_enc, delivery.token_iv);
      } else if (delivery) {
        out.deliveryViewed = true;
      }
    }
    orders.push(out);
  }
  return json({ user: { uid: user.uid, email: user.email }, orders });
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

async function createOrder(env, body, now, user) {
  const productId = String(body.productId || '');
  // Email always comes from the verified Firebase ID token, never the body.
  const email = user.email;
  const contact = String(body.contact || '').trim().slice(0, 200);
  const paymentMethod = String(body.paymentMethod || '');
  if (!productId) return json({ error: 'missing_product' }, 400);
  if (!validEmail(email)) return json({ error: 'invalid_email' }, 400);
  if (!PAYMENT_METHODS.has(paymentMethod)) return json({ error: 'invalid_payment_method' }, 400);

  await expireReservations(env, now);

  const product = await env.DB.prepare(
    'SELECT id, name, variant_label, price_twd, active, fulfillment FROM products WHERE id = ?'
  ).bind(productId).first();
  if (!product || product.active !== 1 || product.price_twd <= 0) {
    return json({ error: 'product_not_available' }, 404);
  }

  const reserveMinutes = Number(env.RESERVE_MINUTES || DEFAULT_RESERVE_MINUTES);
  const expiresAt = now + reserveMinutes * 60 * 1000;
  const orderId = crypto.randomUUID();

  const madeToOrder = isMadeToOrder(product);
  // Made-to-order (Disney+): no stock check / reservation — the order is
  // accepted, and customer service fulfills it after payment confirmation.
  const itemId = madeToOrder
    ? null
    : await reserveOneItem(env, productId, orderId, expiresAt, now);
  if (!madeToOrder && !itemId) {
    // Out of stock: no order is created and the buyer is never charged.
    return json({ error: 'out_of_stock', message: '目前庫存不足，請稍後再試或聯絡客服。' }, 409);
  }

  const feeTwd = 0; // 銀行匯款 / Apple 點數: no extra fee charged to buyer
  const order = {
    id: orderId,
    product_id: productId,
    email,
    contact,
    payment_method: paymentMethod,
    amount_twd: product.price_twd,
    fee_twd: feeTwd,
    total_twd: product.price_twd + feeTwd,
    status: 'pending',
    user_uid: user.uid,
    merchant_order_no: ('RM' + now.toString(36) + randomTokenHex(4)).toUpperCase().slice(0, 30),
    created_at: now,
    expires_at: expiresAt,
  };

  const orderToken = randomTokenHex(24);
  order.order_token_hash = await sha256Hex(orderToken);
  try {
    await env.DB.prepare(
      `INSERT INTO orders
         (id, product_id, email, contact, payment_method, amount_twd, fee_twd,
          total_twd, status, merchant_order_no, created_at, expires_at, order_token_hash,
          user_uid)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(order.id, order.product_id, order.email, order.contact, order.payment_method,
      order.amount_twd, order.fee_twd, order.total_twd, order.status,
      order.merchant_order_no, order.created_at, order.expires_at,
      order.order_token_hash, order.user_uid).run();
  } catch (err) {
    // Roll the reservation back so the item is sellable again.
    if (itemId) await env.DB.prepare(
      `UPDATE inventory_items
          SET status = 'available', reserved_order_id = NULL, reserved_until = NULL
        WHERE id = ? AND reserved_order_id = ?`
    ).bind(itemId, orderId).run();
    throw err;
  }

  // Semi-automatic: buyer pays by 銀行匯款 / Apple 點數, submits proof, and an
  // admin confirms receipt before the system auto-delivers. Account details
  // come from env vars; placeholders only until Chang fills them in.
  const payment = {
    mode: 'manual',
    method: paymentMethod,
    instructions: paymentMethod === 'bank'
      ? (env.BANK_TRANSFER_INFO || '待填：銀行匯款帳號資訊（請聯絡客服確認）')
      : (env.APPLE_POINTS_INFO || APPLE_POINTS_DEFAULT_INFO),
    nextStep: (paymentMethod === 'bank'
      ? '匯款金額須與訂單金額完全一致，備註請填訂單編號；匯款後回訂單頁填寫匯款人姓名、末五碼、金額與時間，並上傳匯款成功明細截圖（須清楚顯示匯款人帳號、收款帳號與金額）。本店不接受代收代付／第三方匯款，金額不符或來源不明款項不予發貨，並將透過銀行退回原匯款帳戶。'
      : '請回訂單頁逐張手打 Apple 點數序號與面額，並上傳每張清楚顯示序號的照片（避免打錯），面額合計須達訂單金額。')
      + (madeToOrder
        ? '付款確認後由客服處理交付，請稍候客服通知（非即時交付），可至訂單查詢頁查看狀態。'
        : '客服確認收款後系統自動發號。'),
    // Bank details are revealed ONLY here, after an order exists, and via the
    // order-token-protected instructions endpoint — never on public pages.
    orderToken,
  };

  return json({
    order: {
      id: order.id,
      productId,
      productName: product.name,
      variantLabel: product.variant_label,
      email,
      paymentMethod,
      amountTwd: order.amount_twd,
      feeTwd: order.fee_twd,
      totalTwd: order.total_twd,
      status: order.status,
      merchantOrderNo: order.merchant_order_no,
      fulfillment: madeToOrder ? 'made_to_order' : 'stock',
      expiresAt,
    },
    payment,
  }, 201);
}

// --------------------------------------------------------- payment webhook

async function claimItemForOrder(env, order, now) {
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
    const candidate = await env.DB.prepare(
      `SELECT id FROM inventory_items
        WHERE product_id = ?
          AND (status = 'available' OR (status = 'reserved' AND reserved_until < ?))${notDisabled}
        ORDER BY created_at ASC LIMIT 1`
    ).bind(order.product_id, now).first();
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
export async function deliverPaidOrder(env, order, now) {
  if (order.status === 'delivered') return { duplicate: true };
  if (order.status === 'paid_out_of_stock') return { duplicate: true, outOfStock: true };

  // Made-to-order (Disney+): payment confirmed -> 客服處理中 (internal
  // status 'procuring'). No inventory is claimed; customer service later
  // pastes the per-order payload via /fulfill, which creates the delivery.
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
    // Paid but nothing to deliver: flag for manual handling / refund.
    // TODO before go-live: alert Chang (email/Telegram) on this branch.
    await env.DB.prepare("UPDATE orders SET status = ? WHERE id = ?")
      .bind('paid_out_of_stock', order.id).run();
    return { outOfStock: true };
  }
  return createDelivery(env, order, now, { inventoryItemId: itemId });
}

// Create the one-time delivery token row and mark the order delivered.
// Stock orders reference the claimed inventory item; made-to-order orders
// carry their own encrypted payload in the deliveries row.
export async function createDelivery(env, order, now, { inventoryItemId = null, payloadText = null } = {}) {
  const token = randomTokenHex(32);
  const tokenHash = await sha256Hex(token);
  const tokenCipher = await encryptText(env, token);
  const payloadCipher = payloadText === null ? null : await encryptText(env, payloadText);
  try {
    await env.DB.prepare(
      `INSERT INTO deliveries
         (id, order_id, inventory_item_id, payload_enc, payload_iv,
          token_hash, token_enc, token_iv, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(crypto.randomUUID(), order.id, inventoryItemId,
      payloadCipher?.enc ?? null, payloadCipher?.iv ?? null,
      tokenHash, tokenCipher.enc, tokenCipher.iv, now).run();
  } catch {
    // UNIQUE(order_id) / UNIQUE(inventory_item_id): a concurrent duplicate
    // confirmation already delivered. Treat as duplicate, do not deliver twice.
    return { duplicate: true };
  }

  await env.DB.prepare(
    `UPDATE orders
        SET status = 'delivered', paid_at = COALESCE(paid_at, ?), delivery_token_hash = ?
      WHERE id = ?`
  ).bind(now, tokenHash, order.id).run();

  // Proof images are kept only for payment verification: delete 30 days
  // after delivery (scheduled cleanup removes R2 object + metadata).
  await env.DB.prepare(
    'UPDATE proof_uploads SET delete_after = ? WHERE order_id = ?'
  ).bind(now + PROOF_RETENTION_MS, order.id).run();

  // TODO before go-live: email the buyer the delivery link
  // (STORE_URL + '/#/delivery?token=' + token). The order-status page can
  // also retrieve it with order id + email, so delivery works without email.
  return { delivered: true };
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
    const brand = dec.decode(bytes.subarray(8, 12));
    if (['heic', 'heix', 'hevc', 'mif1', 'msf1'].includes(brand)) return 'image/heic';
    if (brand === 'heif') return 'image/heif';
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

async function loadOrderForBuyer(env, orderId, email, orderToken) {
  const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
    .bind(orderId).first();
  if (!order || order.email.toLowerCase() !== String(email || '').trim().toLowerCase()) {
    return { error: json({ error: 'order_not_found' }, 404) };
  }
  if (!orderToken || !order.order_token_hash
      || (await sha256Hex(String(orderToken))) !== order.order_token_hash) {
    return { error: json({ error: 'invalid_order_token' }, 403) };
  }
  return { order };
}

async function handleProofImageUpload(env, orderId, request, now) {
  if (!env.PROOFS) return json({ error: 'proof_storage_not_configured' }, 503);
  const form = await request.formData().catch(() => null);
  if (!form) return json({ error: 'invalid_form' }, 400);
  const { order, error } = await loadOrderForBuyer(
    env, orderId, form.get('email'), form.get('orderToken'));
  if (error) return error;
  if (order.status === 'delivered') return json({ error: 'already_delivered' }, 409);
  if (order.status === 'rejected' || order.status === 'failed') {
    return json({ error: 'order_closed' }, 409);
  }
  if (order.status === 'pending' && order.expires_at < now) {
    return json({ error: 'order_expired' }, 410);
  }
  const kind = PROOF_KIND_BY_METHOD[order.payment_method];
  if (!kind) return json({ error: 'proof_image_not_supported' }, 400);
  // Apple 點數 may be many small cards: one photo per serial, addressed by
  // slotIndex. Bank receipt is always slot 0.
  const slotIndex = kind === 'apple_serial'
    ? Math.max(0, Math.min(49, Math.floor(Number(form.get('slotIndex') || 0)) || 0))
    : 0;

  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') {
    return json({ error: 'missing_file' }, 400);
  }
  if (file.size > PROOF_IMAGE_MAX_BYTES) {
    return json({ error: 'file_too_large', maxBytes: PROOF_IMAGE_MAX_BYTES }, 413);
  }
  const declared = String(file.type || '').toLowerCase();
  if (!PROOF_IMAGE_TYPES[declared]) {
    return json({ error: 'invalid_image_type' }, 400);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length === 0) return json({ error: 'missing_file' }, 400);
  if (bytes.length > PROOF_IMAGE_MAX_BYTES) {
    return json({ error: 'file_too_large', maxBytes: PROOF_IMAGE_MAX_BYTES }, 413);
  }
  // Trust magic bytes over the declared type (renamed non-images rejected).
  const sniffed = sniffImageType(bytes);
  if (!sniffed || sniffed !== declared) {
    return json({ error: 'invalid_image_type' }, 400);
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
async function handlePaymentProof(env, orderId, body, now) {
  const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
    .bind(orderId).first();
  if (!order || order.email.toLowerCase() !== String(body.email || '').trim().toLowerCase()) {
    return json({ error: 'order_not_found' }, 404);
  }
  if (!body.orderToken || !order.order_token_hash
      || (await sha256Hex(String(body.orderToken))) !== order.order_token_hash) {
    return json({ error: 'invalid_order_token' }, 403);
  }
  if (order.status === 'delivered') return json({ error: 'already_delivered' }, 409);
  if (order.status === 'rejected' || order.status === 'failed') {
    return json({ error: 'order_closed' }, 409);
  }
  if (order.status === 'pending' && order.expires_at < now) {
    return json({ error: 'order_expired' }, 410);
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
    if (!/^\d{5}$/.test(lastFive)) return json({ error: 'invalid_last_five' }, 400);
    if (!Number.isFinite(amount) || amount <= 0) return json({ error: 'invalid_amount' }, 400);
    if (!paidAtText) return json({ error: 'missing_paid_at' }, 400);
    if (!payerName) return json({ error: 'missing_payer_name' }, 400);
    proofImageIds = [proofImages[0].id];
    normalized = { method: 'bank', lastFive, amount, paidAtText, payerName, proofUploadId: proofImages[0].id };
  } else {
    // Multiple cards supported (e.g. many NT$50): entries[] each with a
    // typed serial, its amount, and its own photo. Legacy single-serial
    // shape {serial} is normalized to one entry for compatibility.
    let rawEntries = Array.isArray(proof.entries) ? proof.entries : null;
    if (!rawEntries && proof.serial) {
      rawEntries = [{ serial: proof.serial, amount: order.total_twd, proofUploadId: proofImages[0].id }];
    }
    if (!rawEntries || rawEntries.length === 0 || rawEntries.length > 50) {
      return json({ error: 'invalid_serial_entries' }, 400);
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
  const cipher = await encryptText(env, JSON.stringify(normalized));
  const holdUntil = now + PROOF_HOLD_HOURS * 60 * 60 * 1000;
  await env.DB.prepare(
    `UPDATE orders
        SET status = 'awaiting_confirmation', payment_proof_enc = ?,
            payment_proof_iv = ?, proof_submitted_at = ?, expires_at = ?
      WHERE id = ?`
  ).bind(cipher.enc, cipher.iv, now, holdUntil, order.id).run();
  // Images now belong to a submitted proof: keep until delivery + 30 days
  // (createDelivery sets the final delete_after); cap pending at 90 days.
  for (const imageId of proofImageIds) {
    await env.DB.prepare(
      'UPDATE proof_uploads SET delete_after = ? WHERE id = ?'
    ).bind(now + PROOF_PENDING_MS, imageId).run();
  }
  // Keep the reserved item held while the admin confirms.
  await env.DB.prepare(
    `UPDATE inventory_items SET reserved_until = ?
      WHERE reserved_order_id = ? AND status = 'reserved'`
  ).bind(holdUntil, order.id).run();
  return json({ ok: true, status: 'awaiting_confirmation' });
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
    instructions: order.payment_method === 'bank'
      ? (env.BANK_TRANSFER_INFO || '待填：銀行匯款帳號資訊（請聯絡客服確認）')
      : (env.APPLE_POINTS_INFO || APPLE_POINTS_DEFAULT_INFO),
    rules: order.payment_method === 'bank'
      ? '匯款金額須與訂單金額完全一致，備註請填訂單編號。匯款後請上傳匯款成功明細截圖，截圖須清楚顯示匯款人帳號、收款帳號與金額（餘額等無關資訊可遮住）。本店不接受代收代付／第三方匯款；金額不符或來源不明款項不予發貨，並將透過銀行退回原匯款帳戶。退款僅退回原付款帳戶。'
      : '超商機台選自訂金額（NT$50–6000），金額與訂單一致最方便；多張點數請逐張手打序號、面額並上傳每張序號照片，合計須達訂單金額。退款僅退回原付款方式。',
    proofImageRequired: true,
    proofImageKind: PROOF_KIND_BY_METHOD[order.payment_method] || null,
  });
}

// ---------------------------------------------------------------- delivery

async function handleDelivery(env, token, now) {
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT d.id AS delivery_id, d.order_id, d.viewed_at,
            COALESCE(d.payload_enc, i.payload_enc) AS payload_enc,
            COALESCE(d.payload_iv, i.payload_iv) AS payload_iv,
            o.product_id AS product_id
       FROM deliveries d
       JOIN orders o ON o.id = d.order_id
       LEFT JOIN inventory_items i ON i.id = d.inventory_item_id
      WHERE d.token_hash = ?`
  ).bind(tokenHash).first();
  if (!row) return json({ error: 'invalid_token' }, 404);
  if (row.viewed_at) return json({ error: 'already_viewed' }, 410);

  // Mark viewed first (guarded) so a double-click / race cannot reveal twice.
  const res = await env.DB.prepare(
    'UPDATE deliveries SET viewed_at = ? WHERE id = ? AND viewed_at IS NULL'
  ).bind(now, row.delivery_id).run();
  if ((res.meta?.changes ?? 0) !== 1) return json({ error: 'already_viewed' }, 410);

  const payloadText = await decryptText(env, row.payload_enc, row.payload_iv);
  let payload = payloadText;
  try { payload = JSON.parse(payloadText); } catch { /* plain-text payload */ }
  return json({ productId: row.product_id, orderId: row.order_id, payload });
}

async function handleOrderStatus(env, orderId, email) {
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
    paymentMethod: order.payment_method,
    expiresAt: order.expires_at,
  };
  if (order.status === 'delivered') {
    const delivery = await env.DB.prepare(
      'SELECT token_enc, token_iv, viewed_at FROM deliveries WHERE order_id = ?'
    ).bind(order.id).first();
    if (delivery && !delivery.viewed_at) {
      out.deliveryToken = await decryptText(env, delivery.token_enc, delivery.token_iv);
    } else if (delivery) {
      out.deliveryViewed = true;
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
  if (env.ADMIN_TOKEN && token === env.ADMIN_TOKEN) return { via: 'token' };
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
    'SELECT id, name, variant_label, fulfillment FROM products ORDER BY sort ASC /*stats-products*/'
  ).all();
  stats.stock = products
    .filter((p) => !isMadeToOrder(p))
    .map((p) => ({
      productId: p.id, name: p.name, variantLabel: p.variant_label,
      ...(stock[p.id] || { available: 0, reserved: 0, delivered: 0, disabled: 0, problem: 0, total: 0 }),
    }));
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
    }
    return json({ added: ids.length, duplicates, ids }, 201);
  }

  if (path === '/api/admin/orders' && request.method === 'GET') {
    const url = new URL(request.url);
    const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200);
    const { results } = await env.DB.prepare(
      `SELECT id, product_id, email, contact, payment_method, total_twd,
              status, merchant_order_no, created_at, paid_at,
              payment_proof_enc, payment_proof_iv, proof_submitted_at
         FROM orders ORDER BY created_at DESC LIMIT ?`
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
        amountMismatch: Boolean(proof && (
          (proof.method === 'bank' && Number(proof.amount) !== rest.total_twd)
          || (proof.method === 'apple' && Number(proof.totalAmount ?? 0) < rest.total_twd))),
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
              o.merchant_order_no, o.created_at, o.proof_submitted_at,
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
        'delivery_id', 'inventory_item_id', 'delivered_at', 'viewed_at'];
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
          r.inventory_item_id, r.delivered_at, r.viewed_at,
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
    if (!env.PROOFS) return json({ error: 'proof_storage_not_configured' }, 503);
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

  const fulfillMatch = path.match(/^\/api\/admin\/orders\/([^/]+)\/fulfill$/);
  if (fulfillMatch && request.method === 'POST') {
    // Made-to-order (Disney+): admin pastes the delivery payload for this
    // specific order after handling it; system creates the one-time link.
    const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
      .bind(decodeURIComponent(fulfillMatch[1])).first();
    if (!order) return json({ error: 'order_not_found' }, 404);
    if (order.status === 'delivered') return json({ ok: true, duplicate: true });
    if (order.status !== 'procuring') {
      return json({ error: 'order_not_procuring', message: '訂單尚未進入客服處理中，請先確認收款。' }, 409);
    }
    const body = await request.json().catch(() => ({}));
    const payloadText = typeof body.payload === 'string'
      ? body.payload.trim()
      : (body.payload ? JSON.stringify(body.payload) : '');
    if (!payloadText || payloadText === '{}') {
      return json({ error: 'missing_payload', message: '請填寫交付內容。' }, 400);
    }
    const result = await createDelivery(env, order, now, { payloadText });
    return json({ ok: true, orderId: order.id, ...result });
  }

  const confirmMatch = path.match(/^\/api\/admin\/orders\/([^/]+)\/confirm$/);
  if (confirmMatch && request.method === 'POST') {
    const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
      .bind(decodeURIComponent(confirmMatch[1])).first();
    if (!order) return json({ error: 'order_not_found' }, 404);
    if (order.status === 'rejected' || order.status === 'failed') {
      return json({ error: 'order_closed' }, 409);
    }
    // Idempotent: confirming an already-delivered order is a no-op.
    const result = await deliverPaidOrder(env, order, now);
    return json({ ok: true, orderId: order.id, ...result });
  }

  const rejectMatch = path.match(/^\/api\/admin\/orders\/([^/]+)\/reject$/);
  if (rejectMatch && request.method === 'POST') {
    const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ?')
      .bind(decodeURIComponent(rejectMatch[1])).first();
    if (!order) return json({ error: 'order_not_found' }, 404);
    if (order.status === 'delivered') return json({ error: 'already_delivered' }, 409);
    if (order.status === 'rejected') return json({ ok: true, duplicate: true });
    await env.DB.prepare("UPDATE orders SET status = ? WHERE id = ?")
      .bind('rejected', order.id).run();
    await env.DB.prepare(
      'UPDATE proof_uploads SET delete_after = ? WHERE order_id = ?'
    ).bind(now + PROOF_RETENTION_MS, order.id).run();
    // Release the reserved item so it can be sold again.
    const released = await env.DB.prepare(
      `UPDATE inventory_items
          SET status = 'available', reserved_order_id = NULL, reserved_until = NULL
        WHERE reserved_order_id = ? AND status = 'reserved'`
    ).bind(order.id).run();
    return json({ ok: true, orderId: order.id, released: released.meta?.changes ?? 0 });
  }

  return json({ error: 'not_found' }, 404);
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
      const { results } = await env.DB.prepare(
        `SELECT id, name, variant_label, price_twd, fulfillment FROM products
          WHERE active = 1 ORDER BY sort ASC`
      ).all();
      const products = [];
      for (const p of results) {
        const notDisabled = await notDisabledSql(env, now);
        const stock = await env.DB.prepare(
          `SELECT COUNT(*) AS c FROM inventory_items
            WHERE product_id = ?
              AND (status = 'available' OR (status = 'reserved' AND reserved_until < ?))${notDisabled}`
        ).bind(p.id, now).first();
        const madeToOrder = isMadeToOrder(p);
        products.push({
          ...p,
          fulfillment: madeToOrder ? 'made_to_order' : 'stock',
          stockAvailable: madeToOrder ? null : (stock?.c ?? 0),
        });
      }
      return withCors(json({ products }));
    }

    if (path === '/api/orders' && request.method === 'POST') {
      // Forced login: ordering requires a valid Firebase ID token.
      const { user, error } = await requireUser(env, request, now);
      if (error) return withCors(error);
      const body = await request.json().catch(() => ({}));
      return withCors(await createOrder(env, body, now, user));
    }

    if (path === '/api/my/orders' && request.method === 'GET') {
      return withCors(await handleMyOrders(env, request, now));
    }

    const statusMatch = path.match(/^\/api\/orders\/([^/]+)\/status$/);
    if (statusMatch && request.method === 'GET') {
      return withCors(await handleOrderStatus(
        env, decodeURIComponent(statusMatch[1]), url.searchParams.get('email')));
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
        env, decodeURIComponent(proofMatch[1]), body, now));
    }

    // [未啟用 / future] NewebPay webhook — dormant until gateway is enabled.
    if (path === '/api/payments/newebpay/notify' && request.method === 'POST') {
      return await handleNewebPayNotify(env, request, now);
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
    return withCors(json({ error: 'internal_error', message: String(err?.message || err) }, 500));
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
  },
};
