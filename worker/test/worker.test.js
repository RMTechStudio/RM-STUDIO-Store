// Worker unit tests with a mocked D1 + env. Run: node --test
// The FakeD1 dispatches on the exact SQL shapes used in ../src/index.js and
// simulates rows/changes/UNIQUE constraints closely enough for flow tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleRequest, isCertProductId, newebpayEncrypt, newebpayTradeSha,
  normalizeSignTool, normalizeTronAddress, normalizeTxId, normalizeUdid,
  generateRedemptionCode, normalizeRedemptionCode,
  parseBulkInventory, sanitizeDeliveryFilename, starsAmountFor,
  telegramWebhookSecret, usdtAmountFor, verifyFirebaseIdToken,
} from '../src/index.js';

const NOW = 1_700_000_000_000;

// --- Firebase ID token test fixtures: real RSA keypair + stubbed JWKS fetch.
const FIREBASE_PROJECT = 'rm-studio-test';
const testKeyPair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const testJwk = await crypto.subtle.exportKey('jwk', testKeyPair.publicKey);
testJwk.kid = 'test-key-1'; testJwk.alg = 'RS256'; testJwk.use = 'sig';
const realFetch = globalThis.fetch;
let trongridMock = null; // (url, opts) => Response | null; null = API 失敗降級
globalThis.fetch = async (url, opts) => {
  if (String(url).includes('api.trongrid.io')) {
    if (trongridMock) return trongridMock(String(url), opts);
    return new Response('{}', { status: 503 });
  }
  if (String(url).includes('googleapis.com/service_accounts')) {
    return new Response(JSON.stringify({ keys: [testJwk] }), {
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' },
    });
  }
  return realFetch(url, opts);
};
const b64url = (buf) => Buffer.from(buf).toString('base64url');
async function mintToken(claims = {}, header = {}, signKey = testKeyPair.privateKey) {
  const nowSec = Math.floor(NOW / 1000);
  const h = b64url(JSON.stringify({ alg: 'RS256', kid: 'test-key-1', typ: 'JWT', ...header }));
  const c = b64url(JSON.stringify({
    aud: FIREBASE_PROJECT,
    iss: `https://securetoken.google.com/${FIREBASE_PROJECT}`,
    sub: 'uid-buyer-1', email: 'buyer@example.test', email_verified: true,
    iat: nowSec - 60, exp: nowSec + 3600, ...claims,
  }));
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5', signKey, new TextEncoder().encode(`${h}.${c}`));
  return `${h}.${c}.${b64url(sig)}`;
}

class FakeD1 {
  constructor() {
    this.products = [
      { id: 'cpm2-300', name: 'CPM2 成品號', variant_label: '標準版', price_twd: 300, active: 1, sort: 10, fulfillment: 'stock' },
      { id: 'cpm2-500', name: 'CPM2 成品號', variant_label: '推薦版', price_twd: 500, active: 1, sort: 11, fulfillment: 'stock' },
      { id: 'cpm2-zl1-gtd', name: '二代活動車 ZL1 + GTD 帳號', variant_label: '兩台活動車', price_twd: 160, active: 1, sort: 12, fulfillment: 'stock' },
      { id: 'disney-30', name: 'Disney+ 共享獨立位置', variant_label: '30 天', price_twd: 99, active: 1, sort: 20, fulfillment: 'made_to_order' },
      { id: 'cert-iphone-35', name: 'iOS 個人證書（iPhone）', variant_label: '保固 35 天', price_twd: 199, active: 1, sort: 40, fulfillment: 'made_to_order' },
      { id: 'cert-iphone-180', name: 'iOS 個人證書（iPhone）', variant_label: '保固 180 天', price_twd: 299, active: 1, sort: 41, fulfillment: 'made_to_order' },
      { id: 'cert-iphone-330', name: 'iOS 個人證書（iPhone）', variant_label: '保固 330 天', price_twd: 499, active: 1, sort: 42, fulfillment: 'made_to_order' },
      { id: 'cert-ipad-20', name: 'iOS 個人證書（iPad）', variant_label: '保固 20 天', price_twd: 149, active: 1, sort: 43, fulfillment: 'made_to_order' },
      { id: 'cert-ipad-180', name: 'iOS 個人證書（iPad）', variant_label: '保固 180 天', price_twd: 249, active: 1, sort: 44, fulfillment: 'made_to_order' },
      { id: 'cert-ipad-330', name: 'iOS 個人證書（iPad）', variant_label: '保固 330 天', price_twd: 399, active: 1, sort: 45, fulfillment: 'made_to_order' },
      { id: 'carx-street', name: 'CarX Street 手機版', variant_label: '即將上架', price_twd: 0, active: 0, sort: 30, fulfillment: 'stock' },
    ];
    this.inventory = [];
    this.orders = [];
    this.deliveries = [];
    this.proofUploads = [];
    this.deliveryFiles = [];
    this.orderItems = [];
    this.coupons = [];
    this.couponRedemptions = [];
    this.settings = new Map();
    this.stockAlerts = [];
    this.blacklist = [];
    this.redemptionCodes = [];
    this.redemptionAttempts = [];
    for (const prod of this.products) {
      prod.description = prod.description || '';
      prod.sale_price_twd = prod.sale_price_twd ?? null;
      prod.sale_start_at = prod.sale_start_at ?? null;
      prod.sale_end_at = prod.sale_end_at ?? null;
    }
  }
  prepare(sql) {
    const db = this;
    const norm = sql.replace(/\s+/g, ' ').trim();
    return {
      _params: [],
      bind(...params) { this._params = params; return this; },
      async first() { return db._exec(norm, this._params, 'first'); },
      async all() { return { results: db._exec(norm, this._params, 'all') }; },
      async run() { return { meta: { changes: db._exec(norm, this._params, 'run') } }; },
    };
  }
  _available(item, now) {
    return !item.disabled && (item.status === 'available'
      || (item.status === 'reserved' && item.reserved_until < now));
  }
  _exec(sql, p, mode) {
    const inv = this.inventory, ord = this.orders, del = this.deliveries, pu = this.proofUploads;
    // --- v7 admin stats / inventory management ---
    if (sql.startsWith('SELECT disabled FROM inventory_items')) {
      if (this.noDisabledColumn) throw new Error('no such column: disabled');
      return inv[0] ? { disabled: inv[0].disabled || 0 } : null;
    }
    // --- v9 problem flag + note ---
    if (sql.startsWith('SELECT problem, note FROM inventory_items')) {
      if (this.noProblemColumns) throw new Error('no such column: problem');
      return inv[0] ? { problem: inv[0].problem || 0, note: inv[0].note ?? null } : null;
    }
    const invRow = (i) => {
      // buyer join: delivered -> delivered_order_id (fallback delivery row),
      // reserved -> reserved_order_id, otherwise no buyer.
      const delivery = del.find((d) => d.inventory_item_id === i.id);
      const orderId = i.status === 'delivered'
        ? (i.delivered_order_id || delivery?.order_id)
        : i.status === 'reserved' ? i.reserved_order_id : null;
      const o = orderId ? ord.find((x) => x.id === orderId) : null;
      return {
        ...i,
        disabled: this.noDisabledColumn ? 0 : (i.disabled || 0),
        problem: this.noProblemColumns ? 0 : (i.problem || 0),
        note: this.noProblemColumns ? null : (i.note ?? null),
        buyer_order_id: o?.id ?? null,
        buyer_order_no: o?.merchant_order_no ?? null,
        buyer_email: o?.email ?? null,
        buyer_contact: o?.contact ?? null,
        buyer_order_status: o?.status ?? null,
        buyer_total_twd: o?.total_twd ?? null,
        buyer_order_created_at: o?.created_at ?? null,
        buyer_paid_at: o?.paid_at ?? null,
        buyer_delivered_at: delivery?.created_at ?? null,
      };
    };


    // --- v21 telegram stars ---
    if (sql.includes('/*v21-probe')) {
      if (this.noV21) throw new Error('no such column: stars_amount');
      return null;
    }
    if (sql.includes('/*stars-payment-claim*/')) {
      const o = ord.find((x) => x.id === p[1]);
      if (!o || o.status !== 'pending' || o.stars_charge_id) return 0;
      o.status = 'awaiting_confirmation'; o.stars_charge_id = p[0];
      return 1;
    }
    // --- v19 redemption codes ---
    if (sql.includes('/*v19-probe')) {
      if (this.noV19) throw new Error('no such table: redemption_codes');
      return null;
    }
    if (sql.includes('/*redeem-failure-count*/')) {
      return { c: this.redemptionAttempts.filter(
        (a) => a.user_uid === p[0] && a.created_at > p[1]).length };
    }
    if (sql.includes('/*redeem-attempt-insert*/')) {
      this.redemptionAttempts.push({ id: p[0], user_uid: p[1], email: p[2],
        created_at: p[3] });
      return 1;
    }
    if (sql.includes('/*redeem-by-hash*/')) {
      return this.redemptionCodes.find((c) => c.code_hash === p[0]) || null;
    }
    if (sql.includes('/*redeem-by-id*/')) {
      return this.redemptionCodes.find((c) => c.id === p[0]) || null;
    }
    if (sql.includes('/*redeem-insert*/')) {
      if (this.redemptionCodes.some((c) => c.code_hash === p[1])) {
        throw new Error('UNIQUE constraint failed: code_hash');
      }
      this.redemptionCodes.push({ id: p[0], code_hash: p[1], product_id: p[2],
        note: p[3], status: 'unused', expires_at: p[4], created_at: p[5],
        used_at: null, used_by_uid: null, used_by_email: null, order_id: null });
      return 1;
    }
    if (sql.includes('/*redeem-list*/')) {
      return [...this.redemptionCodes]
        .sort((a, b) => b.created_at - a.created_at).slice(0, 200)
        .map((c) => { const prod = this.products.find((x) => x.id === c.product_id);
          return { ...c, product_name: prod?.name, variant_label: prod?.variant_label }; });
    }
    if (sql.includes('/*redeem-claim*/')) {
      const c = this.redemptionCodes.find((x) => x.id === p[4]);
      if (!c || c.status !== 'unused'
          || (c.expires_at !== null && c.expires_at < p[5])) return 0;
      c.status = 'used'; c.used_at = p[0]; c.used_by_uid = p[1];
      c.used_by_email = p[2]; c.order_id = p[3];
      return 1;
    }
    if (sql.includes('/*redeem-unclaim*/')) {
      const c = this.redemptionCodes.find((x) => x.id === p[0] && x.order_id === p[1]);
      if (!c) return 0;
      c.status = 'unused'; c.used_at = null; c.used_by_uid = null;
      c.used_by_email = null; c.order_id = null;
      return 1;
    }
    if (sql.includes('/*redeem-disable*/')) {
      const c = this.redemptionCodes.find((x) => x.id === p[0]);
      if (!c || c.status !== 'unused') return 0;
      c.status = 'disabled';
      return 1;
    }
    if (sql.includes('/*redeem-order-insert*/')) {
      ord.push({
        id: p[0], product_id: p[1], email: p[2], contact: p[3], payment_method: p[4],
        amount_twd: p[5], fee_twd: p[6], total_twd: p[7], status: p[8],
        merchant_order_no: p[9], delivery_token_hash: null,
        payment_proof_enc: null, payment_proof_iv: null, proof_submitted_at: null,
        created_at: p[10], paid_at: null, expires_at: p[11], order_token_hash: p[12],
        user_uid: p[13], subtotal_twd: p[14], member_discount_twd: p[15],
        coupon_discount_twd: p[16], coupon_code: p[17], udid: p[18] ?? null,
        sign_tool: p[19] ?? null, redeem_code_id: p[20],
        proof_submit_count: 0, proof_upload_count: 0, tx_id: null,
      });
      return 1;
    }

    // --- v14 security counters ---
    if (sql.includes('/*v14-probe')) {
      if (this.noV14) throw new Error('no such column: proof_submit_count');
      return null;
    }
    if (sql.includes('/*order-open-count*/')) {
      return { c: ord.filter((o) => o.user_uid === p[0]
        && ['pending', 'awaiting_confirmation'].includes(o.status)).length };
    }
    if (sql.includes('/*order-hour-count*/')) {
      return { c: ord.filter((o) => o.user_uid === p[0] && o.created_at > p[1]).length };
    }
    if (sql.includes('/*proof-submit-count*/')) {
      const o = ord.find((x) => x.id === p[0]);
      if (!o || (o.proof_submit_count || 0) >= p[1]) return 0;
      o.proof_submit_count = (o.proof_submit_count || 0) + 1;
      return 1;
    }
    if (sql.includes('/*proof-upload-count*/')) {
      const o = ord.find((x) => x.id === p[0]);
      if (!o || (o.proof_upload_count || 0) >= p[1]) return 0;
      o.proof_upload_count = (o.proof_upload_count || 0) + 1;
      return 1;
    }

    // --- v13 features ---
    if (sql.includes('/*v13-probe')) {
      if (this.noV13) throw new Error('no such table: stock_alerts');
      return null;
    }
    if (sql.includes('/*stock-alert-one*/')) {
      return this.stockAlerts.find((a) => a.product_id === p[0] && a.email === p[1]) || null;
    }
    if (sql.includes('/*stock-alert-insert*/')) {
      if (this.stockAlerts.some((a) => a.product_id === p[1] && a.email === p[2])) {
        throw new Error('UNIQUE constraint failed: stock_alerts');
      }
      this.stockAlerts.push({ id: p[0], product_id: p[1], email: p[2],
        user_uid: p[3], created_at: p[4], notified_at: null });
      return 1;
    }
    if (sql.includes('/*stock-alert-reset*/')) {
      const a = this.stockAlerts.find((x) => x.id === p[2]);
      if (!a) return 0;
      a.notified_at = null; a.user_uid = p[0]; a.created_at = p[1];
      return 1;
    }
    if (sql.includes('/*stock-alerts-pending*/')) {
      return this.stockAlerts.filter((a) => a.product_id === p[0] && !a.notified_at);
    }
    if (sql.includes('/*stock-alert-notified*/')) {
      const a = this.stockAlerts.find((x) => x.id === p[1]);
      if (!a) return 0;
      a.notified_at = p[0];
      return 1;
    }
    if (sql.includes('/*stock-alert-counts*/')) {
      const counts = {};
      for (const a of this.stockAlerts) {
        if (!a.notified_at) counts[a.product_id] = (counts[a.product_id] || 0) + 1;
      }
      return Object.entries(counts).map(([product_id, c]) => ({ product_id, c }));
    }
    if (sql.includes('/*stock-alert-products*/')) {
      return [...new Set(this.stockAlerts.filter((a) => !a.notified_at)
        .map((a) => a.product_id))].map((product_id) => ({ product_id }));
    }
    if (sql.includes('/*blacklist-check*/')) {
      return this.blacklist.find((b) => b.email.toLowerCase() === String(p[0]).toLowerCase()
        || (b.user_uid && b.user_uid === p[1])) || null;
    }
    if (sql.includes('/*blacklist-one*/')) {
      return this.blacklist.find((b) => b.email.toLowerCase() === String(p[0]).toLowerCase()) || null;
    }
    if (sql.includes('/*blacklist-by-id*/')) {
      return this.blacklist.find((b) => b.id === p[0]) || null;
    }
    if (sql.includes('/*blacklist-insert*/')) {
      this.blacklist.push({ id: p[0], email: p[1], user_uid: p[2],
        reason: p[3], created_at: p[4] });
      return 1;
    }
    if (sql.includes('/*blacklist-update*/')) {
      const b = this.blacklist.find((x) => x.id === p[2]);
      if (!b) return 0;
      b.reason = p[0]; if (p[1]) b.user_uid = p[1];
      return 1;
    }
    if (sql.includes('/*blacklist-delete*/')) {
      const i = this.blacklist.findIndex((b) => b.id === p[0]);
      if (i < 0) return 0;
      this.blacklist.splice(i, 1);
      return 1;
    }
    if (sql.includes('/*blacklist*/')) {
      return [...this.blacklist].sort((a, b) => b.created_at - a.created_at);
    }

    // --- v11 features ---
    if (sql.includes('/*v11-probe')) {
      if (this.noV11) throw new Error('no such table: settings');
      return null;
    }
    if (sql.includes('/*settings*/')) {
      return [...this.settings.entries()].map(([key, value]) => ({ key, value }));
    }
    if (sql.includes('/*setting-set*/')) { this.settings.set(p[0], p[1]); return 1; }
    if (sql.includes('/*setting-get*/')) {
      return this.settings.has(p[0]) ? { value: this.settings.get(p[0]) } : null;
    }
    if (sql.includes('/*setting-delete*/')) return this.settings.delete(p[0]) ? 1 : 0;
    if (sql.includes('/*member-spent*/')) {
      const spent = ord.filter((o) => o.user_uid === p[0]
        && ['paid','procuring','delivered','paid_out_of_stock'].includes(o.status))
        .reduce((n, o) => n + o.total_twd, 0);
      return { spent };
    }
    if (sql.includes('/*coupon-by-code*/')) {
      return this.coupons.find((c) => c.code === p[0]) || null;
    }
    if (sql.includes('/*coupon-one*/')) {
      return this.coupons.find((c) => c.id === p[0]) || null;
    }
    if (sql.includes('/*coupons*/')) {
      return [...this.coupons].sort((a, b) => b.created_at - a.created_at);
    }
    if (sql.includes('/*coupon-insert*/')) {
      this.coupons.push({ id: p[0], code: p[1], type: p[2], value: p[3],
        min_spend_twd: p[4], max_uses: p[5], per_user_limit: p[6], used_count: 0,
        product_ids: p[7], active: p[8], expires_at: p[9], created_at: p[10] });
      return 1;
    }
    if (sql.includes('/*coupon-update*/')) {
      const c = this.coupons.find((x) => x.id === p[9]);
      if (!c) return 0;
      Object.assign(c, { code: p[0], type: p[1], value: p[2], min_spend_twd: p[3],
        max_uses: p[4], per_user_limit: p[5], product_ids: p[6], active: p[7],
        expires_at: p[8] });
      return 1;
    }
    if (sql.includes('/*coupon-delete*/')) {
      const i = this.coupons.findIndex((c) => c.id === p[0]);
      if (i < 0) return 0;
      this.coupons.splice(i, 1);
      return 1;
    }
    if (sql.includes('/*coupon-claim*/')) {
      const c = this.coupons.find((x) => x.id === p[0]);
      if (!c || c.active !== 1 || (c.max_uses !== null && c.used_count >= c.max_uses)) return 0;
      c.used_count++;
      return 1;
    }
    if (sql.includes('/*coupon-decrement*/')) {
      const c = this.coupons.find((x) => x.id === p[0]);
      if (!c) return 0;
      c.used_count = Math.max(0, c.used_count - 1);
      return 1;
    }
    if (sql.includes('/*coupon-redeem*/')) {
      this.couponRedemptions.push({ id: p[0], coupon_id: p[1], order_id: p[2],
        user_uid: p[3], email: p[4], returned: 0, created_at: p[5] });
      return 1;
    }
    if (sql.includes('/*coupon-redemption*/')) {
      return this.couponRedemptions.find((r) => r.order_id === p[0]) || null;
    }
    if (sql.includes('/*coupon-return*/')) {
      const r = this.couponRedemptions.find((x) => x.id === p[0] && !x.returned);
      if (!r) return 0;
      r.returned = 1;
      return 1;
    }
    if (sql.includes('/*coupon-user-count*/')) {
      return { c: this.couponRedemptions.filter((r) => r.coupon_id === p[0]
        && r.user_uid === p[1] && !r.returned).length };
    }
    if (sql.includes('/*order-item-insert*/')) {
      this.orderItems.push({ id: p[0], order_id: p[1], product_id: p[2], qty: p[3],
        unit_price_twd: p[4], fulfillment: p[5], status: p[6],
        inventory_item_id: p[7], delivery_id: null, created_at: p[8] });
      return 1;
    }
    if (sql.includes('/*order-items*/')) {
      return this.orderItems.filter((i) => i.order_id === p[0])
        .sort((a, b) => a.created_at - b.created_at)
        .map((i) => {
          const prod = this.products.find((x) => x.id === i.product_id);
          return { ...i, product_name: prod?.name, variant_label: prod?.variant_label };
        });
    }
    if (sql.includes('/*order-items-cancel*/')) {
      let n = 0;
      for (const i of this.orderItems) {
        if (i.order_id === p[0] && ['pending','reserved','procuring'].includes(i.status)) {
          i.status = 'cancelled'; n++;
        }
      }
      return n;
    }
    if (sql.includes('/*order-items-delete*/')) {
      const before = this.orderItems.length;
      this.orderItems = this.orderItems.filter((i) => i.order_id !== p[0]);
      return before - this.orderItems.length;
    }
    if (sql.includes('/*order-item-delivered*/')) {
      const i = this.orderItems.find((x) => x.id === p[1]);
      if (!i) return 0;
      i.status = 'delivered'; i.delivery_id = p[0];
      return 1;
    }
    if (sql.includes('/*order-item-status*/')) {
      const i = this.orderItems.find((x) => x.id === p[0]);
      if (!i) return 0;
      i.status = sql.includes("'procuring'") ? 'procuring' : 'paid_out_of_stock';
      return 1;
    }
    if (sql.includes('/*order-status-refresh*/')) {
      const o = ord.find((x) => x.id === p[2]);
      if (!o) return 0;
      o.status = p[0]; o.paid_at = o.paid_at ?? p[1];
      return 1;
    }
    if (sql.includes('/*order-paid-at*/')) {
      const o = ord.find((x) => x.id === p[1]);
      if (!o) return 0;
      o.paid_at = o.paid_at ?? p[0];
      return 1;
    }
    if (sql.includes('/*order-delete*/')) {
      const i = ord.findIndex((o) => o.id === p[0]);
      if (i < 0) return 0;
      ord.splice(i, 1);
      return 1;
    }
    if (sql.includes('/*expiring-orders*/')) {
      return ord.filter((o) => o.status === 'pending' && o.expires_at < p[0])
        .map((o) => ({ id: o.id }));
    }
    if (sql.includes('/*order-insert-v21*/')) {
      ord.push({
        id: p[0], product_id: p[1], email: p[2], contact: p[3], payment_method: p[4],
        amount_twd: p[5], fee_twd: p[6], total_twd: p[7], status: p[8],
        merchant_order_no: p[9], delivery_token_hash: null,
        payment_proof_enc: null, payment_proof_iv: null, proof_submitted_at: null,
        created_at: p[10], paid_at: null, expires_at: p[11], order_token_hash: p[12],
        user_uid: p[13] ?? null, subtotal_twd: p[14], member_discount_twd: p[15],
        coupon_discount_twd: p[16], coupon_code: p[17], udid: p[18] ?? null, sign_tool: p[19] ?? null,
        usdt_rate: p[20] ?? null, usdt_amount: p[21] ?? null, usdt_address: p[22] ?? null, tx_id: null,
        stars_amount: p[23] ?? null, stars_invoice_url: p[24] ?? null, stars_charge_id: null,
        proof_submit_count: 0, proof_upload_count: 0,
      });
      return 1;
    }
    if (sql.includes('/*order-insert-v11*/')) {
      ord.push({
        id: p[0], product_id: p[1], email: p[2], contact: p[3], payment_method: p[4],
        amount_twd: p[5], fee_twd: p[6], total_twd: p[7], status: p[8],
        merchant_order_no: p[9], delivery_token_hash: null,
        payment_proof_enc: null, payment_proof_iv: null, proof_submitted_at: null,
        created_at: p[10], paid_at: null, expires_at: p[11], order_token_hash: p[12],
        user_uid: p[13] ?? null, subtotal_twd: p[14], member_discount_twd: p[15],
        coupon_discount_twd: p[16], coupon_code: p[17], udid: p[18] ?? null, sign_tool: p[19] ?? null,
        usdt_rate: p[20] ?? null, usdt_amount: p[21] ?? null, usdt_address: p[22] ?? null, tx_id: null,
      });
      return 1;
    }
    if (sql.includes('/*delivery-insert-v11*/')) {
      if (del.some((d) => (p[3] && d.inventory_item_id === p[3]) || d.token_hash === p[6])) {
        throw new Error('UNIQUE constraint failed');
      }
      del.push({ id: p[0], order_id: p[1], order_item_id: p[2], inventory_item_id: p[3],
        payload_enc: p[4], payload_iv: p[5], token_hash: p[6], token_enc: p[7],
        token_iv: p[8], viewed_at: null, created_at: p[9] });
      return 1;
    }
    if (sql.includes('/*order-deliveries*/')) {
      return del.filter((d) => d.order_id === p[0]);
    }
    if (sql.includes('/*admin-products*/') || sql.includes('/*products*/')) {
      const rows = sql.includes('/*products*/')
        ? this.products.filter((x) => x.active === 1) : [...this.products];
      return rows.sort((a, b) => a.sort - b.sort).map((x) => ({ ...x }));
    }
    if (sql.includes('/*product-insert')) {
      const hasDesc = sql.includes('description');
      const hasSale = sql.includes('sale_price_twd');
      this.products.push({ id: p[0], name: p[1], variant_label: p[2], price_twd: p[3],
        active: p[4], sort: p[5], fulfillment: p[6], description: hasDesc ? p[7] : '',
        sale_price_twd: hasSale ? p[8] : null,
        sale_start_at: hasSale ? p[9] : null,
        sale_end_at: hasSale ? p[10] : null });
      return 1;
    }
    if (sql.includes('/*product-update')) {
      const hasDesc = sql.includes('description');
      const hasSale = sql.includes('sale_price_twd');
      const id = hasSale ? p[10] : (hasDesc ? p[7] : p[6]);
      const prod = this.products.find((x) => x.id === id);
      if (!prod) return 0;
      Object.assign(prod, { name: p[0], variant_label: p[1], price_twd: p[2],
        active: p[3], sort: p[4], fulfillment: p[5],
        description: hasDesc ? p[6] : prod.description,
        sale_price_twd: hasSale ? p[7] : (prod.sale_price_twd ?? null),
        sale_start_at: hasSale ? p[8] : (prod.sale_start_at ?? null),
        sale_end_at: hasSale ? p[9] : (prod.sale_end_at ?? null) });
      return 1;
    }
    if (sql.includes('/*product-refs*/')) {
      return { orders: ord.filter((o) => o.product_id === p[0]).length,
        inventory: inv.filter((i) => i.product_id === p[1]).length };
    }
    if (sql.includes('/*product-item-refs*/')) {
      return { c: this.orderItems.filter((i) => i.product_id === p[0]).length };
    }
    if (sql.includes('/*product-inv-count*/')) {
      return { c: inv.filter((i) => i.product_id === p[0]).length };
    }
    if (sql.includes('/*product-delete*/')) {
      const i = this.products.findIndex((x) => x.id === p[0]);
      if (i < 0) return 0;
      this.products.splice(i, 1);
      return 1;
    }
    if (sql.includes('/*lowstock-products*/')) {
      return this.products.filter((x) => x.active === 1 && x.fulfillment === 'stock')
        .map((x) => ({ id: x.id }));
    }
    if (sql.includes('/*inv-by-id*/')) {
      return inv.find((i) => i.id === p[0]) || null;
    }
    if (sql.includes('/*stats*/')) return ord.map((o) => ({ ...o }));
    if (sql.includes('/*stats-inv*/')) {
      return inv.map((i) => ({ product_id: i.product_id, status: i.status,
        disabled: this.noDisabledColumn ? 0 : (i.disabled || 0),
        problem: this.noProblemColumns ? 0 : (i.problem || 0) }));
    }
    if (sql.includes('/*stats-products*/')) {
      return [...this.products].sort((a, b) => a.sort - b.sort);
    }
    if (sql.includes('/*inv-one*/')) {
      const i = inv.find((x) => x.id === p[0]);
      return i ? invRow(i) : null;
    }
    if (sql.includes('/*inv-count*/') || sql.includes('/*inv-list*/')) {
      let pi = 0;
      let rows = [...inv];
      if (sql.includes('i.product_id = ?')) { const v = p[pi++]; rows = rows.filter((i) => i.product_id === v); }
      if (sql.includes('i.status = ?')) { const v = p[pi++]; rows = rows.filter((i) => i.status === v); }
      if (sql.includes('COALESCE(i.disabled, 0) = 1')) rows = rows.filter((i) => i.disabled);
      if (sql.includes('COALESCE(i.disabled, 0) = 0')) rows = rows.filter((i) => !i.disabled);
      if (sql.includes('COALESCE(i.problem, 0) = 1')) rows = rows.filter((i) => i.problem);
      rows.sort((a, b) => (b.created_at - a.created_at) || String(b.id).localeCompare(String(a.id)));
      if (sql.includes('/*inv-count*/')) return { c: rows.length };
      if (sql.includes('LIMIT ? OFFSET ?')) rows = rows.slice(p[pi + 1], p[pi + 1] + p[pi]);
      return rows.map(invRow);
    }
    if (sql.includes('/*inv-problem*/')) {
      const i = inv.find((x) => x.id === p[2]);
      if (!i) return 0;
      i.problem = p[0]; i.note = p[1];
      return 1;
    }
    if (sql.includes('/*inv-patch*/')) {
      const i = inv.find((x) => x.id === p[4]);
      if (!i) return 0;
      i.product_id = p[0]; i.payload_enc = p[1]; i.payload_iv = p[2]; i.account_hash = p[3];
      return 1;
    }
    if (sql.includes('/*inv-disable*/')) {
      const i = inv.find((x) => x.id === p[1]);
      if (!i) return 0;
      i.disabled = p[0];
      return 1;
    }
    if (sql.includes('/*inv-delete*/')) {
      const idx = inv.findIndex((x) => x.id === p[0]);
      if (idx < 0) return 0;
      inv.splice(idx, 1);
      return 1;
    }
    if (sql.includes('FROM products WHERE active = 1')) {
      return this.products.filter((x) => x.active === 1).sort((a, b) => a.sort - b.sort);
    }
    if (sql.includes('FROM products WHERE id = ?')) {
      return this.products.find((x) => x.id === p[0]) || null;
    }
    if (sql.includes('COUNT(*) AS c FROM inventory_items') && sql.includes('product_id = ?')) {
      return { c: inv.filter((i) => i.product_id === p[0] && this._available(i, p[1])).length };
    }
    if (sql.includes('GROUP BY product_id, status')) {
      const map = new Map();
      for (const i of inv) {
        const k = `${i.product_id}|${i.status}`;
        map.set(k, (map.get(k) || 0) + 1);
      }
      return [...map.entries()].map(([k, c]) => {
        const [product_id, status] = k.split('|');
        return { product_id, status, c };
      });
    }
    if (sql.startsWith('SELECT id FROM inventory_items WHERE product_id = ?') && !sql.includes('account_hash')) {
      const c = inv.filter((i) => i.product_id === p[0] && this._available(i, p[1]))
        .sort((a, b) => a.created_at - b.created_at)[0];
      return c ? { id: c.id } : null;
    }
    if (sql.startsWith('SELECT id FROM inventory_items WHERE reserved_order_id = ?')) {
      const c = inv.find((i) => i.reserved_order_id === p[0] && i.status === 'reserved');
      return c ? { id: c.id } : null;
    }
    if (sql.startsWith('UPDATE inventory_items') && sql.includes("SET status = 'reserved'")) {
      const [orderId, until, id, now] = p;
      const item = inv.find((i) => i.id === id);
      if (!item || !this._available(item, now)) return 0;
      item.status = 'reserved'; item.reserved_order_id = orderId; item.reserved_until = until;
      return 1;
    }
    if (sql.startsWith('UPDATE inventory_items') && sql.includes("SET status = 'delivered'") && sql.includes('reserved_order_id = ?')) {
      const [orderId, id, reservedOrderId] = p;
      const item = inv.find((i) => i.id === id);
      if (!item || item.status !== 'reserved' || item.reserved_order_id !== reservedOrderId) return 0;
      item.status = 'delivered'; item.delivered_order_id = orderId;
      return 1;
    }
    if (sql.startsWith('UPDATE inventory_items') && sql.includes("SET status = 'delivered'")) {
      const [orderId, id, now] = p;
      const item = inv.find((i) => i.id === id);
      if (!item || !this._available(item, now)) return 0;
      item.status = 'delivered'; item.delivered_order_id = orderId;
      return 1;
    }
    if (sql.startsWith('UPDATE inventory_items') && sql.includes("SET status = 'available'") && sql.includes('WHERE id = ?')) {
      const item = inv.find((i) => i.id === p[0] && i.reserved_order_id === p[1]);
      if (!item) return 0;
      item.status = 'available'; item.reserved_order_id = null; item.reserved_until = null;
      return 1;
    }
    if (sql.startsWith('UPDATE inventory_items') && sql.includes("SET status = 'available'")
        && sql.includes('WHERE reserved_order_id = ?')) {
      let n = 0;
      for (const i of inv) {
        if (i.reserved_order_id === p[0] && i.status === 'reserved') {
          i.status = 'available'; i.reserved_order_id = null; i.reserved_until = null; n++;
        }
      }
      return n;
    }
    if (sql.startsWith('UPDATE inventory_items') && sql.includes('SET reserved_until = ?')) {
      let n = 0;
      for (const i of inv) {
        if (i.reserved_order_id === p[1] && i.status === 'reserved') {
          i.reserved_until = p[0]; n++;
        }
      }
      return n;
    }
    if (sql.startsWith('UPDATE inventory_items') && sql.includes("SET status = 'available'")) { // bulk expiry
      let n = 0;
      for (const i of inv) {
        if (i.status === 'reserved' && i.reserved_until < p[0]) {
          i.status = 'available'; i.reserved_order_id = null; i.reserved_until = null; n++;
        }
      }
      return n;
    }
    if (sql.includes('SELECT account_hash FROM inventory_items') && sql.includes('IS NOT NULL')) {
      return inv.filter((i) => i.product_id === p[0] && i.account_hash)
        .map((i) => ({ account_hash: i.account_hash }));
    }
    if (sql.includes('FROM inventory_items WHERE product_id = ? AND account_hash = ?')) {
      const c = inv.find((i) => i.product_id === p[0] && i.account_hash === p[1]);
      return c ? { id: c.id } : null;
    }
    if (sql.startsWith('INSERT INTO inventory_items')) {
      if (p[4] && inv.some((i) => i.product_id === p[1] && i.account_hash === p[4])) {
        throw new Error('UNIQUE constraint failed: account_hash');
      }
      inv.push({
        id: p[0], product_id: p[1], payload_enc: p[2], payload_iv: p[3],
        status: 'available', reserved_order_id: null, reserved_until: null,
        delivered_order_id: null, account_hash: p[4] ?? null, created_at: p[5], disabled: 0,
        problem: 0, note: null,
      });
      return 1;
    }
    if (sql.startsWith('INSERT INTO orders')) {
      ord.push({
        id: p[0], product_id: p[1], email: p[2], contact: p[3], payment_method: p[4],
        amount_twd: p[5], fee_twd: p[6], total_twd: p[7], status: p[8],
        merchant_order_no: p[9], delivery_token_hash: null,
        payment_proof_enc: null, payment_proof_iv: null, proof_submitted_at: null,
        created_at: p[10], paid_at: null, expires_at: p[11], order_token_hash: p[12],
        user_uid: p[13] ?? null, udid: p[14] ?? null, sign_tool: p[15] ?? null,
        usdt_rate: p[16] ?? null, usdt_amount: p[17] ?? null, usdt_address: p[18] ?? null, tx_id: null,
        proof_submit_count: 0, proof_upload_count: 0,
      });
      return 1;
    }
    if (sql.includes('LEFT JOIN deliveries')) {
      return [...ord].sort((a, b) => a.created_at - b.created_at).map((o) => {
        const d = del.find((x) => x.order_id === o.id);
        return {
          ...o,
          delivery_id: d?.id ?? null,
          inventory_item_id: d?.inventory_item_id ?? null,
          viewed_at: d?.viewed_at ?? null,
          delivered_at: d?.created_at ?? null,
        };
      });
    }
    if (sql.startsWith('UPDATE orders SET user_uid = ?')) {
      let n = 0;
      for (const o of ord) {
        if (!o.user_uid && o.email.toLowerCase() === String(p[1]).toLowerCase()) {
          o.user_uid = p[0]; n++;
        }
      }
      return n;
    }
    if (sql.includes('FROM orders o LEFT JOIN products')) {
      return ord.filter((o) => o.user_uid === p[0])
        .sort((a, b) => b.created_at - a.created_at)
        .map((o) => {
          const prod = this.products.find((x) => x.id === o.product_id);
          return { ...o, product_name: prod?.name, variant_label: prod?.variant_label,
            fulfillment: prod?.fulfillment };
        });
    }
    if (sql.includes('FROM orders WHERE merchant_order_no = ?')) {
      return ord.find((o) => o.merchant_order_no === p[0]) || null;
    }
    if (sql.includes('lower(tx_id)')) {
      const c = ord.find((o) => o.tx_id && o.tx_id.toLowerCase() === p[0] && o.id !== p[1]);
      return c ? { id: c.id } : null;
    }
    if (sql.includes('FROM orders WHERE id = ?')) {
      return ord.find((o) => o.id === p[0]) || null;
    }
    if (sql.includes('FROM orders ORDER BY created_at DESC')
        || sql.includes('FROM orders o LEFT JOIN redemption_codes')) {
      return [...ord].sort((a, b) => b.created_at - a.created_at).slice(0, p[0])
        .map((o) => ({ ...o,
          redeem_note: this.redemptionCodes.find((c) => c.id === o.redeem_code_id)?.note ?? null }));
    }
    if (sql.includes("UPDATE orders SET status = 'expired'")) {
      let n = 0;
      for (const o of ord) {
        if (o.status === 'pending' && o.expires_at < p[0]) { o.status = 'expired'; n++; }
      }
      return n;
    }
    if (sql.includes("UPDATE orders SET status = 'procuring'")) {
      const o = ord.find((x) => x.id === p[1]);
      if (!o) return 0;
      o.status = 'procuring'; o.paid_at = p[0];
      return 1;
    }
    if (sql.includes("UPDATE orders SET status = 'delivered'")) {
      const o = ord.find((x) => x.id === p[2]);
      if (!o) return 0;
      o.status = 'delivered'; o.paid_at = o.paid_at ?? p[0]; o.delivery_token_hash = p[1];
      return 1;
    }
    if (sql.includes("SET status = 'awaiting_confirmation'")) {
      const hasVerify = sql.includes('usdt_verified');
      const o = ord.find((x) => x.id === p[hasVerify ? 8 : 5]);
      if (!o) return 0;
      o.status = 'awaiting_confirmation';
      o.payment_proof_enc = p[0]; o.payment_proof_iv = p[1];
      o.proof_submitted_at = p[2]; o.expires_at = p[3]; o.tx_id = p[4] ?? null;
      if (hasVerify) { o.usdt_verified = p[5]; o.usdt_chain_amount = p[6]; o.usdt_verify_note = p[7]; }
      return 1;
    }
    if (sql.startsWith('UPDATE orders SET status = ?')) {
      const o = ord.find((x) => x.id === p[1]);
      if (!o) return 0;
      o.status = p[0];
      return 1;
    }
    if (sql.startsWith('INSERT INTO proof_uploads')) {
      pu.push({ id: p[0], order_id: p[1], kind: p[2], r2_key: p[3],
        content_type: p[4], size: p[5], slot_index: p[6], created_at: p[7], delete_after: p[8] });
      return 1;
    }
    if (sql.startsWith('DELETE FROM proof_uploads')) {
      const i = pu.findIndex((x) => x.id === p[0]);
      if (i < 0) return 0;
      pu.splice(i, 1);
      return 1;
    }
    if (sql.startsWith('UPDATE proof_uploads SET delete_after = ? WHERE order_id = ?')) {
      let n = 0;
      for (const x of pu) if (x.order_id === p[1]) { x.delete_after = p[0]; n++; }
      return n;
    }
    if (sql.startsWith('UPDATE proof_uploads SET delete_after = ? WHERE id = ?')) {
      const x = pu.find((y) => y.id === p[1]);
      if (!x) return 0;
      x.delete_after = p[0];
      return 1;
    }
    if (sql.includes('FROM proof_uploads') && sql.includes('delete_after IS NOT NULL')) {
      return pu.filter((x) => x.delete_after !== null && x.delete_after <= p[0])
        .map((x) => ({ id: x.id, r2_key: x.r2_key }));
    }
    if (sql.includes('FROM proof_uploads WHERE order_id = ? AND kind = ? AND slot_index = ?')) {
      return pu.filter((x) => x.order_id === p[0] && x.kind === p[1] && x.slot_index === p[2]);
    }
    if (sql.includes('FROM proof_uploads WHERE order_id = ? AND kind = ?')) {
      const rows = pu.filter((x) => x.order_id === p[0] && x.kind === p[1])
        .sort((a, b) => (a.slot_index - b.slot_index) || (a.created_at - b.created_at));
      return mode === 'first' ? (rows[0] ? { id: rows[0].id } : null) : rows;
    }
    if (sql.includes('FROM proof_uploads WHERE order_id = ?')) {
      return pu.filter((x) => x.order_id === p[0])
        .sort((a, b) => (a.slot_index - b.slot_index) || (a.created_at - b.created_at));
    }
    if (sql.includes('FROM proof_uploads WHERE id = ?')) {
      return pu.find((x) => x.id === p[0]) || null;
    }
    if (sql.startsWith('INSERT INTO deliveries')) {
      if (del.some((d) => d.order_id === p[1] || (p[2] && d.inventory_item_id === p[2]) || d.token_hash === p[5])) {
        throw new Error('UNIQUE constraint failed');
      }
      del.push({
        id: p[0], order_id: p[1], inventory_item_id: p[2],
        payload_enc: p[3], payload_iv: p[4], token_hash: p[5],
        token_enc: p[6], token_iv: p[7], viewed_at: null, created_at: p[8],
      });
      return 1;
    }
    if (sql.includes('FROM deliveries d')) {
      const d = del.find((x) => x.token_hash === p[0]);
      if (!d) return null;
      const item = inv.find((i) => i.id === d.inventory_item_id);
      const order = ord.find((o) => o.id === d.order_id);
      return {
        delivery_id: d.id, order_id: d.order_id, viewed_at: d.viewed_at,
        payload_enc: d.payload_enc ?? item?.payload_enc,
        payload_iv: d.payload_iv ?? item?.payload_iv,
        product_id: this.orderItems.find((i) => i.id === d.order_item_id)?.product_id
          ?? order?.product_id ?? item?.product_id,
      };
    }
    if (sql.includes('SELECT token_enc, token_iv, viewed_at FROM deliveries')) {
      const d = del.find((x) => x.order_id === p[0]);
      return d ? { token_enc: d.token_enc, token_iv: d.token_iv, viewed_at: d.viewed_at } : null;
    }
    if (sql.startsWith('UPDATE deliveries SET inventory_item_id = NULL')) {
      let n = 0;
      del.forEach((d) => { if (d.inventory_item_id === p[0]) { d.inventory_item_id = null; n++; } });
      return n;
    }
    if (sql.startsWith('UPDATE deliveries SET viewed_at')) {
      const d = del.find((x) => x.id === p[1]);
      if (!d || d.viewed_at) return 0;
      d.viewed_at = p[0];
      return 1;
    }
    if (sql.includes('/*delivery-by-token*/')) {
      return del.find((d) => d.token_hash === p[0]) || null;
    }
    if (sql.includes('/*delivery-files-list*/')) {
      return this.deliveryFiles.filter((f) => f.order_id === p[0])
        .map((f) => ({ ...f }));
    }
    if (sql.includes('/*delivery-file-insert*/')) {
      this.deliveryFiles.push({ id: p[0], order_id: p[1], order_item_id: p[2],
        filename: p[3], ext: p[4], content_type: p[5], size: p[6],
        storage_key: p[7], iv: p[8], created_at: p[9] });
      return 1;
    }
    if (sql.includes('/*delivery-file-one*/') || sql.includes('/*delivery-file-del-one*/')) {
      return this.deliveryFiles.find((f) => f.id === p[0]) || null;
    }
    if (sql.includes('/*delivery-file-delete*/')) {
      const i = this.deliveryFiles.findIndex((f) => f.id === p[0]);
      if (i < 0) return 0;
      this.deliveryFiles.splice(i, 1);
      return 1;
    }
    throw new Error(`FakeD1: unhandled SQL: ${sql}`);
  }
}

class FakeR2 {
  constructor() { this.objects = new Map(); }
  async put(key, bytes, opts) {
    this.objects.set(key, { bytes: new Uint8Array(bytes), contentType: opts?.httpMetadata?.contentType });
  }
  async get(key, type) {
    const o = this.objects.get(key);
    if (!o) return null;
    return type === 'arrayBuffer' ? o.bytes.buffer.slice(o.bytes.byteOffset, o.bytes.byteOffset + o.bytes.byteLength) : { body: o.bytes };
  }
  async delete(key) { this.objects.delete(key); }
}

function makeEnv() {
  return {
    DB: new FakeD1(),
    PROOFS: new FakeR2(),
    ADMIN_TOKEN: 'test-admin-token',
    // 32 zero bytes, base64 — test only, never a real key.
    INVENTORY_KEY: Buffer.alloc(32).toString('base64'),
    NEWEBPAY_MERCHANT_ID: 'TESTMERCHANT',
    NEWEBPAY_HASH_KEY: '12345678901234567890123456789012', // 32 chars, test only
    NEWEBPAY_HASH_IV: '1234567890123456', // 16 chars, test only
    PUBLIC_API_BASE: 'https://api.example.test',
    STORE_URL: 'https://store.example.test',
    ALLOWED_ORIGINS: 'https://store.example.test',
    FIREBASE_PROJECT_ID: FIREBASE_PROJECT,
  };
}

function req(path, { method = 'GET', body, headers = {} } = {}) {
  return new Request(`https://api.example.test${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function addInventory(env, productId, payload, now = NOW) {
  const res = await handleRequest(req('/api/admin/inventory', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
    body: { productId, payload },
  }), env, now);
  assert.equal(res.status, 201);
  return res.json();
}

async function createOrder(env, overrides = {}, now = NOW) {
  const { _uid, _emailVerified, _token, ...bodyOverrides } = overrides;
  const email = bodyOverrides.email || 'buyer@example.test';
  const token = _token === undefined
    ? await mintToken({ sub: _uid || `uid-${email}`, email,
        email_verified: _emailVerified !== false,
        iat: Math.floor(now / 1000) - 60, exp: Math.floor(now / 1000) + 3600 })
    : _token;
  const res = await handleRequest(req('/api/orders', {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: {
      productId: 'cpm2-500', email: 'buyer@example.test',
      contact: 'FB: test', paymentMethod: 'bank', ...bodyOverrides,
    },
  }), env, now);
  const data = await res.json();
  if (data.order && data.payment?.orderToken) data.order._token = data.payment.orderToken;
  return { res, data };
}

async function notify(env, order, { amt, status = 'SUCCESS', tamperSha = false } = {}, now = NOW) {
  const plain = JSON.stringify({
    Status: status,
    Message: 'test',
    Result: {
      MerchantOrderNo: order.merchantOrderNo,
      Amt: amt ?? order.totalTwd,
      TradeNo: 'TESTTRADE1',
      PaymentType: 'CREDIT',
    },
  });
  const tradeInfo = await newebpayEncrypt(env, plain);
  const tradeSha = tamperSha ? 'DEADBEEF' : await newebpayTradeSha(env, tradeInfo);
  const form = new FormData();
  form.set('TradeInfo', tradeInfo);
  form.set('TradeSha', tradeSha);
  const res = await handleRequest(new Request(
    'https://api.example.test/api/payments/newebpay/notify',
    { method: 'POST', body: form }), env, now);
  return { res, data: await res.json() };
}

test('order creation reserves inventory, prices from DB, manual payment instructions', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'demo-acct', password: 'demo-pass' });
  const { res, data } = await createOrder(env, { paymentMethod: 'bank' });
  assert.equal(res.status, 201);
  assert.equal(data.order.amountTwd, 500);
  assert.equal(data.order.feeTwd, 0);
  assert.equal(data.order.totalTwd, 500);
  assert.equal(data.order.status, 'pending');
  assert.equal(data.payment.mode, 'manual');
  assert.equal(data.payment.method, 'bank');
  assert.ok(data.payment.instructions.includes('待填'));
  assert.equal(env.DB.inventory[0].status, 'reserved');
  assert.equal(env.DB.inventory[0].reserved_order_id, data.order.id);
  // Payload must be encrypted at rest, not plaintext.
  assert.ok(!env.DB.inventory[0].payload_enc.includes('demo-acct'));
});

test('Apple 點數 orders have no extra fee; gateway methods are not accepted at launch', async () => {
  const env = makeEnv();
  const { res, data } = await createOrder(env, { productId: 'disney-30', paymentMethod: 'apple' });
  assert.equal(res.status, 201, 'made-to-order Disney+ needs no stock');
  assert.equal(data.order.totalTwd, 99);
  assert.equal(data.order.fulfillment, 'made_to_order');
  assert.ok(data.payment.nextStep.includes('客服處理交付'));
  assert.ok(!data.payment.nextStep.includes('採購'));
  assert.equal(data.order.feeTwd, 0);
  assert.equal(data.payment.method, 'apple');
  const bad = await createOrder(env, { productId: 'disney-30', paymentMethod: 'credit' });
  assert.equal(bad.res.status, 400);
});

test('out of stock: order creation returns 409 and creates no order', async () => {
  const env = makeEnv();
  const { res, data } = await createOrder(env);
  assert.equal(res.status, 409);
  assert.equal(data.error, 'out_of_stock');
  assert.equal(env.DB.orders.length, 0);
});

test('[未啟用] paid webhook claims inventory once; duplicate webhook is idempotent', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'demo-acct', password: 'demo-pass' });
  await addInventory(env, 'cpm2-500', { account: 'demo-acct-2', password: 'demo-pass-2' });
  const { data } = await createOrder(env);

  const first = await notify(env, data.order);
  assert.equal(first.res.status, 200);
  assert.equal(first.data.delivered, true);
  assert.equal(env.DB.orders[0].status, 'delivered');
  assert.equal(env.DB.deliveries.length, 1);
  assert.equal(env.DB.inventory.filter((i) => i.status === 'delivered').length, 1);

  const dup = await notify(env, data.order);
  assert.equal(dup.res.status, 200);
  assert.equal(dup.data.duplicate, true);
  assert.equal(env.DB.deliveries.length, 1, 'must not deliver a second item');
  assert.equal(env.DB.inventory.filter((i) => i.status === 'delivered').length, 1);
  assert.equal(env.DB.inventory.filter((i) => i.status === 'available').length, 1);
});

test('delivery token reveals payload repeatedly, only with order token/login', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'demo-acct', password: 'demo-pass' });
  const { data } = await createOrder(env);
  await notify(env, data.order);

  // Email + order id alone: status only, no delivery token.
  const anon = await (await handleRequest(
    req(`/api/orders/${data.order.id}/status?email=buyer@example.test`), env, NOW)).json();
  assert.equal(anon.order.status, 'delivered');
  assert.equal(anon.order.deliveryToken, undefined);
  assert.equal(anon.order.deliveryRequiresLogin, true);
  const statusRes = await handleRequest(
    req(`/api/orders/${data.order.id}/status?email=buyer@example.test&orderToken=${data.order._token}`), env, NOW);
  const status = await statusRes.json();
  assert.equal(status.order.status, 'delivered');
  assert.ok(status.order.deliveryToken);

  const reveal = await handleRequest(req(`/api/delivery/${status.order.deliveryToken}`), env, NOW);
  assert.equal(reveal.status, 200);
  const revealed = await reveal.json();
  assert.deepEqual(revealed.payload, { account: 'demo-acct', password: 'demo-pass' });

  const again = await handleRequest(req(`/api/delivery/${status.order.deliveryToken}`), env, NOW);
  assert.equal(again.status, 200); // 客人可重複查看購買的帳號
});

test('[未啟用] webhook with tampered TradeSha or wrong amount does not deliver', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  const { data } = await createOrder(env);

  const badSha = await notify(env, data.order, { tamperSha: true });
  assert.equal(badSha.res.status, 400);
  assert.equal(env.DB.deliveries.length, 0);

  const badAmt = await notify(env, data.order, { amt: 1 });
  assert.equal(badAmt.res.status, 400);
  assert.equal(badAmt.data.error, 'amount_mismatch');
  assert.equal(env.DB.deliveries.length, 0);
  assert.equal(env.DB.orders[0].status, 'pending');
});

test('reservation expiry releases inventory and expires the pending order', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  const { data } = await createOrder(env);
  assert.equal(env.DB.inventory[0].status, 'reserved');

  const later = NOW + 31 * 60 * 1000; // past the 30-minute reservation
  const expireRes = await handleRequest(req('/api/admin/expire', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, later);
  const expired = await expireRes.json();
  assert.equal(expired.inventoryReleased, 1);
  assert.equal(expired.ordersExpired, 1);
  assert.equal(env.DB.inventory[0].status, 'available');
  assert.equal(env.DB.orders[0].status, 'expired');

  // The released item can be sold again.
  const again = await createOrder(env, {}, later);
  assert.equal(again.res.status, 201);
  assert.notEqual(again.data.order.id, data.order.id);
});

test('[未啟用] paid webhook after reservation was taken flags paid_out_of_stock', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  const first = await createOrder(env);
  // Reservation expires, a second buyer reserves + pays for the only item.
  const later = NOW + 31 * 60 * 1000;
  const second = await createOrder(env, { email: 'second@example.test' }, later);
  assert.equal(second.res.status, 201);
  const secondNotify = await notify(env, second.data.order, {}, later);
  assert.equal(secondNotify.data.delivered, true);
  // First buyer pays late (e.g. slow CVS payment): nothing left to deliver.
  const lateNotify = await notify(env, first.data.order, {}, later + 1000);
  assert.equal(lateNotify.data.outOfStock, true);
  const firstOrder = env.DB.orders.find((o) => o.id === first.data.order.id);
  assert.equal(firstOrder.status, 'paid_out_of_stock');
  assert.equal(env.DB.deliveries.length, 1);
});

test('admin endpoints require ADMIN_TOKEN', async () => {
  const env = makeEnv();
  const noAuth = await handleRequest(req('/api/admin/stock'), env, NOW);
  assert.equal(noAuth.status, 401);
  const ok = await handleRequest(req('/api/admin/stock', {
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW);
  assert.equal(ok.status, 200);
});

test('products endpoint reports stock and hides inactive CarX', async () => {
  const env = makeEnv();
  const res = await handleRequest(req('/api/products'), env, NOW);
  const { products } = await res.json();
  assert.ok(!products.some((p) => p.id === 'carx-street'));
  assert.equal(products.find((p) => p.id === 'disney-30').fulfillment, 'made_to_order');
  assert.equal(products.find((p) => p.id === 'disney-30').stockAvailable, null);
  assert.equal(products.find((p) => p.id === 'cpm2-500').stockAvailable, 0);
});

// ------------------------------------------------ manual confirm flow
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
async function uploadProofImage(env, order, {
  email = 'buyer@example.test', orderToken, bytes = PNG_BYTES,
  type = 'image/png', now = NOW, slotIndex = 0,
} = {}) {
  const form = new FormData();
  form.set('email', email);
  form.set('orderToken', orderToken ?? order._token ?? '');
  form.set('slotIndex', String(slotIndex));
  form.set('file', new File([bytes], 'proof.png', { type }));
  const res = await handleRequest(new Request(
    `https://api.example.test/api/orders/${order.id}/proof-image`,
    { method: 'POST', body: form }), env, now);
  return { res, data: await res.json() };
}
async function submitProof(env, order, proof, email = 'buyer@example.test', now = NOW, orderToken, { upload = true } = {}) {
  if (upload) {
    const up = await uploadProofImage(env, order, { email, orderToken, now });
    assert.equal(up.res.status, 201, `proof image upload: ${JSON.stringify(up.data)}`);
  }
  const res = await handleRequest(req(`/api/orders/${order.id}/payment-proof`, {
    method: 'POST', body: { email, proof, orderToken: orderToken ?? order._token },
  }), env, now);
  return { res, data: await res.json() };
}
async function adminAction(env, order, action, now = NOW) {
  const res = await handleRequest(req(`/api/admin/orders/${order.id}/${action}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, now);
  return { res, data: await res.json() };
}

test('bank proof -> 待確認 -> admin confirm delivers once, duplicate confirm idempotent', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'demo-acct', password: 'demo-pass' });
  await addInventory(env, 'cpm2-500', { account: 'demo-acct-2', password: 'demo-pass-2' });
  const { data } = await createOrder(env, { paymentMethod: 'bank' });

  const badProof = await submitProof(env, data.order, { lastFive: '12', amount: 500, paidAtText: '12/12 21:00', payerName: '王小明' });
  assert.equal(badProof.res.status, 400);

  const proof = await submitProof(env, data.order,
    { lastFive: '12345', amount: 500, paidAtText: '12/12 21:00', payerName: '王小明' });
  assert.equal(proof.res.status, 200);
  assert.equal(proof.data.status, 'awaiting_confirmation');
  assert.equal(env.DB.orders[0].status, 'awaiting_confirmation');
  // Proof is encrypted at rest.
  assert.ok(env.DB.orders[0].payment_proof_enc);
  assert.ok(!env.DB.orders[0].payment_proof_enc.includes('12345'));
  // Reservation is extended while awaiting confirmation.
  assert.ok(env.DB.inventory[0].reserved_until > NOW + 60 * 60 * 1000);

  // Admin list shows decrypted proof for verification.
  const listRes = await handleRequest(req('/api/admin/orders', {
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW);
  const { orders } = await listRes.json();
  assert.equal(orders[0].proof.lastFive, '12345');
  assert.equal(orders[0].proof.amount, 500);
  assert.equal(orders[0].proof.payerName, '王小明');
  assert.equal(orders[0].amountMismatch, false);
  assert.equal(orders[0].payment_proof_enc, undefined);

  const confirm = await adminAction(env, data.order, 'confirm');
  assert.equal(confirm.res.status, 200);
  assert.equal(confirm.data.delivered, true);
  assert.equal(env.DB.orders[0].status, 'delivered');
  assert.equal(env.DB.deliveries.length, 1);

  const dup = await adminAction(env, data.order, 'confirm');
  assert.equal(dup.res.status, 200);
  assert.equal(dup.data.duplicate, true);
  assert.equal(env.DB.deliveries.length, 1, 'duplicate confirm must not deliver twice');
  assert.equal(env.DB.inventory.filter((i) => i.status === 'available').length, 1);
});

test('Apple 點數 serial encrypted; Disney+ confirm -> procuring, fulfill delivers once', async () => {
  const env = makeEnv();
  const { data } = await createOrder(env, { productId: 'disney-30', paymentMethod: 'apple' });
  const serial = 'DEMO-SERIAL-1234';
  const proof = await submitProof(env, data.order, { serial });
  assert.equal(proof.res.status, 200);
  assert.ok(!JSON.stringify(env.DB.orders[0]).includes(serial),
    'serial must not be stored in plaintext');
  const confirm = await adminAction(env, data.order, 'confirm');
  assert.equal(confirm.data.procuring, true);
  assert.equal(env.DB.orders[0].status, 'procuring');
  assert.equal(env.DB.deliveries.length, 0, 'no delivery before admin fulfills');
  const dupConfirm = await adminAction(env, data.order, 'confirm');
  assert.equal(dupConfirm.data.duplicate, true);
  assert.equal(dupConfirm.data.procuring, true);

  const status = await (await handleRequest(
    req(`/api/orders/${data.order.id}/status?email=buyer@example.test`), env, NOW)).json();
  assert.equal(status.order.status, 'procuring');
  assert.equal(status.order.fulfillment, 'made_to_order');
  assert.equal(status.order.deliveryToken, undefined);

  const noAuth = await handleRequest(req(`/api/admin/orders/${data.order.id}/fulfill`, {
    method: 'POST', body: { payload: 'demo delivery' },
  }), env, NOW);
  assert.equal(noAuth.status, 401);
  const empty = await handleRequest(req(`/api/admin/orders/${data.order.id}/fulfill`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
    body: { payload: '   ' },
  }), env, NOW);
  assert.equal(empty.status, 400);

  const fulfill = await handleRequest(req(`/api/admin/orders/${data.order.id}/fulfill`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
    body: { payload: 'Disney+ 登入資訊（示範）\n指定位置：第 2 個位置' },
  }), env, NOW);
  assert.equal(fulfill.status, 200);
  assert.equal((await fulfill.json()).delivered, true);
  assert.equal(env.DB.orders[0].status, 'delivered');
  assert.ok(!JSON.stringify(env.DB.deliveries[0]).includes('指定位置'),
    'made-to-order payload must be encrypted at rest');

  const dupFulfill = await handleRequest(req(`/api/admin/orders/${data.order.id}/fulfill`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
    body: { payload: 'again' },
  }), env, NOW);
  assert.equal((await dupFulfill.json()).duplicate, true);
  assert.equal(env.DB.deliveries.length, 1);

  const status2 = await (await handleRequest(
    req(`/api/orders/${data.order.id}/status?email=buyer@example.test&orderToken=${data.order._token}`), env, NOW)).json();
  assert.ok(status2.order.deliveryToken);
  const reveal = await handleRequest(req(`/api/delivery/${status2.order.deliveryToken}`), env, NOW);
  assert.equal(reveal.status, 200);
  assert.ok((await reveal.json()).payload.includes('指定位置'));
  const again = await handleRequest(req(`/api/delivery/${status2.order.deliveryToken}`), env, NOW);
  assert.equal(again.status, 200); // 客人可重複查看購買的帳號
});

test('admin reject releases stock and order can no longer submit proof', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  const { data } = await createOrder(env, { paymentMethod: 'bank' });
  await submitProof(env, data.order, { lastFive: '99999', amount: 500, paidAtText: '12/12 22:00', payerName: '王小明' });
  assert.equal(env.DB.inventory[0].status, 'reserved');

  const reject = await adminAction(env, data.order, 'reject');
  assert.equal(reject.res.status, 200);
  assert.equal(reject.data.released, 1);
  assert.equal(env.DB.orders[0].status, 'rejected');
  assert.equal(env.DB.inventory[0].status, 'available');

  const dupReject = await adminAction(env, data.order, 'reject');
  assert.equal(dupReject.data.duplicate, true);

  const lateProof = await submitProof(env, data.order,
    { lastFive: '99999', amount: 500, paidAtText: '12/12 22:05', payerName: '王小明' },
    'buyer@example.test', NOW, undefined, { upload: false });
  assert.equal(lateProof.res.status, 409);

  // Released item can be sold to the next buyer.
  const again = await createOrder(env, { email: 'next@example.test' });
  assert.equal(again.res.status, 201);
});

test('confirm/reject require ADMIN_TOKEN; delivered order cannot be rejected', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  const { data } = await createOrder(env);
  const noAuth = await handleRequest(
    req(`/api/admin/orders/${data.order.id}/confirm`, { method: 'POST' }), env, NOW);
  assert.equal(noAuth.status, 401);
  // Confirm before proof submission is refused (409), no delivery.
  const early = await adminAction(env, data.order, 'confirm');
  assert.equal(early.res.status, 409);
  assert.equal(env.DB.deliveries.length, 0);
  await submitProof(env, data.order,
    { lastFive: '12345', amount: 500, paidAtText: '12/13 08:00', payerName: '王小明' });
  await adminAction(env, data.order, 'confirm');
  const reject = await adminAction(env, data.order, 'reject');
  assert.equal(reject.res.status, 409);
});

test('bank details only revealed with order token; amount mismatch flagged for admin', async () => {
  const env = makeEnv();
  env.BANK_TRANSFER_INFO = 'TEST-BANK-ACCOUNT-INFO';
  await addInventory(env, 'cpm2-500', 'demo');
  const { data } = await createOrder(env, { paymentMethod: 'bank' });
  assert.ok(data.payment.instructions.includes('TEST-BANK-ACCOUNT-INFO'));
  assert.ok(data.payment.orderToken);
  assert.ok(data.payment.nextStep.includes('不接受代收代付'));

  // Public products endpoint must not leak bank details.
  const pub = await handleRequest(req('/api/products'), env, NOW);
  assert.ok(!(await pub.text()).includes('TEST-BANK-ACCOUNT-INFO'));

  // Instructions endpoint requires the order token.
  const noToken = await handleRequest(
    req(`/api/orders/${data.order.id}/payment-instructions`), env, NOW);
  assert.equal(noToken.status, 404);
  const wrongToken = await handleRequest(
    req(`/api/orders/${data.order.id}/payment-instructions?token=wrong`), env, NOW);
  assert.equal(wrongToken.status, 404);
  const okRes = await handleRequest(req(
    `/api/orders/${data.order.id}/payment-instructions?token=${data.payment.orderToken}`), env, NOW);
  assert.equal(okRes.status, 200);
  const instr = await okRes.json();
  assert.ok(instr.instructions.includes('TEST-BANK-ACCOUNT-INFO'));
  assert.ok(instr.rules.includes('金額須與訂單金額完全一致'));
  assert.ok(instr.rules.includes('退款僅退回原付款帳戶'));

  // Proof without token is rejected; wrong amount is flagged, not auto-delivered.
  const noTokProof = await submitProof(env, data.order,
    { lastFive: '12345', amount: 499, paidAtText: '12/12 21:00', payerName: '王小明' },
    'buyer@example.test', NOW, 'wrong-token', { upload: false });
  assert.equal(noTokProof.res.status, 403);
  const proof = await submitProof(env, data.order,
    { lastFive: '12345', amount: 499, paidAtText: '12/12 21:00', payerName: '王小明' });
  assert.equal(proof.res.status, 200);
  const listRes = await handleRequest(req('/api/admin/orders', {
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW);
  const { orders } = await listRes.json();
  assert.equal(orders[0].amountMismatch, true);
  assert.equal(env.DB.orders[0].status, 'awaiting_confirmation');
});

test('admin export returns order/payment/delivery records as JSON and CSV', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  const { data } = await createOrder(env, { paymentMethod: 'bank' });
  await submitProof(env, data.order,
    { lastFive: '12345', amount: 500, paidAtText: '12/12 21:00', payerName: '王小明' });
  await adminAction(env, data.order, 'confirm');

  const noAuth = await handleRequest(req('/api/admin/export'), env, NOW);
  assert.equal(noAuth.status, 401);

  const jsonRes = await handleRequest(req('/api/admin/export?format=json', {
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW);
  assert.equal(jsonRes.status, 200);
  const { records } = await jsonRes.json();
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'delivered');
  assert.equal(records[0].proof.payerName, '王小明');
  assert.ok(records[0].delivery_id);
  assert.ok(records[0].delivered_at);

  const csvRes = await handleRequest(req('/api/admin/export?format=csv', {
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW);
  assert.equal(csvRes.status, 200);
  const csv = await csvRes.text();
  assert.ok(csv.startsWith('id,product_id,email'));
  assert.ok(csv.includes('王小明'));
  assert.ok(csv.includes('12345'));
});

// ------------------------------------------------ proof image uploads
test('proof image upload requires order token + matching email', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  const { data } = await createOrder(env, { paymentMethod: 'bank' });
  const noTok = await uploadProofImage(env, data.order, { orderToken: '' });
  assert.equal(noTok.res.status, 403);
  const wrongTok = await uploadProofImage(env, data.order, { orderToken: 'wrong' });
  assert.equal(wrongTok.res.status, 403);
  const wrongEmail = await uploadProofImage(env, data.order, { email: 'other@example.test' });
  assert.equal(wrongEmail.res.status, 404);
  assert.equal(env.PROOFS.objects.size, 0);
  const ok = await uploadProofImage(env, data.order);
  assert.equal(ok.res.status, 201);
  assert.equal(ok.data.kind, 'bank_receipt');
  assert.equal(env.PROOFS.objects.size, 1);
  assert.equal(env.DB.proofUploads.length, 1);
  assert.ok(!JSON.stringify(ok.data).includes('proofs/'), 'r2 key must not be exposed');
});

test('proof image rejects non-image, spoofed type and oversize files', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  const { data } = await createOrder(env, { paymentMethod: 'bank' });
  const text = await uploadProofImage(env, data.order, {
    bytes: new TextEncoder().encode('not an image'), type: 'text/plain',
  });
  assert.equal(text.res.status, 400);
  const spoofed = await uploadProofImage(env, data.order, {
    bytes: new TextEncoder().encode('not an image'), type: 'image/png',
  });
  assert.equal(spoofed.res.status, 400);
  const big = new Uint8Array(8 * 1024 * 1024 + 1);
  big.set(PNG_BYTES);
  const oversize = await uploadProofImage(env, data.order, { bytes: big });
  assert.equal(oversize.res.status, 413);
  assert.equal(env.PROOFS.objects.size, 0);
  assert.equal(env.DB.proofUploads.length, 0);
});

test('proof image required before 待確認 for both bank and Apple', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  await addInventory(env, 'disney-30', 'demo slot');
  const bank = await createOrder(env, { paymentMethod: 'bank' });
  const noImg = await submitProof(env, bank.data.order,
    { lastFive: '12345', amount: 500, paidAtText: '12/12 21:00', payerName: '王小明' },
    'buyer@example.test', NOW, undefined, { upload: false });
  assert.equal(noImg.res.status, 400);
  assert.equal(noImg.data.error, 'proof_image_required');
  assert.equal(env.DB.orders.find((o) => o.id === bank.data.order.id).status, 'pending');

  const apple = await createOrder(env, { productId: 'disney-30', paymentMethod: 'apple' });
  const noPhoto = await submitProof(env, apple.data.order, { serial: 'DEMO-SERIAL-1234' },
    'buyer@example.test', NOW, undefined, { upload: false });
  assert.equal(noPhoto.res.status, 400);
  assert.equal(noPhoto.data.error, 'proof_image_required');

  // With the photo uploaded, typed serial + photo both reach the admin.
  const withPhoto = await submitProof(env, apple.data.order, { serial: 'DEMO-SERIAL-1234' });
  assert.equal(withPhoto.res.status, 200);
  const listRes = await handleRequest(req('/api/admin/orders', {
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW);
  const { orders } = await listRes.json();
  const appleOrder = orders.find((o) => o.id === apple.data.order.id);
  assert.equal(appleOrder.proof.serial, 'DEMO-SERIAL-1234');
  assert.equal(appleOrder.proofUploads.length, 1);
  assert.equal(appleOrder.proofUploads[0].kind, 'apple_serial');
  assert.equal(appleOrder.proof.proofUploadId, appleOrder.proofUploads[0].id);
});

test('admin-only proof image fetch; manual delete removes object + metadata', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  const { data } = await createOrder(env, { paymentMethod: 'bank' });
  const up = await uploadProofImage(env, data.order);
  const id = up.data.proofUploadId;

  const noAuth = await handleRequest(req(`/api/admin/proof-uploads/${id}`), env, NOW);
  assert.equal(noAuth.status, 401);
  const ok = await handleRequest(req(`/api/admin/proof-uploads/${id}`, {
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.equal(ok.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), PNG_BYTES);

  const delNoAuth = await handleRequest(
    req(`/api/admin/proof-uploads/${id}`, { method: 'DELETE' }), env, NOW);
  assert.equal(delNoAuth.status, 401);
  const del = await handleRequest(req(`/api/admin/proof-uploads/${id}`, {
    method: 'DELETE', headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW);
  assert.equal(del.status, 200);
  assert.equal(env.PROOFS.objects.size, 0);
  assert.equal(env.DB.proofUploads.length, 0);
  const gone = await handleRequest(req(`/api/admin/proof-uploads/${id}`, {
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW);
  assert.equal(gone.status, 404);
});

test('re-upload replaces previous proof image', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  const { data } = await createOrder(env, { paymentMethod: 'bank' });
  await uploadProofImage(env, data.order);
  const second = await uploadProofImage(env, data.order, { now: NOW + 1000 });
  assert.equal(second.res.status, 201);
  assert.equal(env.PROOFS.objects.size, 1);
  assert.equal(env.DB.proofUploads.length, 1);
  assert.equal(env.DB.proofUploads[0].id, second.data.proofUploadId);
});

test('cleanup deletes proof image 30 days after delivery, not before', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  const { data } = await createOrder(env, { paymentMethod: 'bank' });
  await submitProof(env, data.order,
    { lastFive: '12345', amount: 500, paidAtText: '12/12 21:00', payerName: '王小明' });
  await adminAction(env, data.order, 'confirm');
  const DAY = 24 * 60 * 60 * 1000;
  assert.equal(env.DB.proofUploads[0].delete_after, NOW + 30 * DAY);

  const early = await handleRequest(req('/api/admin/proof-cleanup', {
    method: 'POST', headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW + 29 * DAY);
  assert.equal((await early.json()).proofImagesDeleted, 0);
  assert.equal(env.PROOFS.objects.size, 1);

  const due = await handleRequest(req('/api/admin/proof-cleanup', {
    method: 'POST', headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW + 30 * DAY);
  assert.equal((await due.json()).proofImagesDeleted, 1);
  assert.equal(env.PROOFS.objects.size, 0);
  assert.equal(env.DB.proofUploads.length, 0);
});

// ------------------------------------------------ bulk import + multi-card Apple
test('parseBulkInventory handles CSV, ----, header, dedupe and invalid lines', () => {
  const parsed = parseBulkInventory([
    'account,password',
    'user1,pass1',
    'user2----pass2',
    '"user3","pa,ss3"',
    'USER1,other-pass',
    'no-separator-line',
    'user4,',
    '',
    'user5\tpass5',
  ].join('\n'));
  assert.equal(parsed.entries.length, 4);
  assert.deepEqual(parsed.entries.map((e) => e.account), ['user1', 'user2', 'user3', 'user5']);
  assert.equal(parsed.entries[2].password, 'pa,ss3');
  assert.equal(parsed.duplicatesInBatch, 1);
  assert.equal(parsed.errors.length, 2);
});

test('bulk import encrypts, dedupes against existing stock, rejects made-to-order', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'existing1', password: 'pw0' });
  const text = [
    'existing1,pw0',
    'bulk1,pw1',
    'bulk2----pw2',
    'BULK1,pwX',
    'broken-line',
  ].join('\n');
  const noAuth = await handleRequest(req('/api/admin/inventory/bulk', {
    method: 'POST', body: { productId: 'cpm2-500', text },
  }), env, NOW);
  assert.equal(noAuth.status, 401);

  const res = await handleRequest(req('/api/admin/inventory/bulk', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
    body: { productId: 'cpm2-500', text },
  }), env, NOW);
  assert.equal(res.status, 201);
  const data = await res.json();
  assert.equal(data.added, 2);
  assert.equal(data.duplicatesInBatch, 1);
  assert.equal(data.duplicatesExisting, 1);
  assert.equal(data.invalid, 1);
  assert.equal(env.DB.inventory.length, 3);
  assert.ok(!JSON.stringify(env.DB.inventory).includes('bulk1'),
    'bulk payloads must be encrypted at rest');
  assert.ok(env.DB.inventory.every((i) => i.account_hash));

  // Re-importing the same list adds nothing.
  const again = await handleRequest(req('/api/admin/inventory/bulk', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
    body: { productId: 'cpm2-500', text },
  }), env, NOW);
  const againData = await again.json();
  assert.equal(againData.added, 0);
  assert.equal(againData.duplicatesExisting, 3);

  const disney = await handleRequest(req('/api/admin/inventory/bulk', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
    body: { productId: 'disney-30', text: 'a,b' },
  }), env, NOW);
  assert.equal(disney.status, 400);
});

test('Apple multi-card: each serial needs its own photo, total must cover order', async () => {
  const env = makeEnv();
  const { data } = await createOrder(env, { productId: 'disney-30', paymentMethod: 'apple' });
  assert.equal(data.order.totalTwd, 99);

  const up0 = await uploadProofImage(env, data.order, { slotIndex: 0 });
  const up1 = await uploadProofImage(env, data.order, { slotIndex: 1, now: NOW + 1000 });
  assert.equal(up0.res.status, 201);
  assert.equal(up1.res.status, 201);
  assert.equal(env.DB.proofUploads.length, 2, 'different slots keep both photos');
  assert.deepEqual(env.DB.proofUploads.map((u) => u.slot_index).sort(), [0, 1]);

  // Insufficient total (50 + 40 < 99) is rejected.
  const short = await submitProof(env, data.order, {
    entries: [
      { serial: 'CARD-AAAA-1111', amount: 50, proofUploadId: up0.data.proofUploadId },
      { serial: 'CARD-BBBB-2222', amount: 40, proofUploadId: up1.data.proofUploadId },
    ],
    totalAmount: 90,
  }, 'buyer@example.test', NOW, undefined, { upload: false });
  assert.equal(short.res.status, 400);
  assert.equal(short.data.error, 'apple_total_insufficient');

  // Reusing one photo for two serials is rejected.
  const reused = await submitProof(env, data.order, {
    entries: [
      { serial: 'CARD-AAAA-1111', amount: 50, proofUploadId: up0.data.proofUploadId },
      { serial: 'CARD-BBBB-2222', amount: 50, proofUploadId: up0.data.proofUploadId },
    ],
    totalAmount: 100,
  }, 'buyer@example.test', NOW, undefined, { upload: false });
  assert.equal(reused.res.status, 400);
  assert.equal(reused.data.error, 'proof_image_required');

  // Two NT$50 cards cover the NT$99 order.
  const ok = await submitProof(env, data.order, {
    entries: [
      { serial: 'CARD-AAAA-1111', amount: 50, proofUploadId: up0.data.proofUploadId },
      { serial: 'CARD-BBBB-2222', amount: 50, proofUploadId: up1.data.proofUploadId },
    ],
    totalAmount: 100,
  }, 'buyer@example.test', NOW, undefined, { upload: false });
  assert.equal(ok.res.status, 200);
  assert.ok(!JSON.stringify(env.DB.orders[0]).includes('CARD-AAAA'),
    'serials must be encrypted at rest');

  const listRes = await handleRequest(req('/api/admin/orders', {
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW);
  const { orders } = await listRes.json();
  assert.equal(orders[0].proof.entries.length, 2);
  assert.equal(orders[0].proof.totalAmount, 100);
  assert.equal(orders[0].proofUploads.length, 2);
  assert.equal(orders[0].amountMismatch, false);

  // Re-uploading slot 1 replaces only that photo.
  const reUp = await uploadProofImage(env, data.order, { slotIndex: 1, now: NOW + 2000 });
  assert.equal(reUp.res.status, 201);
  assert.equal(env.DB.proofUploads.length, 2);
  assert.equal(env.PROOFS.objects.size, 2);
});

test('firebase token verification: valid token, wrong aud/iss/exp/signature rejected', async () => {
  const env = makeEnv();
  const good = await mintToken();
  const user = await verifyFirebaseIdToken(good, env, NOW);
  assert.equal(user.uid, 'uid-buyer-1');
  assert.equal(user.email, 'buyer@example.test');
  assert.equal(user.emailVerified, true);
  await assert.rejects(verifyFirebaseIdToken(await mintToken({ aud: 'other' }), env, NOW));
  await assert.rejects(verifyFirebaseIdToken(
    await mintToken({ iss: 'https://securetoken.google.com/other' }), env, NOW));
  await assert.rejects(verifyFirebaseIdToken(
    await mintToken({ exp: Math.floor(NOW / 1000) - 10 }), env, NOW));
  await assert.rejects(verifyFirebaseIdToken(good + 'x', env, NOW));
  await assert.rejects(verifyFirebaseIdToken('not-a-jwt', env, NOW));
  const otherKey = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  await assert.rejects(verifyFirebaseIdToken(
    await mintToken({}, {}, otherKey.privateKey), env, NOW));
});

test('ordering requires login; order binds uid and email comes from token', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  const noLogin = await createOrder(env, { _token: null });
  assert.equal(noLogin.res.status, 401);
  assert.equal(noLogin.data.error, 'login_required');
  const badToken = await createOrder(env, { _token: 'garbage.token.here' });
  assert.equal(badToken.res.status, 401);
  // Body email is ignored in favour of the token email.
  const { res, data } = await createOrder(env, { email: 'spoofed@example.test', _uid: 'uid-real' });
  // helper mints token with spoofed email, so use explicit token instead:
  assert.equal(res.status, 201);
  assert.equal(env.DB.orders[0].user_uid, 'uid-real');
  const env2 = makeEnv();
  await addInventory(env2, 'cpm2-500', { account: 'a2', password: 'p2' });
  const token = await mintToken({ sub: 'uid-real-2', email: 'real@example.test' });
  const r2 = await createOrder(env2, { _token: token, email: 'spoofed@example.test' });
  assert.equal(r2.res.status, 201);
  assert.equal(r2.data.order.email, 'real@example.test');
  assert.equal(env2.DB.orders[0].email, 'real@example.test');
  assert.equal(env2.DB.orders[0].user_uid, 'uid-real-2');
});

test('my orders: only own orders, delivery token included, legacy claim needs verified email', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  await addInventory(env, 'cpm2-500', { account: 'a2', password: 'p2' });
  const mine = await createOrder(env, { _uid: 'uid-mine', email: 'mine@example.test' });
  await createOrder(env, { _uid: 'uid-other', email: 'other@example.test' });
  // Legacy guest order with same email as mine (user_uid NULL).
  env.DB.orders.push({
    id: 'legacy-1', product_id: 'disney-30', email: 'mine@example.test', contact: '',
    payment_method: 'bank', amount_twd: 99, fee_twd: 0, total_twd: 99, status: 'pending',
    merchant_order_no: 'RMLEGACY', created_at: NOW - 1000, expires_at: NOW + 1000,
    order_token_hash: null, user_uid: null,
  });

  const noAuth = await handleRequest(req('/api/my/orders'), env, NOW);
  assert.equal(noAuth.status, 401);

  const token = await mintToken({ sub: 'uid-mine', email: 'mine@example.test' });
  const res = await handleRequest(req('/api/my/orders', {
    headers: { authorization: `Bearer ${token}` },
  }), env, NOW);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.orders.length, 2); // mine + claimed legacy, not other's
  assert.ok(data.orders.every((o) => o.email === 'mine@example.test'));
  assert.equal(env.DB.orders.find((o) => o.id === 'legacy-1').user_uid, 'uid-mine');

  // Unverified email must not claim legacy orders.
  const env2 = makeEnv();
  env2.DB.orders.push({
    id: 'legacy-2', product_id: 'disney-30', email: 'victim@example.test', contact: '',
    payment_method: 'bank', amount_twd: 99, fee_twd: 0, total_twd: 99, status: 'pending',
    merchant_order_no: 'RMLEGACY2', created_at: NOW - 1000, expires_at: NOW + 1000,
    order_token_hash: null, user_uid: null,
  });
  const unverified = await mintToken(
    { sub: 'uid-attacker', email: 'victim@example.test', email_verified: false });
  const res2 = await handleRequest(req('/api/my/orders', {
    headers: { authorization: `Bearer ${unverified}` },
  }), env2, NOW);
  const data2 = await res2.json();
  assert.equal(data2.orders.length, 0);
  assert.equal(env2.DB.orders[0].user_uid, null);
  assert.ok(mine.data.order.id);
});

test('admin account: verified ADMIN_EMAILS firebase token passes, others rejected', async () => {
  const env = makeEnv();
  env.ADMIN_EMAILS = 'boss@example.test, second@example.test';
  const adminTok = await mintToken({ sub: 'uid-boss', email: 'Boss@Example.Test' });
  const me = await handleRequest(req('/api/admin/me', {
    headers: { authorization: `Bearer ${adminTok}` },
  }), env, NOW);
  assert.equal(me.status, 200);
  assert.deepEqual(await me.json(), { admin: true, via: 'firebase', email: 'boss@example.test' });
  const orders = await handleRequest(req('/api/admin/orders', {
    headers: { authorization: `Bearer ${adminTok}` },
  }), env, NOW);
  assert.equal(orders.status, 200);

  // Non-admin verified user: me=false and admin API 401.
  const userTok = await mintToken({ sub: 'uid-user', email: 'user@example.test' });
  const me2 = await handleRequest(req('/api/admin/me', {
    headers: { authorization: `Bearer ${userTok}` },
  }), env, NOW);
  assert.equal((await me2.json()).admin, false);
  const denied = await handleRequest(req('/api/admin/orders', {
    headers: { authorization: `Bearer ${userTok}` },
  }), env, NOW);
  assert.equal(denied.status, 401);

  // Admin email but unverified: rejected.
  const unverifiedTok = await mintToken(
    { sub: 'uid-fake', email: 'boss@example.test', email_verified: false });
  const denied2 = await handleRequest(req('/api/admin/orders', {
    headers: { authorization: `Bearer ${unverifiedTok}` },
  }), env, NOW);
  assert.equal(denied2.status, 401);

  // Legacy ADMIN_TOKEN still works; no auth -> me=false.
  const me3 = await handleRequest(req('/api/admin/me', {
    headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` },
  }), env, NOW);
  assert.equal((await me3.json()).admin, true);
  const me4 = await handleRequest(req('/api/admin/me'), env, NOW);
  assert.equal(me4.status, 200);
  assert.equal((await me4.json()).admin, false);
});


// --- v7: admin stats + inventory management ---
const adminReq = (env, path, opts = {}) => handleRequest(req(path, {
  ...opts, headers: { authorization: `Bearer ${env.ADMIN_TOKEN}`, ...(opts.headers || {}) },
}), env, opts.now ?? NOW);

test('admin stats: Taipei today/month revenue, pending counts, stock', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 's1', password: 'p1' });
  await addInventory(env, 'cpm2-500', { account: 's2', password: 'p2' });
  await addInventory(env, 'cpm2-300', { account: 's3', password: 'p3' });
  const { data } = await createOrder(env);
  await submitProof(env, data.order, {
    payerName: '王小明', lastFive: '12345', amount: 500, paidAtText: '今天',
  }, 'buyer@example.test', NOW, data.order._token);
  // awaiting_confirmation before confirm
  let res = await adminReq(env, '/api/admin/stats');
  assert.equal(res.status, 200);
  let { stats } = await res.json();
  assert.equal(stats.todayOrders, 1);
  assert.equal(stats.awaitingConfirmation, 1);
  assert.equal(stats.todayRevenue, 0);
  assert.equal(stats.memberOrders, 1);
  assert.equal(stats.members, 1);
  const stock500 = stats.stock.find((x) => x.productId === 'cpm2-500');
  assert.equal(stock500.reserved, 1);
  assert.equal(stock500.available, 1);
  assert.equal(stats.last7Days.length, 7);

  await adminAction(env, data.order, 'confirm');
  res = await adminReq(env, '/api/admin/stats');
  ({ stats } = await res.json());
  assert.equal(stats.todayRevenue, 500);
  assert.equal(stats.monthRevenue, 500);
  assert.equal(stats.totalRevenue, 500);
  assert.equal(stats.delivered, 1);
  assert.equal(stats.byProduct['cpm2-500'].revenue, 500);
  assert.equal(stats.stock.find((x) => x.productId === 'cpm2-500').delivered, 1);

  const noAuth = await handleRequest(req('/api/admin/stats'), env, NOW);
  assert.equal(noAuth.status, 401);
});

test('admin inventory list: pagination, filter, search, password masked', async () => {
  const env = makeEnv();
  for (let i = 0; i < 5; i++) {
    await addInventory(env, 'cpm2-300', { account: `alpha${i}`, password: `pw${i}` });
  }
  await addInventory(env, 'cpm2-500', { account: 'beta1', password: 'pwB' });

  let res = await adminReq(env, '/api/admin/inventory?product=cpm2-300&page=1&pageSize=2');
  let data = await res.json();
  assert.equal(data.total, 5);
  assert.equal(data.totalPages, 3);
  assert.equal(data.items.length, 2);
  assert.equal(data.items[0].password, null, 'list masks password');
  assert.ok(data.items[0].account.startsWith('alpha'));

  res = await adminReq(env, '/api/admin/inventory?q=ALPHA3');
  data = await res.json();
  assert.equal(data.total, 1);
  assert.equal(data.items[0].account, 'alpha3');

  res = await adminReq(env, '/api/admin/inventory?status=available');
  data = await res.json();
  assert.equal(data.total, 6);

  const noAuth = await handleRequest(req('/api/admin/inventory'), env, NOW);
  assert.equal(noAuth.status, 401);
});

test('admin inventory: reveal, edit account/product, dedupe, disable blocks sale, delete', async () => {
  const env = makeEnv();
  const a = await addInventory(env, 'cpm2-300', { account: 'editme', password: 'oldpw' });
  const b = await addInventory(env, 'cpm2-300', { account: 'other', password: 'pw' });
  const idA = a.ids[0], idB = b.ids[0];

  // single GET reveals full credentials (admin only)
  let res = await adminReq(env, `/api/admin/inventory/${idA}`);
  let data = await res.json();
  assert.equal(data.item.password, 'oldpw');
  const noAuth = await handleRequest(req(`/api/admin/inventory/${idA}`), env, NOW);
  assert.equal(noAuth.status, 401);

  // edit account+password and move 300 -> 500
  res = await adminReq(env, `/api/admin/inventory/${idA}`, {
    method: 'PATCH',
    body: { account: 'edited', password: 'newpw', productId: 'cpm2-500' },
  });
  data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.item.account, 'edited');
  assert.equal(data.item.productId, 'cpm2-500');
  assert.equal(data.item.password, 'newpw');

  // dedupe: renaming B to existing account in same product -> 409
  await addInventory(env, 'cpm2-300', { account: 'taken', password: 'pw' });
  res = await adminReq(env, `/api/admin/inventory/${idB}`, {
    method: 'PATCH', body: { account: 'TAKEN' },
  });
  assert.equal(res.status, 409);

  // disable A: no longer counted/sold as cpm2-500 stock
  res = await adminReq(env, `/api/admin/inventory/${idA}`, {
    method: 'PATCH', body: { disabled: true },
  });
  data = await res.json();
  assert.equal(data.item.status, 'disabled');
  const order = await createOrder(env, { productId: 'cpm2-500' });
  assert.equal(order.res.status, 409, 'disabled item must not be reserved');
  res = await adminReq(env, '/api/admin/inventory?status=disabled');
  data = await res.json();
  assert.equal(data.total, 1);

  // enable again, then delete
  res = await adminReq(env, `/api/admin/inventory/${idA}`, {
    method: 'PATCH', body: { disabled: false },
  });
  assert.equal((await res.json()).item.status, 'available');
  res = await adminReq(env, `/api/admin/inventory/${idA}`, { method: 'DELETE' });
  assert.equal(res.status, 200);
  res = await adminReq(env, `/api/admin/inventory/${idA}`);
  assert.equal(res.status, 404);
});

test('admin inventory: delivered/reserved cannot delete; batch ops + skip reasons', async () => {
  const env = makeEnv();
  const a = await addInventory(env, 'cpm2-500', { account: 'sold1', password: 'pw' });
  const { data } = await createOrder(env);
  // reserved now
  let res = await adminReq(env, `/api/admin/inventory/${a.ids[0]}`, { method: 'DELETE' });
  assert.equal(res.status, 409);
  await submitProof(env, data.order, {
    payerName: '王小明', lastFive: '12345', amount: 500, paidAtText: '今天',
  }, 'buyer@example.test', NOW, data.order._token);
  await adminAction(env, data.order, 'confirm');
  res = await adminReq(env, `/api/admin/inventory/${a.ids[0]}`, {
    method: 'PATCH', body: { account: 'nope' },
  });
  assert.equal(res.status, 409, 'delivered cannot edit');

  const x = await addInventory(env, 'cpm2-300', { account: 'batch1', password: 'pw' });
  const y = await addInventory(env, 'cpm2-300', { account: 'batch2', password: 'pw' });
  res = await adminReq(env, '/api/admin/inventory/batch', {
    method: 'POST', body: { action: 'disable', ids: [x.ids[0], y.ids[0], a.ids[0]] },
  });
  const batch = await res.json();
  assert.equal(batch.done, 2);
  assert.equal(batch.skipped.length, 1);
  // batch delete: available succeed; delivered + reserved skipped w/ reasons
  const r2 = await addInventory(env, 'cpm2-500', { account: 'held1', password: 'pw' });
  const held = await createOrder(env); // reserves one cpm2-500 (held1)
  assert.ok(held.data.order);
  const reservedId = env.DB.inventory.find((i) => i.status === 'reserved').id;
  res = await adminReq(env, '/api/admin/inventory/batch', {
    method: 'POST',
    body: { action: 'delete', ids: [x.ids[0], y.ids[0], a.ids[0], reservedId] },
  });
  const del = await res.json();
  assert.equal(del.done, 2, 'available x2 deleted');
  assert.equal(del.skipped.length, 2);
  assert.ok(del.skipped.some((x) => /已售出/.test(x.message)), 'delivered skip reason');
  assert.ok(del.skipped.some((x) => /保留中/.test(x.message)), 'reserved skip reason');
  assert.ok(env.DB.inventory.some((i) => i.id === a.ids[0]), 'delivered row kept');
  // batch disable/enable on available items really works
  const z = await addInventory(env, 'cpm2-300', { account: 'batch3', password: 'pw' });
  res = await adminReq(env, '/api/admin/inventory/batch', {
    method: 'POST', body: { action: 'disable', ids: [z.ids[0]] },
  });
  assert.equal((await res.json()).done, 1);
  assert.equal(env.DB.inventory.find((i) => i.id === z.ids[0]).disabled, 1);
  res = await adminReq(env, '/api/admin/inventory/batch', {
    method: 'POST', body: { action: 'enable', ids: [z.ids[0]] },
  });
  assert.equal((await res.json()).done, 1);
  assert.equal(env.DB.inventory.find((i) => i.id === z.ids[0]).disabled, 0);
});

test('admin inventory disable before migration returns 503, list still works', async () => {
  const env = makeEnv();
  env.DB.noDisabledColumn = true;
  const a = await addInventory(env, 'cpm2-300', { account: 'legacy1', password: 'pw' });
  let res = await adminReq(env, '/api/admin/inventory');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).total, 1);
  res = await adminReq(env, `/api/admin/inventory/${a.ids[0]}`, {
    method: 'PATCH', body: { disabled: true },
  });
  assert.equal(res.status, 503);
  // editing still works pre-migration
  res = await adminReq(env, `/api/admin/inventory/${a.ids[0]}`, {
    method: 'PATCH', body: { password: 'pw2' },
  });
  assert.equal(res.status, 200);
});

// --- v9: buyer info on sold/reserved items + problem flag/note ---
test('admin inventory: delivered/reserved items carry buyer + order info', async () => {
  const env = makeEnv();
  const a = await addInventory(env, 'cpm2-500', { account: 'sold-buyer', password: 'pw' });
  const spare = await addInventory(env, 'cpm2-500', { account: 'spare1', password: 'pw' });
  const { data } = await createOrder(env, { contact: 'FB: 小明' });

  // reserved: buyer attached, not yet delivered
  let res = await adminReq(env, '/api/admin/inventory?status=reserved');
  let list = await res.json();
  assert.equal(list.total, 1);
  assert.equal(list.items[0].account, 'sold-buyer');
  assert.equal(list.items[0].buyer.email, 'buyer@example.test');
  assert.equal(list.items[0].buyer.contact, 'FB: 小明');
  assert.equal(list.items[0].buyer.orderNo, data.order.merchantOrderNo);
  assert.equal(list.items[0].buyer.orderId, data.order.id);
  assert.equal(list.items[0].buyer.amountTwd, 500);
  assert.equal(list.items[0].buyer.deliveredAt, null);
  assert.equal(list.items[0].problem, false);
  assert.equal(list.items[0].note, '');

  // available spare has no buyer
  res = await adminReq(env, `/api/admin/inventory/${spare.ids[0]}`);
  assert.equal((await res.json()).item.buyer, null);

  await submitProof(env, data.order, {
    payerName: '王小明', lastFive: '12345', amount: 500, paidAtText: '今天',
  }, 'buyer@example.test', NOW, data.order._token);
  await adminAction(env, data.order, 'confirm');

  // delivered: list + single both show who bought it, order no, sold time
  res = await adminReq(env, '/api/admin/inventory?status=delivered');
  list = await res.json();
  assert.equal(list.total, 1);
  assert.equal(list.items[0].buyer.email, 'buyer@example.test');
  assert.equal(list.items[0].buyer.orderNo, data.order.merchantOrderNo);
  assert.equal(list.items[0].buyer.orderStatus, 'delivered');
  assert.equal(list.items[0].buyer.deliveredAt, NOW);
  assert.equal(list.items[0].buyer.paidAt, NOW);
  res = await adminReq(env, `/api/admin/inventory/${a.ids[0]}`);
  const item = (await res.json()).item;
  assert.equal(item.buyer.email, 'buyer@example.test');
  assert.equal(item.buyer.orderNo, data.order.merchantOrderNo);

  // search matches buyer email / order number too
  res = await adminReq(env, '/api/admin/inventory?q=buyer@example');
  assert.equal((await res.json()).total, 1);
  res = await adminReq(env, `/api/admin/inventory?q=${data.order.merchantOrderNo.toLowerCase()}`);
  assert.equal((await res.json()).total, 1);
});

test('admin inventory: problem flag + note on delivered item, filter, stats', async () => {
  const env = makeEnv();
  const a = await addInventory(env, 'cpm2-500', { account: 'prob1', password: 'pw' });
  const b = await addInventory(env, 'cpm2-300', { account: 'prob2', password: 'pw' });
  const { data } = await createOrder(env);
  await submitProof(env, data.order, {
    payerName: '王小明', lastFive: '12345', amount: 500, paidAtText: '今天',
  }, 'buyer@example.test', NOW, data.order._token);
  await adminAction(env, data.order, 'confirm');

  // delivered items can be flagged (account edit lock does not apply)
  let res = await adminReq(env, `/api/admin/inventory/${a.ids[0]}`, {
    method: 'PATCH', body: { problem: true, note: '客人回報登不進去' },
  });
  assert.equal(res.status, 200);
  let item = (await res.json()).item;
  assert.equal(item.problem, true);
  assert.equal(item.note, '客人回報登不進去');
  assert.equal(item.status, 'delivered');
  assert.equal(item.buyer.email, 'buyer@example.test');

  // combined payload edit + problem on delivered still 409, flag unchanged
  res = await adminReq(env, `/api/admin/inventory/${a.ids[0]}`, {
    method: 'PATCH', body: { account: 'nope', problem: false },
  });
  assert.equal(res.status, 409);
  res = await adminReq(env, `/api/admin/inventory/${a.ids[0]}`);
  assert.equal((await res.json()).item.problem, true);

  // note-only edit keeps the flag; flag-only keeps the note
  res = await adminReq(env, `/api/admin/inventory/${a.ids[0]}`, {
    method: 'PATCH', body: { note: '已補號給客人' },
  });
  item = (await res.json()).item;
  assert.equal(item.problem, true);
  assert.equal(item.note, '已補號給客人');

  // available item can be flagged too; filter + stats count both
  res = await adminReq(env, `/api/admin/inventory/${b.ids[0]}`, {
    method: 'PATCH', body: { problem: true, note: '疑似被封' },
  });
  assert.equal(res.status, 200);
  res = await adminReq(env, '/api/admin/inventory?status=problem');
  const list = await res.json();
  assert.equal(list.total, 2);
  assert.ok(list.items.every((i) => i.problem && i.note));
  res = await adminReq(env, '/api/admin/stats');
  const { stats } = await res.json();
  assert.equal(stats.problemItems, 2);
  assert.equal(stats.stock.find((x) => x.productId === 'cpm2-500').problem, 1);
  assert.equal(stats.stock.find((x) => x.productId === 'cpm2-300').problem, 1);

  // unflag removes it from the problem filter
  res = await adminReq(env, `/api/admin/inventory/${a.ids[0]}`, {
    method: 'PATCH', body: { problem: false },
  });
  item = (await res.json()).item;
  assert.equal(item.problem, false);
  assert.equal(item.note, '已補號給客人', 'note kept as history');
  res = await adminReq(env, '/api/admin/inventory?status=problem');
  assert.equal((await res.json()).total, 1);

  // invalid problem value rejected
  res = await adminReq(env, `/api/admin/inventory/${b.ids[0]}`, {
    method: 'PATCH', body: { problem: 'yes' },
  });
  assert.equal(res.status, 400);
});

test('admin inventory problem flag before migration returns 503, list/stats work', async () => {
  const env = makeEnv();
  env.DB.noProblemColumns = true;
  const a = await addInventory(env, 'cpm2-300', { account: 'legacy2', password: 'pw' });
  let res = await adminReq(env, '/api/admin/inventory');
  assert.equal(res.status, 200);
  const list = await res.json();
  assert.equal(list.total, 1);
  assert.equal(list.items[0].problem, false);
  assert.equal(list.items[0].note, '');
  res = await adminReq(env, '/api/admin/inventory?status=problem');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).total, 0);
  res = await adminReq(env, '/api/admin/stats');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).stats.problemItems, 0);
  res = await adminReq(env, `/api/admin/inventory/${a.ids[0]}`, {
    method: 'PATCH', body: { problem: true, note: 'x' },
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'migration_required');
  // normal editing still works pre-migration
  res = await adminReq(env, `/api/admin/inventory/${a.ids[0]}`, {
    method: 'PATCH', body: { password: 'pw2' },
  });
  assert.equal(res.status, 200);
});

// ---------------------------------------------------------- v11 features
async function adminReq11(env, path, { method = 'GET', body } = {}, now = NOW) {
  const res = await handleRequest(req(path, {
    method, headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` }, body,
  }), env, now);
  return { res, data: await res.json().catch(() => ({})) };
}
async function userReq(env, path, { method = 'POST', body, uid = 'uid-buyer-1', email = 'buyer@example.test' } = {}, now = NOW) {
  const token = await mintToken({ sub: uid, email,
    iat: Math.floor(now / 1000) - 60, exp: Math.floor(now / 1000) + 3600 });
  const res = await handleRequest(req(path, {
    method, headers: { authorization: `Bearer ${token}` }, body,
  }), env, now);
  return { res, data: await res.json().catch(() => ({})) };
}

test('v11 cart: multi-item order reserves units, confirm delivers stock, Disney fulfilled per unit', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  await addInventory(env, 'cpm2-500', { account: 'a2', password: 'p2' });
  const { res, data } = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cpm2-500', qty: 2 }, { productId: 'disney-30', qty: 2 }],
    contact: 'FB', paymentMethod: 'bank',
  } });
  assert.equal(res.status, 201, JSON.stringify(data));
  assert.equal(data.order.subtotalTwd, 1198);
  assert.equal(data.order.totalTwd, 1198);
  assert.equal(env.DB.orderItems.length, 4);
  assert.equal(env.DB.inventory.filter((i) => i.status === 'reserved').length, 2);

  data.order._token = data.payment.orderToken;
  await submitProof(env, data.order,
    { lastFive: '12345', amount: 1198, paidAtText: '12/13 08:00', payerName: '王小明' });
  const confirm = await adminAction(env, data.order, 'confirm');
  assert.equal(confirm.data.deliveredCount, 2);
  assert.equal(confirm.data.procuring, true);
  assert.equal(env.DB.orders[0].status, 'procuring');
  assert.equal(env.DB.deliveries.length, 2);
  const dup = await adminAction(env, data.order, 'confirm');
  assert.equal(dup.data.duplicate, true);
  assert.equal(env.DB.deliveries.length, 2, 're-confirm must not deliver twice');

  const status1 = await (await handleRequest(
    req(`/api/orders/${data.order.id}/status?email=buyer@example.test&orderToken=${data.payment.orderToken}`), env, NOW)).json();
  assert.equal(status1.order.items.length, 4);
  const tokens = status1.order.items.filter((i) => i.deliveryToken).map((i) => i.deliveryToken);
  assert.equal(tokens.length, 2);
  assert.notEqual(tokens[0], tokens[1]);

  const disneyItems = env.DB.orderItems.filter((i) => i.product_id === 'disney-30');
  for (const item of disneyItems) {
    const f = await adminReq11(env, `/api/admin/orders/${data.order.id}/fulfill`, {
      method: 'POST', body: { payload: `Disney 交付 ${item.id}`, orderItemId: item.id },
    });
    assert.equal(f.res.status, 200, JSON.stringify(f.data));
  }
  assert.equal(env.DB.orders[0].status, 'delivered');
  assert.equal(env.DB.deliveries.length, 4);
  const mine = await userReq(env, '/api/my/orders', { method: 'GET' });
  assert.equal(mine.data.orders[0].items.length, 4);
  assert.ok(mine.data.member);
});

test('v11 cart: insufficient stock rolls back all reservations', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  const { res, data } = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cpm2-500', qty: 2 }], paymentMethod: 'bank',
  } });
  assert.equal(res.status, 409);
  assert.equal(data.error, 'out_of_stock');
  assert.equal(env.DB.orders.length, 0);
  assert.equal(env.DB.inventory[0].status, 'available');
});

test('v11 coupon + member discount stacking, limits, return on reject', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  await addInventory(env, 'cpm2-500', { account: 'a2', password: 'p2' });
  // Seed delivered spend NT$1000 for uid-buyer-1 -> 銀卡 95折.
  env.DB.orders.push({ id: 'seed-1', product_id: 'cpm2-500', email: 'buyer@example.test',
    contact: '', payment_method: 'bank', amount_twd: 1000, fee_twd: 0, total_twd: 1000,
    status: 'delivered', merchant_order_no: 'RMSEED1', created_at: NOW - 1000,
    paid_at: NOW - 1000, expires_at: NOW, user_uid: 'uid-buyer-1' });
  const created = await adminReq11(env, '/api/admin/coupons', { method: 'POST', body: {
    code: 'open50', type: 'fixed', value: 50, minSpendTwd: 300,
    maxUses: 1, perUserLimit: 1,
  } });
  assert.equal(created.res.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.coupon.code, 'OPEN50');

  const quote = await userReq(env, '/api/quote', { body: {
    items: [{ productId: 'cpm2-500', qty: 1 }], couponCode: 'OPEN50',
  } });
  assert.equal(quote.res.status, 200, JSON.stringify(quote.data));
  assert.equal(quote.data.subtotalTwd, 500);
  assert.equal(quote.data.memberDiscountTwd, 25);
  assert.equal(quote.data.couponDiscountTwd, 50);
  assert.equal(quote.data.totalTwd, 425);
  assert.equal(quote.data.member.tierName, '銀卡會員');

  const order = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cpm2-500', qty: 1 }], paymentMethod: 'bank', couponCode: 'OPEN50',
  } });
  assert.equal(order.res.status, 201);
  assert.equal(order.data.order.totalTwd, 425);
  assert.equal(env.DB.coupons[0].used_count, 1);

  // Max uses reached for the next buyer.
  const blocked = await userReq(env, '/api/quote', {
    uid: 'uid-other', email: 'other@example.test',
    body: { items: [{ productId: 'cpm2-500', qty: 1 }], couponCode: 'OPEN50' },
  });
  assert.equal(blocked.res.status, 400);

  // Reject returns the coupon use.
  const reject = await adminAction(env, order.data.order, 'reject');
  assert.equal(reject.res.status, 200);
  assert.equal(env.DB.coupons[0].used_count, 0);
  assert.equal(env.DB.couponRedemptions[0].returned, 1);

  // Percent coupon + min spend + product restriction.
  await adminReq11(env, '/api/admin/coupons', { method: 'POST', body: {
    code: 'D10', type: 'percent', value: 10, minSpendTwd: 1000,
    productIds: ['disney-365'],
  } });
  const wrong = await userReq(env, '/api/quote', { body: {
    items: [{ productId: 'cpm2-500', qty: 1 }], couponCode: 'D10',
  } });
  assert.equal(wrong.res.status, 400);
});

test('v11 admin products CRUD, delete guard, settings announcement + tiers', async () => {
  const env = makeEnv();
  const created = await adminReq11(env, '/api/admin/products', { method: 'POST', body: {
    id: 'test-game', name: 'Test Game', variantLabel: '標準', priceTwd: 199,
    description: '測試說明', fulfillment: 'made_to_order', active: true, sort: 40,
  } });
  assert.equal(created.res.status, 201, JSON.stringify(created.data));
  const patched = await adminReq11(env, '/api/admin/products/test-game', {
    method: 'PATCH', body: { priceTwd: 249, active: false },
  });
  assert.equal(patched.data.product.priceTwd, 249);
  const list = await adminReq11(env, '/api/admin/products');
  assert.equal(list.data.products.find((p) => p.id === 'test-game').active, 0);
  const pub = await (await handleRequest(req('/api/products'), env, NOW)).json();
  assert.ok(!pub.products.some((p) => p.id === 'test-game'), 'inactive hidden');
  assert.equal(pub.announcement, null);

  const settings = await adminReq11(env, '/api/admin/settings', { method: 'PUT', body: {
    announcement: { enabled: true, text: '開幕優惠中', url: 'https://example.test' },
    lowStockThreshold: 2,
    memberTiers: [
      { thresholdTwd: 0, rate: 1, name: '一般會員' },
      { thresholdTwd: 500, rate: 0.9, name: 'VIP' },
    ],
  } });
  assert.equal(settings.res.status, 200, JSON.stringify(settings.data));
  const pub2 = await (await handleRequest(req('/api/products'), env, NOW)).json();
  assert.equal(pub2.announcement.text, '開幕優惠中');

  // Delete guard: cpm2-500 gets inventory, then cannot delete.
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  const delGuard = await adminReq11(env, '/api/admin/products/cpm2-500', { method: 'DELETE' });
  assert.equal(delGuard.res.status, 409);
  const delOk = await adminReq11(env, '/api/admin/products/test-game', { method: 'DELETE' });
  assert.equal(delOk.res.status, 200);
});

test('v11 notifications: telegram + resend on order/proof, delivery email has link only', async () => {
  const env = makeEnv();
  env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
  env.TELEGRAM_CHAT_ID = '12345';
  env.RESEND_API_KEY = 'test-resend-key';
  env.NOTIFY_EMAIL = 'owner@example.test';
  const calls = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('googleapis.com')) return prevFetch(url, opts);
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    await addInventory(env, 'cpm2-500', { account: 'secret-acct', password: 'secret-pass' });
    const { data } = await createOrder(env);
    const tg = calls.filter((c) => c.url.includes('api.telegram.org'));
    assert.ok(tg.length >= 1); // new order (+ low-stock, stock hit 0)
    assert.ok(tg[0].body.text.includes(data.order.merchantOrderNo));
    assert.ok(calls.some((c) => c.url.includes('api.resend.com')
      && c.body.to.includes('owner@example.test')));

    const tgBefore = calls.filter((c) => c.url.includes('api.telegram.org')).length;
    await submitProof(env, data.order, { lastFive: '12345', amount: 500, paidAtText: '12/13 00:00', payerName: '王小明' });
    assert.ok(calls.filter((c) => c.url.includes('api.telegram.org')).length > tgBefore,
      'proof submission notifies');

    calls.length = 0;
    await adminAction(env, data.order, 'confirm');
    const deliveryMail = calls.find((c) => c.url.includes('api.resend.com')
      && c.body.to.includes('buyer@example.test'));
    assert.ok(deliveryMail, 'delivery email sent');
    assert.ok(deliveryMail.body.text.includes('#/delivery?token='));
    assert.ok(!deliveryMail.body.text.includes('secret-acct'));
    assert.ok(!deliveryMail.body.text.includes('secret-pass'));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('v11 low stock: stats warning + notify once per day', async () => {
  const env = makeEnv();
  env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
  env.TELEGRAM_CHAT_ID = '12345';
  await adminReq11(env, '/api/admin/settings', { method: 'PUT',
    body: { lowStockThreshold: 1 } });
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  await addInventory(env, 'cpm2-500', { account: 'a2', password: 'p2' });
  const calls = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('googleapis.com')) return prevFetch(url, opts);
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    // Reserve one: available drops 2 -> 1 (at threshold) and notifies once.
    const first = await createOrder(env);
    assert.equal(first.res.status, 201);
    const lowCalls = () => calls.filter((c) => c.body.text?.includes('庫存低量'));
    assert.equal(lowCalls().length, 1);
    // Second order same day: no repeat low-stock notification.
    const second = await createOrder(env, { email: 'second@example.test' });
    assert.equal(second.res.status, 201);
    assert.equal(lowCalls().length, 1);
  } finally {
    globalThis.fetch = prevFetch;
  }
  const stats = await adminReq11(env, '/api/admin/stats');
  assert.equal(stats.data.stats.lowStockThreshold, 1);
  assert.ok(stats.data.stats.lowStock.some((x) => x.productId === 'cpm2-500'));
});

test('v11 before migration: single order works, cart/coupons/settings return 503', async () => {
  const env = makeEnv();
  env.DB.noV11 = true;
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  const single = await createOrder(env);
  assert.equal(single.res.status, 201, JSON.stringify(single.data));
  const cart = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cpm2-500', qty: 1 }, { productId: 'disney-30', qty: 1 }],
    paymentMethod: 'bank',
  } });
  assert.equal(cart.res.status, 503);
  assert.equal(cart.data.error, 'migration_required');
  const coupons = await adminReq11(env, '/api/admin/coupons');
  assert.equal(coupons.res.status, 503);
  const settings = await adminReq11(env, '/api/admin/settings', {
    method: 'PUT', body: { lowStockThreshold: 3 },
  });
  assert.equal(settings.res.status, 503);
  const pub = await (await handleRequest(req('/api/products'), env, NOW)).json();
  assert.equal(pub.announcement, null);
  assert.ok(pub.products.length > 0);
});

test('v11 compat: settings {settings} wrapper and coupon ISO expiry', async () => {
  const env = makeEnv();
  const settings = await adminReq11(env, '/api/admin/settings', { method: 'PUT', body: {
    settings: { lowStockThreshold: 7 },
  } });
  assert.equal(settings.res.status, 200);
  assert.equal(settings.data.settings.lowStockThreshold, 7);
  const coupon = await adminReq11(env, '/api/admin/coupons', { method: 'POST', body: {
    code: 'ISO10', type: 'fixed', value: 10,
    expiresAt: new Date(NOW + 86400000).toISOString(),
  } });
  assert.equal(coupon.res.status, 201, JSON.stringify(coupon.data));
  assert.equal(coupon.data.coupon.expiresAt, NOW + 86400000);
});

// ---------------------------------------------------------------- v13 tests
function stubExternalFetch(calls, { resendOk = true } = {}) {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('googleapis.com')) return prevFetch(url, opts);
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    if (String(url).includes('api.resend.com') && !resendOk) {
      return new Response(JSON.stringify({ message: 'domain not verified' }),
        { status: 403 });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };
  return () => { globalThis.fetch = prevFetch; };
}

test('v13 telegram webhook: secret + chat id verified, confirm delivers, idempotent', async () => {
  const env = makeEnv();
  env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
  env.TELEGRAM_CHAT_ID = '12345';
  const calls = [];
  const restore = stubExternalFetch(calls);
  try {
    await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
    const { data } = await createOrder(env);
    await submitProof(env, data.order,
      { lastFive: '12345', amount: 500, paidAtText: '12/13 01:00', payerName: '王小明' });
    // Proof-pending Telegram message carries the inline buttons.
    const proofMsg = calls.filter((c) => c.url.includes('/sendMessage'))
      .find((c) => c.body.reply_markup);
    assert.ok(proofMsg, 'proof notification has inline keyboard');
    const buttons = proofMsg.body.reply_markup.inline_keyboard[0];
    assert.equal(buttons[0].text, '✅ 確認收款發號');
    assert.equal(buttons[0].callback_data, `confirm:${data.order.id}`);
    assert.equal(buttons[1].text, '❌ 拒絕訂單');

    const secret = await telegramWebhookSecret(env);
    const callback = (headers, chatId = 12345, cbData = `confirm:${data.order.id}`) =>
      handleRequest(req('/api/telegram/webhook', { method: 'POST', headers, body: {
        callback_query: { id: 'cb-1', data: cbData,
          message: { message_id: 42, chat: { id: chatId }, text: '付款證明待確認' } },
      } }), env, NOW);

    // Wrong / missing secret -> 401, order untouched.
    assert.equal((await callback({})).status, 401);
    assert.equal((await callback(
      { 'x-telegram-bot-api-secret-token': 'wrong' })).status, 401);
    // Right secret but wrong chat id -> ignored, order untouched.
    const wrongChat = await callback(
      { 'x-telegram-bot-api-secret-token': secret }, 99999);
    assert.equal(wrongChat.status, 200);
    assert.equal((await wrongChat.json()).ignored, true);
    assert.equal(env.DB.orders[0].status, 'awaiting_confirmation');
    assert.equal(env.DB.deliveries.length, 0);

    // Correct secret + chat -> confirm delivers exactly once.
    const ok = await callback({ 'x-telegram-bot-api-secret-token': secret });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).status, 'delivered');
    assert.equal(env.DB.orders[0].status, 'delivered');
    assert.equal(env.DB.deliveries.length, 1);
    assert.ok(calls.some((c) => c.url.includes('/answerCallbackQuery')));
    const edited = calls.find((c) => c.url.includes('/editMessageText'));
    assert.ok(edited && edited.body.text.includes(data.order.merchantOrderNo));
    assert.ok(edited.body.text.includes('delivered'));

    const again = await callback({ 'x-telegram-bot-api-secret-token': secret });
    assert.equal(again.status, 200);
    assert.equal(env.DB.deliveries.length, 1, 're-tap must not deliver twice');

    // Enable-webhook admin API registers secret_token; missing token errors.
    const enable = await adminReq11(env, '/api/admin/telegram/enable-webhook',
      { method: 'POST', body: {} });
    assert.equal(enable.res.status, 200, JSON.stringify(enable.data));
    const setHook = calls.find((c) => c.url.includes('/setWebhook'));
    assert.equal(setHook.body.url, 'https://api.example.test/api/telegram/webhook');
    assert.equal(setHook.body.secret_token, secret);
    const noToken = makeEnv();
    const denied = await adminReq11(noToken, '/api/admin/telegram/enable-webhook',
      { method: 'POST', body: {} });
    assert.equal(denied.res.status, 400);
    assert.match(denied.data.message, /TELEGRAM_BOT_TOKEN/);
  } finally { restore(); }
});

test('v13 telegram webhook: reject releases reservation', async () => {
  const env = makeEnv();
  env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
  env.TELEGRAM_CHAT_ID = '12345';
  const calls = [];
  const restore = stubExternalFetch(calls);
  try {
    await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
    const { data } = await createOrder(env);
    await submitProof(env, data.order,
      { lastFive: '12345', amount: 500, paidAtText: '12/13 01:00', payerName: '王小明' });
    const secret = await telegramWebhookSecret(env);
    const res = await handleRequest(req('/api/telegram/webhook', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': secret },
      body: { callback_query: { id: 'cb-2', data: `reject:${data.order.id}`,
        message: { message_id: 7, chat: { id: 12345 }, text: '付款證明待確認' } } },
    }), env, NOW);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'rejected');
    assert.equal(env.DB.orders[0].status, 'rejected');
    assert.equal(env.DB.inventory[0].status, 'available');
  } finally { restore(); }
});

test('v13 blacklist: admin CRUD blocks ordering by email (any case) and uid', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  const added = await adminReq11(env, '/api/admin/blacklist', { method: 'POST',
    body: { email: 'Buyer@Example.Test', reason: '惡意棄單' } });
  assert.equal(added.res.status, 201, JSON.stringify(added.data));
  assert.equal(added.data.entry.email, 'buyer@example.test');
  const dup = await adminReq11(env, '/api/admin/blacklist', { method: 'POST',
    body: { email: 'buyer@example.test', reason: '更新原因' } });
  assert.equal(dup.data.duplicate, true);
  const list = await adminReq11(env, '/api/admin/blacklist');
  assert.equal(list.data.blacklist.length, 1);

  const blocked = await createOrder(env);
  assert.equal(blocked.res.status, 403);
  assert.equal(blocked.data.message, '此帳號已被限制下單，如有疑問請聯絡客服。');
  assert.equal(env.DB.orders.length, 0);

  // uid-only match also blocks (different email, same uid).
  const removed = await adminReq11(env,
    `/api/admin/blacklist/${added.data.entry.id}`, { method: 'DELETE' });
  assert.equal(removed.res.status, 200);
  await adminReq11(env, '/api/admin/blacklist', { method: 'POST',
    body: { email: 'someone-else@example.test', userUid: 'uid-buyer@example.test' } });
  const blockedByUid = await createOrder(env);
  assert.equal(blockedByUid.res.status, 403);

  const list2 = await adminReq11(env, '/api/admin/blacklist');
  await adminReq11(env, `/api/admin/blacklist/${list2.data.blacklist[0].id}`,
    { method: 'DELETE' });
  const ok = await createOrder(env);
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
});

test('v13 sale price: quote/order/catalog use sale price inside window only', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  await addInventory(env, 'cpm2-500', { account: 'a2', password: 'p2' });
  const patched = await adminReq11(env, '/api/admin/products/cpm2-500', {
    method: 'PATCH',
    body: { salePriceTwd: 399, saleStartAt: NOW - 1000, saleEndAt: NOW + 3600000 },
  });
  assert.equal(patched.res.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.product.salePriceTwd, 399);

  const pub = await (await handleRequest(req('/api/products'), env, NOW)).json();
  const pubProd = pub.products.find((p) => p.id === 'cpm2-500');
  assert.equal(pubProd.price_twd, 500);
  assert.equal(pubProd.effectivePriceTwd, 399);
  assert.equal(pubProd.saleEndAt, NOW + 3600000);

  const quote = await userReq(env, '/api/quote',
    { body: { items: [{ productId: 'cpm2-500', qty: 2 }] } });
  assert.equal(quote.data.subtotalTwd, 798);
  assert.equal(quote.data.items[0].unitPriceTwd, 399);

  const order = await createOrder(env);
  assert.equal(order.res.status, 201, JSON.stringify(order.data));
  assert.equal(order.data.order.totalTwd, 399);
  assert.equal(env.DB.orderItems[0].unit_price_twd, 399);

  // After the window ends the original price applies again.
  const later = NOW + 3600000 + 1000;
  const quoteLater = await userReq(env, '/api/quote',
    { body: { items: [{ productId: 'cpm2-500', qty: 1 }] } }, later);
  assert.equal(quoteLater.data.subtotalTwd, 500);

  // Validation: sale >= original, end <= start.
  const badPrice = await adminReq11(env, '/api/admin/products/cpm2-500', {
    method: 'PATCH', body: { salePriceTwd: 500, saleStartAt: NOW, saleEndAt: NOW + 1000 },
  });
  assert.equal(badPrice.res.status, 400);
  const badWindow = await adminReq11(env, '/api/admin/products/cpm2-500', {
    method: 'PATCH', body: { salePriceTwd: 399, saleStartAt: NOW + 1000, saleEndAt: NOW },
  });
  assert.equal(badWindow.res.status, 400);

  // Clearing the sale restores the original price everywhere.
  const cleared = await adminReq11(env, '/api/admin/products/cpm2-500', {
    method: 'PATCH', body: { salePriceTwd: null, saleStartAt: null, saleEndAt: null },
  });
  assert.equal(cleared.data.product.salePriceTwd, null);
  const quoteCleared = await userReq(env, '/api/quote',
    { body: { items: [{ productId: 'cpm2-500', qty: 1 }] } });
  assert.equal(quoteCleared.data.subtotalTwd, 500);
});

test('v13 stock alerts: dedupe, restock email marks notified, failure retries', async () => {
  const env = makeEnv();
  env.RESEND_API_KEY = 're_test';
  const calls = [];
  let restore = stubExternalFetch(calls);
  try {
    const first = await userReq(env, '/api/stock-alerts',
      { body: { productId: 'cpm2-300' } });
    assert.equal(first.res.status, 201, JSON.stringify(first.data));
    const dup = await userReq(env, '/api/stock-alerts',
      { body: { productId: 'cpm2-300' } });
    assert.equal(dup.data.duplicate, true);
    assert.equal(env.DB.stockAlerts.length, 1);
    // Login required; made-to-order products rejected.
    const anon = await handleRequest(req('/api/stock-alerts',
      { method: 'POST', body: { productId: 'cpm2-300' } }), env, NOW);
    assert.equal(anon.status, 401);
    const mto = await userReq(env, '/api/stock-alerts',
      { body: { productId: 'disney-30' } });
    assert.equal(mto.res.status, 400);

    const stats = await adminReq11(env, '/api/admin/stats');
    assert.equal(stats.data.stats.stockAlerts, 1);
    assert.equal(stats.data.stats.stock
      .find((x) => x.productId === 'cpm2-300').stockAlerts, 1);

    // Restock via inventory add -> email sent + notified_at marked.
    await addInventory(env, 'cpm2-300', { account: 'a1', password: 'p1' });
    const mail = calls.find((c) => c.url.includes('api.resend.com')
      && c.body.to.includes('buyer@example.test'));
    assert.ok(mail, 'restock email sent');
    assert.match(mail.body.subject, /到貨通知/);
    assert.equal(env.DB.stockAlerts[0].notified_at, NOW);

    // Re-register after notification, then a failing send leaves it pending.
    const again = await userReq(env, '/api/stock-alerts',
      { body: { productId: 'cpm2-300' } });
    assert.equal(again.data.duplicate, false);
    assert.equal(env.DB.stockAlerts[0].notified_at, null);
    restore();
    restore = stubExternalFetch(calls, { resendOk: false });
    await addInventory(env, 'cpm2-300', { account: 'a2', password: 'p2' });
    assert.equal(env.DB.stockAlerts[0].notified_at, null,
      'failed email must not mark notified');
  } finally { restore(); }
});

test('v13 before migration: ordering works, new features return 503', async () => {
  const env = makeEnv();
  env.DB.noV13 = true;
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  const order = await createOrder(env);
  assert.equal(order.res.status, 201, JSON.stringify(order.data));
  assert.equal(order.data.order.totalTwd, 500);
  const alert = await userReq(env, '/api/stock-alerts',
    { body: { productId: 'cpm2-300' } });
  assert.equal(alert.res.status, 503);
  assert.equal(alert.data.error, 'migration_required');
  const blacklist = await adminReq11(env, '/api/admin/blacklist');
  assert.equal(blacklist.res.status, 503);
  const sale = await adminReq11(env, '/api/admin/products/cpm2-500', {
    method: 'PATCH',
    body: { salePriceTwd: 399, saleStartAt: NOW, saleEndAt: NOW + 1000 },
  });
  assert.equal(sale.res.status, 503);
  const pub = await (await handleRequest(req('/api/products'), env, NOW)).json();
  assert.equal(pub.products.find((p) => p.id === 'cpm2-500').effectivePriceTwd, 500);
});

// ------------------------------------------------ v14 security fixes
test('v14 order limits: unverified email 403, 3 open orders and 10/hour caps 429', async () => {
  const env = makeEnv();
  const unverified = await createOrder(env,
    { productId: 'disney-30', _emailVerified: false });
  assert.equal(unverified.res.status, 403);
  assert.equal(unverified.data.error, 'email_not_verified');
  assert.match(unverified.data.message, /驗證/);
  assert.equal(env.DB.orders.length, 0);

  for (let i = 0; i < 3; i++) {
    const r = await createOrder(env, { productId: 'disney-30' });
    assert.equal(r.res.status, 201, JSON.stringify(r.data));
  }
  const fourth = await createOrder(env, { productId: 'disney-30' });
  assert.equal(fourth.res.status, 429);
  assert.equal(fourth.data.error, 'too_many_open_orders');

  // Hourly cap: 10 orders in the last hour (closed ones count too).
  const env2 = makeEnv();
  for (let i = 0; i < 10; i++) {
    env2.DB.orders.push({ id: `seed-${i}`, product_id: 'disney-30',
      email: 'buyer@example.test', status: 'rejected', total_twd: 99,
      user_uid: 'uid-buyer@example.test', created_at: NOW - 1000,
      merchant_order_no: `SEED${i}`, expires_at: NOW });
  }
  const limited = await createOrder(env2, { productId: 'disney-30' });
  assert.equal(limited.res.status, 429);
  assert.equal(limited.data.error, 'order_rate_limited');
});

test('v14 proof caps: max 2 submits, resubmit does not extend hold; upload cap 20, 3MB', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  const { data } = await createOrder(env);
  const proof = { lastFive: '12345', amount: 500, paidAtText: '12/13 08:00', payerName: '王小明' };
  const first = await submitProof(env, data.order, proof);
  assert.equal(first.res.status, 200);
  const holdAfterFirst = env.DB.orders[0].expires_at;
  const reservedUntil = env.DB.inventory[0].reserved_until;
  assert.ok(holdAfterFirst > NOW + 23 * 60 * 60 * 1000);

  const later = NOW + 60 * 60 * 1000;
  const second = await submitProof(env, data.order,
    { ...proof, lastFive: '54321' }, 'buyer@example.test', later);
  assert.equal(second.res.status, 200);
  assert.equal(second.data.resubmit, true);
  assert.equal(env.DB.orders[0].expires_at, holdAfterFirst, 'resubmit must not extend hold');
  assert.equal(env.DB.inventory[0].reserved_until, reservedUntil);

  const third = await submitProof(env, data.order, proof,
    'buyer@example.test', later + 1000, undefined, { upload: false });
  assert.equal(third.res.status, 429);
  assert.equal(third.data.error, 'proof_submit_limit');

  // Upload cap + 3MB size limit on a fresh order.
  const env2 = makeEnv();
  const o2 = await createOrder(env2, { productId: 'disney-30' });
  const big = new Uint8Array(3 * 1024 * 1024 + 1);
  big.set(PNG_BYTES);
  const tooBig = await uploadProofImage(env2, o2.data.order, { bytes: big });
  assert.equal(tooBig.res.status, 413);
  env2.DB.orders[0].proof_upload_count = 20;
  const capped = await uploadProofImage(env2, o2.data.order);
  assert.equal(capped.res.status, 429);
  assert.equal(capped.data.error, 'proof_upload_limit');
});

test('v14 order status: delivery token only with orderToken or buyer login; re-view works', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  const { data } = await createOrder(env);
  await submitProof(env, data.order,
    { lastFive: '12345', amount: 500, paidAtText: '12/13 08:00', payerName: '王小明' });
  await adminAction(env, data.order, 'confirm');
  assert.equal(env.DB.orders[0].status, 'delivered');

  const anon = await (await handleRequest(
    req(`/api/orders/${data.order.id}/status?email=buyer@example.test`), env, NOW)).json();
  assert.equal(anon.order.deliveryToken, undefined);
  assert.ok(anon.order.items.every((i) => !i.deliveryToken));
  assert.equal(anon.order.deliveryRequiresLogin, true);

  const wrong = await (await handleRequest(
    req(`/api/orders/${data.order.id}/status?email=buyer@example.test&orderToken=wrong`), env, NOW)).json();
  assert.equal(wrong.order.deliveryToken, undefined);

  // Buyer login (uid-buyer@example.test from createOrder helper) reveals it,
  // and still reveals after the delivery was viewed once.
  const token = await mintToken({ sub: 'uid-buyer@example.test' });
  const mine = await (await handleRequest(req(
    `/api/orders/${data.order.id}/status?email=buyer@example.test`,
    { headers: { authorization: `Bearer ${token}` } }), env, NOW)).json();
  assert.ok(mine.order.deliveryToken);
  const reveal = await handleRequest(req(`/api/delivery/${mine.order.deliveryToken}`), env, NOW);
  assert.equal(reveal.status, 200);
  const mineAgain = await (await handleRequest(req(
    `/api/orders/${data.order.id}/status?email=buyer@example.test`,
    { headers: { authorization: `Bearer ${token}` } }), env, NOW)).json();
  assert.equal(mineAgain.order.deliveryToken, mine.order.deliveryToken);
  const myOrders = await (await handleRequest(req('/api/my/orders',
    { headers: { authorization: `Bearer ${token}` } }), env, NOW)).json();
  assert.ok(myOrders.orders[0].deliveryToken, 'my orders re-view after viewed');
});

test('v14 confirm guard, CORS default deny, internal error does not leak', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  const { data } = await createOrder(env);
  const early = await adminAction(env, data.order, 'confirm');
  assert.equal(early.res.status, 409);
  assert.equal(early.data.error, 'order_not_awaiting_confirmation');
  assert.equal(env.DB.deliveries.length, 0);

  // CORS: evil origin gets no ACAO echo; configured origin does; Vary set.
  const evil = await handleRequest(req('/api/products',
    { headers: { origin: 'https://evil.example' } }), env, NOW);
  assert.notEqual(evil.headers.get('access-control-allow-origin'), 'https://evil.example');
  assert.equal(evil.headers.get('vary'), 'Origin');
  const good = await handleRequest(req('/api/products',
    { headers: { origin: 'https://store.example.test' } }), env, NOW);
  assert.equal(good.headers.get('access-control-allow-origin'), 'https://store.example.test');
  const noOrigins = makeEnv(); delete noOrigins.ALLOWED_ORIGINS;
  const denied = await handleRequest(req('/api/products',
    { headers: { origin: 'https://store.example.test' } }), noOrigins, NOW);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);

  // Internal errors: generic message only.
  const broken = makeEnv();
  broken.DB = { prepare() { throw new Error('secret table detail xyz'); } };
  const origError = console.error; console.error = () => {};
  try {
    const res = await handleRequest(req('/api/products'), broken, NOW);
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error, 'internal_error');
    assert.ok(!JSON.stringify(body).includes('secret table detail'));
  } finally { console.error = origError; }
});

test('v14 before migration: ordering/proof work, resubmit does not extend hold', async () => {
  const env = makeEnv();
  env.DB.noV14 = true;
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  const { res, data } = await createOrder(env);
  assert.equal(res.status, 201, JSON.stringify(data));
  const proof = { lastFive: '12345', amount: 500, paidAtText: '12/13 08:00', payerName: '王小明' };
  assert.equal((await submitProof(env, data.order, proof)).res.status, 200);
  const hold = env.DB.orders[0].expires_at;
  const again = await submitProof(env, data.order, proof,
    'buyer@example.test', NOW + 3600 * 1000);
  assert.equal(again.res.status, 200);
  assert.equal(env.DB.orders[0].expires_at, hold);
});


// ------------------------------------------------- v2026.12.14-1 證書/UDID
test('cert: normalizeUdid formats', () => {
  assert.equal(normalizeUdid('00008110-001a2b3c4d5e6f70'), '00008110-001A2B3C4D5E6F70');
  assert.equal(normalizeUdid(' 00008110-001A2B3C4D5E6F70 '), '00008110-001A2B3C4D5E6F70');
  assert.equal(normalizeUdid('b01ea7bc2237fed21bfe403c6d2b942ddb3c12c3'),
    'B01EA7BC2237FED21BFE403C6D2B942DDB3C12C3');
  assert.equal(normalizeUdid('1234'), null);
  assert.equal(normalizeUdid('00008110-001A2B3C4D5E6F7Z'), null);
  assert.equal(normalizeUdid(''), null);
  assert.equal(normalizeUdid(undefined), null);
  assert.equal(isCertProductId('cert-iphone-35'), true);
  assert.equal(isCertProductId('disney-30'), false);
});

test('cert: order requires valid UDID, stores normalized, admin/my-orders see it, public status hides it', async () => {
  const env = makeEnv();
  const missing = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cert-iphone-180', qty: 1 }], paymentMethod: 'bank',
  } });
  assert.equal(missing.res.status, 400);
  assert.equal(missing.data.error, 'invalid_udid');
  assert.match(missing.data.message, /UDID/);
  const bad = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cert-ipad-20', qty: 1 }], paymentMethod: 'bank', udid: 'hello',
  } });
  assert.equal(bad.res.status, 400);
  assert.equal(env.DB.orders.length, 0);

  const ok = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cert-iphone-180', qty: 1 }], paymentMethod: 'bank',
    udid: '00008110-001a2b3c4d5e6f70', signTool: 'rm-sign',
  } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.order.totalTwd, 299);
  assert.equal(ok.data.order.udid, '00008110-001A2B3C4D5E6F70');
  assert.equal(env.DB.orders[0].udid, '00008110-001A2B3C4D5E6F70');
  assert.equal(env.DB.orderItems[0].fulfillment, 'made_to_order');
  assert.equal(env.DB.orderItems[0].status, 'pending');

  const admin = await adminReq11(env, '/api/admin/orders');
  assert.equal(admin.data.orders[0].udid, '00008110-001A2B3C4D5E6F70');
  const mine = await userReq(env, '/api/my/orders', { method: 'GET' });
  assert.equal(mine.data.orders[0].udid, '00008110-001A2B3C4D5E6F70');

  const pub = await (await handleRequest(
    req(`/api/orders/${ok.data.order.id}/status?email=buyer@example.test`), env, NOW)).json();
  assert.equal(pub.order.udid, undefined, 'id+email must not reveal UDID');
  const priv = await (await handleRequest(
    req(`/api/orders/${ok.data.order.id}/status?email=buyer@example.test&orderToken=${ok.data.payment.orderToken}`), env, NOW)).json();
  assert.equal(priv.order.udid, '00008110-001A2B3C4D5E6F70');
});

test('cert: six products listed with prices; non-cert order ignores UDID', async () => {
  const env = makeEnv();
  const res = await handleRequest(req('/api/products'), env, NOW);
  const data = await res.json();
  const certs = Object.fromEntries(data.products
    .filter((x) => x.id.startsWith('cert-')).map((x) => [x.id, x.price_twd ?? x.priceTwd]));
  assert.deepEqual(certs, {
    'cert-iphone-35': 199, 'cert-iphone-180': 299, 'cert-iphone-330': 499,
    'cert-ipad-20': 149, 'cert-ipad-180': 249, 'cert-ipad-330': 399,
  });
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  const ok = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cpm2-500', qty: 1 }], paymentMethod: 'bank',
    udid: '00008110-001A2B3C4D5E6F70',
  } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
  assert.equal(env.DB.orders[0].udid, null, 'non-cert order must not store UDID');
});


// ------------------------------------------------- v2026.12.14-3 簽名工具/匯款限制/交付檔案
test('cert: sign tool required + valid values; Apple points rejected incl. mixed cart', async () => {
  assert.equal(normalizeSignTool('quanneng'), 'quanneng');
  assert.equal(normalizeSignTool('files-only'), 'files-only');
  assert.equal(normalizeSignTool('esign'), null);
  assert.equal(normalizeSignTool(''), null);
  const env = makeEnv();
  const base = { items: [{ productId: 'cert-iphone-35', qty: 1 }],
    udid: '00008110-001A2B3C4D5E6F70' };
  const missing = await userReq(env, '/api/orders', { body: { ...base, paymentMethod: 'bank' } });
  assert.equal(missing.res.status, 400);
  assert.equal(missing.data.error, 'invalid_sign_tool');
  assert.match(missing.data.message, /簽名工具/);
  const bad = await userReq(env, '/api/orders', { body: { ...base, paymentMethod: 'bank', signTool: 'esign' } });
  assert.equal(bad.res.status, 400);
  assert.equal(bad.data.error, 'invalid_sign_tool');
  const apple = await userReq(env, '/api/orders', { body: { ...base, paymentMethod: 'apple', signTool: 'gbox' } });
  assert.equal(apple.res.status, 400);
  assert.equal(apple.data.error, 'cert_bank_only');
  assert.match(apple.data.message, /僅接受銀行匯款/);
  assert.match(apple.data.message, /Apple 點數/);
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  const mixed = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cert-ipad-20', qty: 1 }, { productId: 'cpm2-500', qty: 1 }],
    paymentMethod: 'apple', udid: '00008110-001A2B3C4D5E6F70', signTool: 'wanneng' } });
  assert.equal(mixed.res.status, 400);
  assert.equal(mixed.data.error, 'cert_bank_only');
  assert.equal(env.DB.orders.length, 0);
  const ok = await userReq(env, '/api/orders', { body: { ...base, paymentMethod: 'bank', signTool: 'quanneng' } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.order.signTool, 'quanneng');
  assert.equal(ok.data.order.signToolLabel, '全能簽');
  assert.equal(env.DB.orders[0].sign_tool, 'quanneng');
  const admin = await adminReq11(env, '/api/admin/orders');
  assert.equal(admin.data.orders[0].signTool, 'quanneng');
  assert.equal(admin.data.orders[0].signToolLabel, '全能簽');
  const mine = await userReq(env, '/api/my/orders', { method: 'GET' });
  assert.equal(mine.data.orders[0].signTool, 'quanneng');
  const pub = await (await handleRequest(
    req(`/api/orders/${ok.data.order.id}/status?email=buyer@example.test`), env, NOW)).json();
  assert.equal(pub.order.signTool, undefined, 'id+email must not reveal sign tool');
});

test('non-cert order still allows Apple points and ignores signTool', async () => {
  const env = makeEnv();
  const ok = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'disney-30', qty: 1 }], paymentMethod: 'apple', signTool: 'gbox' } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
  assert.equal(env.DB.orders[0].sign_tool, null);
});

test('delivery files: sanitize filename whitelist', () => {
  assert.deepEqual(sanitizeDeliveryFilename('../../etc/cert.p12'),
    { filename: 'cert.p12', ext: 'p12', contentType: 'application/x-pkcs12' });
  assert.equal(sanitizeDeliveryFilename('a.mobileprovision').ext, 'mobileprovision');
  assert.equal(sanitizeDeliveryFilename('evil.exe'), null);
  assert.equal(sanitizeDeliveryFilename('noext'), null);
  assert.equal(sanitizeDeliveryFilename('.p12'), null);
});

test('delivery files: admin upload encrypted, buyer downloads with token, auth/ext/size enforced, delete', async () => {
  const env = makeEnv();
  const ok = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cert-iphone-180', qty: 1 }], paymentMethod: 'bank',
    udid: '00008110-001A2B3C4D5E6F70', signTool: 'files-only' } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
  const orderId = ok.data.order.id;
  const upload = async (name, bytes, auth = true) => {
    const form = new FormData();
    form.append('file', new File([bytes], name));
    const res = await handleRequest(new Request(
      `https://api.example.test/api/admin/orders/${orderId}/delivery-files`, {
        method: 'POST', body: form,
        headers: auth ? { authorization: `Bearer ${env.ADMIN_TOKEN}` } : {},
      }), env, NOW);
    return { res, data: await res.json().catch(() => ({})) };
  };
  // not yet procuring -> 409
  const early = await upload('cert.p12', new Uint8Array([1, 2, 3]));
  assert.equal(early.res.status, 409);
  // confirm payment -> procuring
  await submitProof(env, ok.data.order, { method: 'bank', payerName: 'T',
    lastFive: '12345', amount: 299, paidAtText: 'now' }, 'buyer@example.test', NOW, ok.data.payment.orderToken);
  const confirm = await adminReq11(env, `/api/admin/orders/${orderId}/confirm`, { method: 'POST' });
  assert.equal(confirm.res.status, 200, JSON.stringify(confirm.data));
  assert.equal(env.DB.orders[0].status, 'procuring');
  // no admin auth -> 401
  const noAuth = await upload('cert.p12', new Uint8Array([1]), false);
  assert.equal(noAuth.res.status, 401);
  // bad ext -> 400, too large -> 413
  const badExt = await upload('evil.exe', new Uint8Array([1]));
  assert.equal(badExt.res.status, 400);
  assert.equal(badExt.data.error, 'invalid_file_type');
  const big = await upload('big.zip', new Uint8Array(5 * 1024 * 1024 + 1));
  assert.equal(big.res.status, 413);
  // upload p12 + mobileprovision (path traversal name sanitized)
  const secret = new TextEncoder().encode('FAKE-P12-BYTES');
  const up1 = await upload('../cert.p12', secret);
  assert.equal(up1.res.status, 201, JSON.stringify(up1.data));
  assert.equal(up1.data.file.filename, 'cert.p12');
  const up2 = await upload('profile.mobileprovision', new TextEncoder().encode('FAKE-PROFILE'));
  assert.equal(up2.res.status, 201);
  // stored encrypted: KV bytes must not contain plaintext
  const stored = [...env.PROOFS.objects.values()]
    .map((o) => new TextDecoder().decode(o.bytes)).join('');
  assert.ok(!stored.includes('FAKE-P12-BYTES'), 'delivery file must be encrypted at rest');
  // fulfill with files only (text = password note)
  const fulfill = await adminReq11(env, `/api/admin/orders/${orderId}/fulfill`, {
    method: 'POST', body: { payload: '證書密碼：test-pw' } });
  assert.equal(fulfill.res.status, 200, JSON.stringify(fulfill.data));
  const mine = await userReq(env, '/api/my/orders', { method: 'GET' });
  const item = mine.data.orders[0].items[0];
  assert.equal(item.deliveryFiles.length, 2);
  const token = item.deliveryToken;
  assert.ok(token);
  const delivery = await (await handleRequest(
    req(`/api/delivery/${encodeURIComponent(token)}`), env, NOW)).json();
  assert.equal(delivery.signTool, 'files-only');
  assert.equal(delivery.files.length, 2);
  // download with token: exact bytes + safe disposition
  const dl = await handleRequest(req(
    `/api/delivery/${encodeURIComponent(token)}/files/${up1.data.file.id}`), env, NOW);
  assert.equal(dl.status, 200);
  assert.deepEqual(new Uint8Array(await dl.arrayBuffer()), secret);
  assert.match(dl.headers.get('content-disposition'), /attachment; filename="cert\.p12"/);
  // wrong token -> 404; repeat download ok
  const wrong = await handleRequest(req(
    `/api/delivery/deadbeef/files/${up1.data.file.id}`), env, NOW);
  assert.equal(wrong.status, 404);
  const again = await handleRequest(req(
    `/api/delivery/${encodeURIComponent(token)}/files/${up1.data.file.id}`), env, NOW);
  assert.equal(again.status, 200);
  // admin delete -> download 404
  const del = await adminReq11(env, `/api/admin/delivery-files/${up1.data.file.id}`,
    { method: 'DELETE' });
  assert.equal(del.res.status, 200);
  const gone = await handleRequest(req(
    `/api/delivery/${encodeURIComponent(token)}/files/${up1.data.file.id}`), env, NOW);
  assert.equal(gone.status, 404);
});

test('delivery files: fulfill with files only and empty text delivers', async () => {
  const env = makeEnv();
  const ok = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cert-ipad-20', qty: 1 }], paymentMethod: 'bank',
    udid: '00008110-001A2B3C4D5E6F70', signTool: 'files-only' } });
  const orderId = ok.data.order.id;
  await submitProof(env, ok.data.order, { method: 'bank', payerName: 'T',
    lastFive: '12345', amount: 149, paidAtText: 'now' }, 'buyer@example.test', NOW, ok.data.payment.orderToken);
  await adminReq11(env, `/api/admin/orders/${orderId}/confirm`, { method: 'POST' });
  const empty = await adminReq11(env, `/api/admin/orders/${orderId}/fulfill`, {
    method: 'POST', body: { payload: '' } });
  assert.equal(empty.res.status, 400);
  const form = new FormData();
  form.append('file', new File([new Uint8Array([9, 9])], 'cert.zip'));
  const up = await handleRequest(new Request(
    `https://api.example.test/api/admin/orders/${orderId}/delivery-files`, {
      method: 'POST', body: form,
      headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` } }), env, NOW);
  assert.equal(up.status, 201);
  const fulfill = await adminReq11(env, `/api/admin/orders/${orderId}/fulfill`, {
    method: 'POST', body: { payload: '' } });
  assert.equal(fulfill.res.status, 200, JSON.stringify(fulfill.data));
  assert.equal(env.DB.orders[0].status, 'delivered');
});

// ------------------------------------------------ v2026.12.14-5 proof fix
const ftypBytes = (brand) => new Uint8Array([
  0, 0, 0, 24, ...new TextEncoder().encode('ftyp'),
  ...new TextEncoder().encode(brand), 0, 0, 0, 0,
  ...new TextEncoder().encode('mif1heic'), 1, 2, 3, 4,
]);
test('proof image accepts iPhone HEIC variants and declared-type mismatch (sniff wins)', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', 'demo');
  const { data } = await createOrder(env, { paymentMethod: 'bank' });
  // iPhone HEIC major brands beyond heic/mif1, and WKWebView may declare
  // heif/jpeg/empty for the same HEIC bytes — magic bytes must decide.
  for (const [brand, type] of [
    ['heim', 'image/heic'], ['heis', 'image/heic'], ['hevx', 'image/heic'],
    ['mif1', 'image/heif'], ['heic', 'image/jpeg'], ['heic', ''],
    ['heif', 'image/heic'], ['msf1', 'application/octet-stream'],
  ]) {
    const up = await uploadProofImage(env, data.order,
      { bytes: ftypBytes(brand), type });
    assert.equal(up.res.status, 201, `${brand}/${type}: ${JSON.stringify(up.data)}`);
  }
  // Still rejects non-images even with an image declared type, with message.
  const spoofed = await uploadProofImage(env, data.order, {
    bytes: new TextEncoder().encode('not an image'), type: 'image/heic',
  });
  assert.equal(spoofed.res.status, 400);
  assert.ok(spoofed.data.message && /[\u4e00-\u9fff]/.test(spoofed.data.message));
  const big = new Uint8Array(3 * 1024 * 1024 + 1);
  big.set(ftypBytes('heic'));
  const oversize = await uploadProofImage(env, data.order,
    { bytes: big, type: 'image/heic' });
  assert.equal(oversize.res.status, 413);
  assert.ok(/3MB/.test(oversize.data.message || ''));
});

test('buyer logged in can re-report proof without orderToken; status exposes entry only to owner/token', async () => {
  const env = makeEnv();
  env.BANK_TRANSFER_INFO = 'TEST-BANK-INFO';
  const ok = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cert-iphone-35', qty: 1 }], paymentMethod: 'bank',
    udid: '00008110-001A2B3C4D5E6F70', signTool: 'files-only' } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
  const orderId = ok.data.order.id;
  const buyerTok = await mintToken({ sub: 'uid-buyer-1' });
  // Anonymous id+email: no re-report entry, no bank info.
  const anon = await (await handleRequest(
    req(`/api/orders/${orderId}/status?email=buyer@example.test`), env, NOW)).json();
  assert.equal(anon.order.canReportProof, undefined);
  assert.equal(anon.order.paymentInstructions, undefined);
  // Owner login: entry + instructions.
  const mine = await (await handleRequest(req(
    `/api/orders/${orderId}/status?email=buyer@example.test`,
    { headers: { authorization: `Bearer ${buyerTok}` } }), env, NOW)).json();
  assert.equal(mine.order.canReportProof, true);
  assert.ok(mine.order.paymentInstructions.includes('TEST-BANK-INFO'));
  const myOrders = await userReq(env, '/api/my/orders', { method: 'GET' });
  assert.equal(myOrders.data.orders[0].canReportProof, true);
  assert.ok(myOrders.data.orders[0].paymentInstructions.includes('TEST-BANK-INFO'));
  // Upload + submit with only Firebase auth (no orderToken) -> awaiting.
  const form = new FormData();
  form.set('email', 'buyer@example.test');
  form.set('slotIndex', '0');
  form.set('file', new File([ftypBytes('heim')], 'IMG_1.HEIC', { type: 'image/heic' }));
  const up = await handleRequest(new Request(
    `https://api.example.test/api/orders/${orderId}/proof-image`,
    { method: 'POST', body: form,
      headers: { authorization: `Bearer ${buyerTok}` } }), env, NOW);
  assert.equal(up.status, 201, JSON.stringify(await up.clone().json()));
  const proofRes = await handleRequest(req(`/api/orders/${orderId}/payment-proof`, {
    method: 'POST', headers: { authorization: `Bearer ${buyerTok}` },
    body: { email: 'buyer@example.test', proof: {
      payerName: '測試', lastFive: '12345', amount: 199,
      paidAtText: '2026-12-14 05:34' } },
  }), env, NOW);
  assert.equal(proofRes.status, 200, JSON.stringify(await proofRes.clone().json()));
  assert.equal(env.DB.orders[0].status, 'awaiting_confirmation');
  // Stranger login cannot upload proof to someone else's order.
  const strangerTok = await mintToken(
    { sub: 'uid-stranger', email: 'stranger@example.test' });
  const form2 = new FormData();
  form2.set('email', 'buyer@example.test');
  form2.set('file', new File([PNG_BYTES], 'p.png', { type: 'image/png' }));
  const denied = await handleRequest(new Request(
    `https://api.example.test/api/orders/${orderId}/proof-image`,
    { method: 'POST', body: form2,
      headers: { authorization: `Bearer ${strangerTok}` } }), env, NOW);
  assert.equal(denied.status, 403);
  const deniedData = await denied.json();
  assert.ok(/[\u4e00-\u9fff]/.test(deniedData.message || ''));
});

// ------------------------------------------------- v2026.12.14-7 USDT (TRC20)
test('usdt helpers: rate ceil to 2dp, address/txid formats', () => {
  assert.equal(usdtAmountFor(199, 32), 6.22);
  assert.equal(usdtAmountFor(500, 32), 15.63);
  assert.equal(usdtAmountFor(320, 32), 10);
  assert.equal(usdtAmountFor(99, 31.5), 3.15);
  assert.equal(usdtAmountFor(100, 0), null);
  assert.equal(normalizeTronAddress('TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bksz'),
    'TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bksz');
  assert.equal(normalizeTronAddress('0x1234'), null);
  assert.equal(normalizeTronAddress('TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bks'), null);
  assert.equal(normalizeTxId('A'.repeat(64)), 'a'.repeat(64));
  assert.equal(normalizeTxId('0x' + 'b'.repeat(64)), 'b'.repeat(64));
  assert.equal(normalizeTxId('xyz'), null);
});

test('usdt order: locks rate/amount/address, cert allowed, address only after order', async () => {
  const env = makeEnv();
  // 公開商品 API 不顯示收款地址
  const pub = await (await handleRequest(req('/api/products'), env, NOW)).json();
  assert.ok(!JSON.stringify(pub).includes('TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bksz'));
  const ok = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cert-iphone-35', qty: 1 }], paymentMethod: 'usdt',
    udid: '00008110-001A2B3C4D5E6F70', signTool: 'files-only' } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.order.paymentMethod, 'usdt');
  assert.equal(ok.data.order.usdtRate, 32);
  assert.equal(ok.data.order.usdtAmount, 6.22);
  assert.equal(ok.data.payment.usdt.address, 'TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bksz');
  assert.equal(ok.data.payment.usdt.network, 'TRC20');
  assert.match(ok.data.payment.instructions, /只收 TRC20/);
  assert.equal(env.DB.orders[0].usdt_amount, 6.22);
  assert.equal(env.DB.orders[0].usdt_address, 'TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bksz');
  // id+email 公開查詢不給地址/應付 USDT；本人登入可回報並看得到
  const anon = await (await handleRequest(
    req(`/api/orders/${ok.data.order.id}/status?email=buyer@example.test`), env, NOW)).json();
  assert.equal(anon.order.usdtPayment, undefined);
  assert.ok(!JSON.stringify(anon).includes('TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bksz'));
  const mine = await userReq(env, '/api/my/orders', { method: 'GET' });
  assert.equal(mine.data.orders[0].canReportProof, true);
  assert.equal(mine.data.orders[0].usdtPayment.amount, 6.22);
  assert.equal(mine.data.orders[0].usdtPayment.address,
    'TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bksz');
});

test('usdt proof: txid validated, awaiting, admin sees tx/amount, mismatch flagged', async () => {
  const env = makeEnv();
  const ok = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'disney-30', qty: 1 }], paymentMethod: 'usdt' } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
  const order = { ...ok.data.order, _token: ok.data.payment.orderToken };
  const bad = await submitProof(env, order, {
    txId: 'not-a-hash', amount: 3.1, paidAtText: '12/14 08:00' });
  assert.equal(bad.res.status, 400);
  assert.equal(bad.data.error, 'invalid_tx_id');
  const txId = 'c'.repeat(64);
  const good = await submitProof(env, order, {
    txId, fromAddress: 'TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bksz',
    amount: 3.09, paidAtText: '12/14 08:00' }, 'buyer@example.test', NOW,
    order._token, { upload: false });
  assert.equal(good.res.status, 200, JSON.stringify(good.data));
  assert.equal(env.DB.orders[0].status, 'awaiting_confirmation');
  assert.equal(env.DB.orders[0].tx_id, txId);
  const admin = await adminReq11(env, '/api/admin/orders');
  assert.equal(admin.data.orders[0].payment_method, 'usdt');
  assert.equal(admin.data.orders[0].usdt_amount, 3.1);
  assert.equal(admin.data.orders[0].tx_id, txId);
  assert.equal(admin.data.orders[0].proof.txId, txId);
  assert.equal(admin.data.orders[0].amountMismatch, true, '少付應警告');
});

test('usdt settings: rate/address editable + validated, new orders use new rate', async () => {
  const env = makeEnv();
  const badRate = await adminReq11(env, '/api/admin/settings', { method: 'PUT',
    body: { settings: { usdtRate: 0 } } });
  assert.equal(badRate.res.status, 400);
  assert.equal(badRate.data.error, 'invalid_usdt_rate');
  const badAddr = await adminReq11(env, '/api/admin/settings', { method: 'PUT',
    body: { settings: { usdtAddress: 'hello' } } });
  assert.equal(badAddr.res.status, 400);
  assert.equal(badAddr.data.error, 'invalid_usdt_address');
  const set = await adminReq11(env, '/api/admin/settings', { method: 'PUT',
    body: { settings: { usdtRate: 30,
      usdtAddress: 'TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bksz' } } });
  assert.equal(set.res.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.settings.usdtRate, 30);
  const ok = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'disney-30', qty: 1 }], paymentMethod: 'usdt' } });
  assert.equal(ok.data.order.usdtRate, 30);
  assert.equal(ok.data.order.usdtAmount, 3.3);
});

test('delivery files: uploaded AFTER text delivery visible on delivery page + my orders', async () => {
  const env = makeEnv();
  const ok = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'cert-iphone-35', qty: 1 }], paymentMethod: 'bank',
    udid: '00008110-001A2B3C4D5E6F70', signTool: 'files-only' } });
  const orderId = ok.data.order.id;
  await submitProof(env, ok.data.order, { payerName: 'T', lastFive: '12345',
    amount: 199, paidAtText: 'now' }, 'buyer@example.test', NOW,
    ok.data.payment.orderToken);
  await adminReq11(env, `/api/admin/orders/${orderId}/confirm`, { method: 'POST' });
  // 先只交付文字（Chang 實測情境），此時交付頁無檔案
  const fulfill = await adminReq11(env, `/api/admin/orders/${orderId}/fulfill`, {
    method: 'POST', body: { payload: 'RMSTUDIO' } });
  assert.equal(fulfill.res.status, 200, JSON.stringify(fulfill.data));
  let mine = await userReq(env, '/api/my/orders', { method: 'GET' });
  const token = mine.data.orders[0].items[0].deliveryToken;
  let delivery = await (await handleRequest(
    req(`/api/delivery/${encodeURIComponent(token)}`), env, NOW)).json();
  assert.equal(delivery.files.length, 0);
  // 交付後補上傳 p12（後台已交付檔案管理，orderItemId 留空）
  const form = new FormData();
  form.append('file', new File([new Uint8Array([1, 2, 3])], 'cert.p12'));
  const up = await handleRequest(new Request(
    `https://api.example.test/api/admin/orders/${orderId}/delivery-files`, {
      method: 'POST', body: form,
      headers: { authorization: `Bearer ${env.ADMIN_TOKEN}` } }), env, NOW);
  assert.equal(up.status, 201, JSON.stringify(await up.clone().json()));
  delivery = await (await handleRequest(
    req(`/api/delivery/${encodeURIComponent(token)}`), env, NOW)).json();
  assert.equal(delivery.files.length, 1, 'delivery page must list late-uploaded file');
  assert.equal(delivery.files[0].filename, 'cert.p12');
  mine = await userReq(env, '/api/my/orders', { method: 'GET' });
  assert.equal(mine.data.orders[0].items[0].deliveryFiles.length, 1,
    'my orders must list late-uploaded file');
});

// ------------------------------------------------- v2026.12.14-9 TxID 查重+查鏈
const USDT_ADDR = 'TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bksz';
function mockTronGrid({ to = USDT_ADDR, from = USDT_ADDR, value = '3100000',
  receipt = 'SUCCESS', blockTimestamp = NOW + 60_000 } = {}) {
  trongridMock = (url) => {
    if (url.includes('/events')) return new Response(JSON.stringify({ data: [{
      event_name: 'Transfer', block_timestamp: blockTimestamp,
      contract_address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
      result: { from, to, value },
    }] }), { headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ receipt: { result: receipt },
      blockTimeStamp: blockTimestamp }),
      { headers: { 'content-type': 'application/json' } });
  };
}
async function usdtOrderWithProof(env, txId, amount = 3.1) {
  const ok = await userReq(env, '/api/orders', { body: {
    items: [{ productId: 'disney-30', qty: 1 }], paymentMethod: 'usdt' } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
  const order = { ...ok.data.order, _token: ok.data.payment.orderToken };
  const proof = await submitProof(env, order,
    { txId, fromAddress: USDT_ADDR, amount, paidAtText: '12/14 09:00' }, 'buyer@example.test', NOW, order._token);
  return { order, proof };
}
test('usdt verify: on-chain success marks verified + admin sees it', async () => {
  const env = makeEnv(); mockTronGrid({ value: '3100000' });
  try {
    const { proof } = await usdtOrderWithProof(env, 'a'.repeat(64));
    assert.equal(proof.res.status, 200, JSON.stringify(proof.data));
    assert.equal(proof.data.usdtVerified, 'verified');
    assert.equal(env.DB.orders[0].usdt_verified, 'verified');
    assert.equal(env.DB.orders[0].usdt_chain_amount, 3.1);
    const admin = await adminReq11(env, '/api/admin/orders');
    assert.equal(admin.data.orders[0].usdt_verified, 'verified');
    assert.equal(admin.data.orders[0].amountMismatch, false);
  } finally { trongridMock = null; }
});
test('usdt verify: insufficient on-chain amount marks mismatch', async () => {
  const env = makeEnv(); mockTronGrid({ value: '1000000' });
  try {
    const { proof } = await usdtOrderWithProof(env, 'b'.repeat(64));
    assert.equal(proof.res.status, 200, '不符不擋送出');
    assert.equal(proof.data.usdtVerified, 'mismatch');
    const admin = await adminReq11(env, '/api/admin/orders');
    assert.equal(admin.data.orders[0].amountMismatch, true);
    assert.match(admin.data.orders[0].usdt_verify_note, /不足/);
  } finally { trongridMock = null; }
});
test('usdt verify: TronGrid failure degrades to unverified, proof still accepted', async () => {
  const env = makeEnv(); trongridMock = null; // 503
  const { proof } = await usdtOrderWithProof(env, 'd'.repeat(64));
  assert.equal(proof.res.status, 200, JSON.stringify(proof.data));
  assert.equal(proof.data.usdtVerified, 'unverified');
  assert.equal(env.DB.orders[0].status, 'awaiting_confirmation');
});
test('usdt txid reuse: other order blocked (case-insensitive), same order resubmit ok', async () => {
  const env = makeEnv(); mockTronGrid({});
  try {
    const txId = 'e'.repeat(64);
    const first = await usdtOrderWithProof(env, txId);
    assert.equal(first.proof.res.status, 200);
    // 同一訂單重送同 TxID（大寫）允許
    const again = await submitProof(env, first.order,
      { txId: txId.toUpperCase(), amount: 3.1, paidAtText: '12/14 09:05' },
      'buyer@example.test', NOW, first.order._token, { upload: false });
    assert.equal(again.res.status, 200, JSON.stringify(again.data));
    // 另一筆訂單用同 TxID 擋下
    const second = await usdtOrderWithProof(env, txId.toUpperCase());
    assert.equal(second.proof.res.status, 409);
    assert.equal(second.proof.data.error, 'tx_id_reused');
    assert.ok(/[一-鿿]/.test(second.proof.data.message));
  } finally { trongridMock = null; }
});

// ------------------------------------------------- v2026.12.15-1 查鏈時間+轉出地址
test('usdt verify: old transaction (before order) marks mismatch', async () => {
  const env = makeEnv();
  mockTronGrid({ blockTimestamp: NOW - 60 * 60 * 1000 }); // 下單前 1 小時
  try {
    const { proof } = await usdtOrderWithProof(env, 'f'.repeat(64));
    assert.equal(proof.res.status, 200, '不符不擋送出');
    assert.equal(proof.data.usdtVerified, 'mismatch');
    const admin = await adminReq11(env, '/api/admin/orders');
    assert.match(admin.data.orders[0].usdt_verify_note, /早於下單/);
    assert.equal(admin.data.orders[0].amountMismatch, true);
  } finally { trongridMock = null; }
});
test('usdt verify: from address mismatch marks mismatch', async () => {
  const env = makeEnv();
  // 鏈上 from 是別的地址（用合約地址當假 from），客人填 USDT_ADDR
  mockTronGrid({ from: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' });
  try {
    const { proof } = await usdtOrderWithProof(env, '1'.repeat(64));
    assert.equal(proof.res.status, 200);
    assert.equal(proof.data.usdtVerified, 'mismatch');
    const admin = await adminReq11(env, '/api/admin/orders');
    assert.match(admin.data.orders[0].usdt_verify_note, /轉出地址不符/);
  } finally { trongridMock = null; }
});
test('usdt proof: missing from address blocked; invalid format blocked', async () => {
  const env = makeEnv(); mockTronGrid({});
  try {
    const ok = await userReq(env, '/api/orders', { body: {
      items: [{ productId: 'disney-30', qty: 1 }], paymentMethod: 'usdt' } });
    const order = { ...ok.data.order, _token: ok.data.payment.orderToken };
    const missing = await submitProof(env, order,
      { txId: '2'.repeat(64), amount: 3.1, paidAtText: '12/15 08:00' },
      'buyer@example.test', NOW, order._token);
    assert.equal(missing.res.status, 400);
    assert.equal(missing.data.error, 'missing_from_address');
    assert.ok(/[一-鿿]/.test(missing.data.message));
    const invalid = await submitProof(env, order,
      { txId: '2'.repeat(64), fromAddress: 'hello', amount: 3.1,
        paidAtText: '12/15 08:00' },
      'buyer@example.test', NOW, order._token, { upload: false });
    assert.equal(invalid.res.status, 400);
    assert.equal(invalid.data.error, 'invalid_from_address');
    // 補齊轉出地址後正常通過且查鏈 verified（時間在下單後、from 相符）
    const good = await submitProof(env, order,
      { txId: '2'.repeat(64), fromAddress: USDT_ADDR, amount: 3.1,
        paidAtText: '12/15 08:00' },
      'buyer@example.test', NOW, order._token, { upload: false });
    assert.equal(good.res.status, 200, JSON.stringify(good.data));
    assert.equal(good.data.usdtVerified, 'verified');
  } finally { trongridMock = null; }
});


// ------------------------------------------------- v2026.12.16-1 兌換碼
async function genCodes(env, body) {
  const r = await adminReq11(env, '/api/admin/redemption-codes',
    { method: 'POST', body });
  assert.equal(r.res.status, 201, JSON.stringify(r.data));
  return r.data.codes;
}
test('redeem: generate codes (hash only in DB) + preview + stock auto-delivery', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'redeem-acct', password: 'redeem-pass' });
  const codes = await genCodes(env, { productId: 'cpm2-500', qty: 2, note: 'FB 王小明' });
  assert.equal(codes.length, 2);
  for (const c of codes) assert.match(c, /^RM-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(normalizeRedemptionCode(codes[0].toLowerCase().replaceAll('-', ' ')), codes[0]);
  assert.ok(!JSON.stringify(env.DB.redemptionCodes).includes(codes[0].slice(3)),
    'DB 不存明碼');
  const list = await adminReq11(env, '/api/admin/redemption-codes');
  assert.equal(list.data.codes.length, 2);
  assert.equal(list.data.codes[0].status, 'unused');
  assert.equal(list.data.codes[0].note, 'FB 王小明');
  assert.ok(!('code' in list.data.codes[0]) && !('code_hash' in list.data.codes[0]));
  const preview = await userReq(env, '/api/redeem/preview', { body: { code: codes[0] } });
  assert.equal(preview.res.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.productId, 'cpm2-500');
  assert.equal(env.DB.redemptionCodes[0].status, 'unused', '預覽不核銷');
  const r = await userReq(env, '/api/redeem', { body: { code: codes[0] } });
  assert.equal(r.res.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.order.paymentMethod, 'redeem');
  assert.equal(r.data.order.totalTwd, 0);
  assert.equal(r.data.order.status, 'delivered');
  assert.equal(env.DB.orders[0].redeem_code_id, env.DB.redemptionCodes[0].id);
  const mine = await userReq(env, '/api/my/orders', { method: 'GET' });
  assert.equal(mine.data.orders[0].status, 'delivered');
  assert.ok(mine.data.orders[0].items[0].deliveryToken, '我的訂單有交付連結');
  const admin = await adminReq11(env, '/api/admin/orders');
  assert.equal(admin.data.orders[0].redeem_note, 'FB 王小明');
});
test('redeem preview: invalid/not-found return Chinese message, valid returns product', async () => {
  const env = makeEnv();
  const bad = await userReq(env, '/api/redeem/preview', { body: { code: 'hello' } });
  assert.equal(bad.res.status, 400);
  assert.match(bad.data.message, /格式不正確/);
  const missing = await userReq(env, '/api/redeem/preview', { body: { code: 'RM-AAAA-BBBB-CCCC' } });
  assert.equal(missing.res.status, 404);
  assert.match(missing.data.message, /不存在/);
});

test('redeem: duplicate redeem blocked, disabled/expired Chinese errors', async () => {
  const env = makeEnv();
  await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
  await addInventory(env, 'cpm2-500', { account: 'a2', password: 'p2' });
  const [code] = await genCodes(env, { productId: 'cpm2-500', qty: 1 });
  const first = await userReq(env, '/api/redeem', { body: { code } });
  assert.equal(first.res.status, 201);
  const again = await userReq(env, '/api/redeem',
    { body: { code }, uid: 'uid-other', email: 'other@example.test' });
  assert.equal(again.res.status, 409);
  assert.equal(again.data.error, 'redeem_code_used');
  assert.ok(/[一-鿿]/.test(again.data.message));
  assert.equal(env.DB.orders.length, 1, '重複兌換不建單');
  // 停用
  const [code2] = await genCodes(env, { productId: 'cpm2-500', qty: 1 });
  const id2 = env.DB.redemptionCodes[1].id;
  const dis = await adminReq11(env, `/api/admin/redemption-codes/${id2}/disable`,
    { method: 'POST' });
  assert.equal(dis.res.status, 200);
  const r2 = await userReq(env, '/api/redeem', { body: { code: code2 } });
  assert.equal(r2.res.status, 409);
  assert.equal(r2.data.error, 'redeem_code_disabled');
  // 已用碼不可停用
  const disUsed = await adminReq11(env,
    `/api/admin/redemption-codes/${env.DB.redemptionCodes[0].id}/disable`,
    { method: 'POST' });
  assert.equal(disUsed.res.status, 409);
  // 過期
  const [code3] = await genCodes(env,
    { productId: 'cpm2-500', qty: 1, expiresAt: NOW + 1000 });
  const r3 = await userReq(env, '/api/redeem', { body: { code: code3 } }, NOW + 2000);
  assert.equal(r3.res.status, 409);
  assert.equal(r3.data.error, 'redeem_code_expired');
});
test('redeem: guessing rate limit after 10 failures/hour', async () => {
  const env = makeEnv();
  for (let i = 0; i < 10; i++) {
    const r = await userReq(env, '/api/redeem',
      { body: { code: generateRedemptionCode() } });
    assert.equal(r.res.status, 404, JSON.stringify(r.data));
  }
  const blocked = await userReq(env, '/api/redeem',
    { body: { code: generateRedemptionCode() } });
  assert.equal(blocked.res.status, 429);
  assert.equal(blocked.data.error, 'redeem_rate_limited');
  // 別的帳號不受影響
  const other = await userReq(env, '/api/redeem/preview',
    { body: { code: 'bad' }, uid: 'uid-other', email: 'other@example.test' });
  assert.equal(other.res.status, 400);
});
test('redeem: out of stock does not consume code', async () => {
  const env = makeEnv(); // 無庫存
  const [code] = await genCodes(env, { productId: 'cpm2-300', qty: 1 });
  const r = await userReq(env, '/api/redeem', { body: { code } });
  assert.equal(r.res.status, 409);
  assert.equal(r.data.error, 'out_of_stock');
  assert.equal(env.DB.redemptionCodes[0].status, 'unused', '碼保留');
  assert.equal(env.DB.orders.length, 0);
  await addInventory(env, 'cpm2-300', { account: 'late', password: 'p' });
  const ok = await userReq(env, '/api/redeem', { body: { code } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.order.status, 'delivered');
});
test('redeem: cert requires UDID + sign tool, then procuring queue', async () => {
  const env = makeEnv();
  const [code] = await genCodes(env, { productId: 'cert-iphone-35', qty: 1, note: '證書客人' });
  const preview = await userReq(env, '/api/redeem/preview', { body: { code } });
  assert.equal(preview.data.isCert, true);
  const noUdid = await userReq(env, '/api/redeem', { body: { code } });
  assert.equal(noUdid.res.status, 400);
  assert.equal(noUdid.data.error, 'invalid_udid');
  assert.equal(env.DB.redemptionCodes[0].status, 'unused');
  const noTool = await userReq(env, '/api/redeem',
    { body: { code, udid: '00008110-001A2B3C4D5E6F70' } });
  assert.equal(noTool.res.status, 400);
  assert.equal(noTool.data.error, 'invalid_sign_tool');
  const ok = await userReq(env, '/api/redeem', { body: {
    code, udid: '00008110-001a2b3c4d5e6f70', signTool: 'files-only' } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.order.status, 'procuring');
  assert.equal(ok.data.order.udid, '00008110-001A2B3C4D5E6F70');
  assert.equal(env.DB.orderItems[0].status, 'procuring', '進客服處理佇列');
});
test('redeem: disney goes to procuring; unverified email + blacklist blocked', async () => {
  const env = makeEnv();
  const [code] = await genCodes(env, { productId: 'disney-30', qty: 1 });
  const token = await mintToken({ sub: 'uid-unverified',
    email: 'unv@example.test', email_verified: false,
    iat: Math.floor(NOW / 1000) - 60, exp: Math.floor(NOW / 1000) + 3600 });
  const unv = await handleRequest(req('/api/redeem', { method: 'POST',
    headers: { authorization: `Bearer ${token}` }, body: { code } }), env, NOW);
  assert.equal(unv.status, 403);
  assert.equal(env.DB.redemptionCodes[0].status, 'unused');
  env.DB.blacklist.push({ id: 'bl1', email: 'buyer@example.test',
    user_uid: null, reason: 'test', created_at: NOW });
  const blocked = await userReq(env, '/api/redeem', { body: { code } });
  assert.equal(blocked.res.status, 403);
  assert.equal(blocked.data.error, 'blacklisted');
  env.DB.blacklist.length = 0;
  const ok = await userReq(env, '/api/redeem', { body: { code } });
  assert.equal(ok.res.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.order.status, 'procuring');
});

// ------------------------------------------------- v21 Telegram 星星付款
function starsEnv() {
  const env = makeEnv();
  env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
  env.TELEGRAM_CHAT_ID = '12345';
  return env;
}
// Telegram Bot API mock: createInvoiceLink 回付款連結、setWebhook 可控制
// 成功/失敗，其餘方法 ok。calls 記錄 {url, body} 供斷言。
function stubTelegram(calls, { invoiceOk = true, webhookOk = true } = {}) {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('googleapis.com')) return prevFetch(url, opts);
    const body = JSON.parse(opts.body);
    calls.push({ url: String(url), body });
    if (String(url).includes('/createInvoiceLink')) {
      return new Response(JSON.stringify(invoiceOk
        ? { ok: true, result: 'https://t.me/invoice/test-link' }
        : { ok: false, description: 'Bad Request: test failure' }),
        { status: invoiceOk ? 200 : 400 });
    }
    if (String(url).includes('/setWebhook')) {
      return new Response(JSON.stringify(webhookOk
        ? { ok: true, result: true }
        : { ok: false, description: 'Bad Request: webhook test failure' }),
        { status: webhookOk ? 200 : 400 });
    }
    return new Response(JSON.stringify({ ok: true, result: true }),
      { status: 200 });
  };
  return () => { globalThis.fetch = prevFetch; };
}
async function starsWebhook(env, update, now = NOW) {
  const secret = await telegramWebhookSecret(env);
  const res = await handleRequest(req('/api/telegram/webhook', {
    method: 'POST',
    headers: { 'x-telegram-bot-api-secret-token': secret },
    body: update,
  }), env, now);
  return { res, data: await res.json().catch(() => ({})) };
}
const preCheckout = (orderId, amount, currency = 'XTR') => ({
  pre_checkout_query: { id: 'pcq-1', from: { id: 999 }, currency,
    total_amount: amount, invoice_payload: orderId },
});
const starsPaid = (orderId, amount, chargeId = 'charge-1', currency = 'XTR') => ({
  message: { message_id: 1, chat: { id: 999 }, successful_payment: {
    currency, total_amount: amount, invoice_payload: orderId,
    telegram_payment_charge_id: chargeId,
    provider_payment_charge_id: '',
  } },
});

test('stars: starsAmountFor conversion (300->750, 500->1250, ceil)', () => {
  assert.equal(starsAmountFor(300), 750);
  assert.equal(starsAmountFor(500), 1250);
  assert.equal(starsAmountFor(160), 400);
  assert.equal(starsAmountFor(285), 713); // 折扣後總額 285 × 2.5 = 712.5 進位
  assert.equal(starsAmountFor(1), 3);
  assert.equal(starsAmountFor(0), null);
  assert.equal(starsAmountFor(-5), null);
});

test('stars: CPM2 order creates invoice link, locks stars amount, reserves stock', async () => {
  const env = starsEnv();
  const calls = [];
  const restore = stubTelegram(calls);
  try {
    await addInventory(env, 'cpm2-300', { account: 's1', password: 'p1' });
    const pub = await (await handleRequest(req('/api/products'), env, NOW)).json();
    assert.equal(pub.starsEnabled, true);
    const { res, data } = await createOrder(env,
      { productId: 'cpm2-300', paymentMethod: 'stars' });
    assert.equal(res.status, 201, JSON.stringify(data));
    assert.equal(data.payment.mode, 'telegram_stars');
    assert.deepEqual(data.payment.stars,
      { amount: 750, invoiceUrl: 'https://t.me/invoice/test-link' });
    assert.match(data.payment.nextStep, /自動發號/);
    assert.match(data.payment.nextStep, /不用上傳付款證明/);
    assert.equal(data.order.starsAmount, 750);
    const invoiceCall = calls.find((c) => c.url.includes('/createInvoiceLink'));
    assert.ok(invoiceCall, 'createInvoiceLink called');
    assert.equal(invoiceCall.body.currency, 'XTR');
    assert.ok(!('provider_token' in invoiceCall.body), 'no provider_token');
    assert.deepEqual(invoiceCall.body.prices,
      [{ label: 'CPM2 成品號', amount: 750 }]);
    assert.equal(invoiceCall.body.payload, data.order.id);
    assert.ok(invoiceCall.body.title.length <= 32);
    assert.ok(invoiceCall.body.description.length <= 255);
    assert.ok(!invoiceCall.body.description.includes('buyer@example.test'),
      'invoice 不放客人個資');
    const row = env.DB.orders[0];
    assert.equal(row.payment_method, 'stars');
    assert.equal(row.stars_amount, 750);
    assert.equal(row.stars_invoice_url, 'https://t.me/invoice/test-link');
    assert.equal(env.DB.inventory[0].status, 'reserved');
    assert.equal(env.DB.inventory[0].reserved_order_id, data.order.id);
    // webhook 自動註冊一次（allowed_updates 含星星付款事件），第二單不重註冊
    const hooks = () => calls.filter((c) => c.url.includes('/setWebhook'));
    assert.equal(hooks().length, 1);
    assert.deepEqual(hooks()[0].body.allowed_updates,
      ['callback_query', 'pre_checkout_query', 'message']);
    await addInventory(env, 'cpm2-500', { account: 's2', password: 'p2' });
    const second = await createOrder(env,
      { productId: 'cpm2-500', paymentMethod: 'stars',
        email: 'second@example.test' });
    assert.equal(second.res.status, 201, JSON.stringify(second.data));
    assert.equal(second.data.payment.stars.amount, 1250);
    assert.equal(hooks().length, 1, 'settings 旗標避免每單重註冊');
    // 我的訂單：pending 星星訂單有付款連結、不可回報證明
    const mine = await userReq(env, '/api/my/orders',
      { method: 'GET', uid: 'uid-buyer@example.test' });
    const myStars = mine.data.orders.find((o) => o.id === data.order.id);
    assert.equal(myStars.starsAmount, 750);
    assert.deepEqual(myStars.starsPayment,
      { amount: 750, invoiceUrl: 'https://t.me/invoice/test-link' });
    assert.ok(!myStars.canReportProof);
    // 後台訂單列表看得到星星金額與連結
    const admin = await adminReq11(env, '/api/admin/orders');
    const adminStars = admin.data.orders.find((o) => o.id === data.order.id);
    assert.equal(adminStars.starsAmount, 750);
    assert.equal(adminStars.starsPayment.invoiceUrl,
      'https://t.me/invoice/test-link');
  } finally { restore(); }
});

test('stars: non-CPM2 and mixed carts are rejected, no order created', async () => {
  const env = starsEnv();
  const calls = [];
  const restore = stubTelegram(calls);
  try {
    await addInventory(env, 'cpm2-300', { account: 's1', password: 'p1' });
    await addInventory(env, 'cpm2-zl1-gtd', { account: 'z1', password: 'p1' });
    for (const body of [
      { items: [{ productId: 'disney-30', qty: 1 }], paymentMethod: 'stars' },
      { items: [{ productId: 'cpm2-zl1-gtd', qty: 1 }], paymentMethod: 'stars' },
      { items: [{ productId: 'cpm2-300', qty: 1 },
        { productId: 'disney-30', qty: 1 }], paymentMethod: 'stars' },
      { items: [{ productId: 'cert-iphone-35', qty: 1 }], paymentMethod: 'stars',
        udid: '00008110-001A2B3C4D5E6F70', signTool: 'files-only' },
    ]) {
      const r = await userReq(env, '/api/orders', { body });
      assert.equal(r.res.status, 400, JSON.stringify(r.data));
      assert.equal(r.data.error, 'stars_cpm2_only');
      assert.match(r.data.message, /僅開放 CPM2 成品號/);
    }
    assert.equal(env.DB.orders.length, 0, '未建單');
    assert.ok(env.DB.inventory.every((i) => i.status === 'available'),
      '未保留庫存');
    assert.ok(!calls.some((c) => c.url.includes('/createInvoiceLink')),
      '拒絕時不建立 invoice');
  } finally { restore(); }
});

test('stars: before migration or without bot token rejected, other methods fine', async () => {
  const calls = [];
  const restore = stubTelegram(calls);
  try {
    const noMig = starsEnv();
    noMig.DB.noV21 = true;
    await addInventory(noMig, 'cpm2-300', { account: 's1', password: 'p1' });
    const pub = await (await handleRequest(req('/api/products'), noMig, NOW)).json();
    assert.equal(pub.starsEnabled, false);
    const r1 = await createOrder(noMig,
      { productId: 'cpm2-300', paymentMethod: 'stars' });
    assert.equal(r1.res.status, 503, JSON.stringify(r1.data));
    assert.equal(r1.data.error, 'stars_not_available');
    assert.match(r1.data.message, /migration-v21/);
    assert.equal(noMig.DB.orders.length, 0);
    assert.equal(noMig.DB.inventory[0].status, 'available');
    // 其他付款方式不受影響
    const bank = await createOrder(noMig, { productId: 'cpm2-300' });
    assert.equal(bank.res.status, 201, JSON.stringify(bank.data));

    const noToken = makeEnv(); // 無 TELEGRAM_BOT_TOKEN
    await addInventory(noToken, 'cpm2-300', { account: 's1', password: 'p1' });
    const pub2 = await (await handleRequest(req('/api/products'), noToken, NOW)).json();
    assert.equal(pub2.starsEnabled, false);
    const r2 = await createOrder(noToken,
      { productId: 'cpm2-300', paymentMethod: 'stars' });
    assert.equal(r2.res.status, 503, JSON.stringify(r2.data));
    assert.equal(r2.data.error, 'stars_not_available');
    assert.match(r2.data.message, /Telegram bot/);
    assert.equal(noToken.DB.orders.length, 0);
    assert.equal(noToken.DB.inventory[0].status, 'available');
  } finally { restore(); }
});

test('stars: createInvoiceLink failure creates no order and reserves nothing', async () => {
  const env = starsEnv();
  const calls = [];
  const restore = stubTelegram(calls, { invoiceOk: false });
  try {
    await addInventory(env, 'cpm2-300', { account: 's1', password: 'p1' });
    const { res, data } = await createOrder(env,
      { productId: 'cpm2-300', paymentMethod: 'stars' });
    assert.equal(res.status, 502, JSON.stringify(data));
    assert.equal(data.error, 'stars_invoice_failed');
    assert.match(data.message, /尚未建立訂單/);
    assert.equal(env.DB.orders.length, 0);
    assert.equal(env.DB.inventory[0].status, 'available');
  } finally { restore(); }
});

test('stars: webhook registration failure does not block order, admin notified', async () => {
  const env = starsEnv();
  const calls = [];
  const restore = stubTelegram(calls, { webhookOk: false });
  try {
    await addInventory(env, 'cpm2-300', { account: 's1', password: 'p1' });
    const { res, data } = await createOrder(env,
      { productId: 'cpm2-300', paymentMethod: 'stars' });
    assert.equal(res.status, 201, JSON.stringify(data));
    assert.ok(calls.some((c) => c.url.includes('/sendMessage')
      && c.body.text.includes('webhook 註冊失敗')), '失敗有通知管理員、不靜默');
  } finally { restore(); }
});

test('stars: pre_checkout accepts valid, rejects amount mismatch / expired / non-pending', async () => {
  const env = starsEnv();
  const calls = [];
  const restore = stubTelegram(calls);
  try {
    await addInventory(env, 'cpm2-300', { account: 's1', password: 'p1' });
    const { data } = await createOrder(env,
      { productId: 'cpm2-300', paymentMethod: 'stars' });
    const answers = () => calls.filter(
      (c) => c.url.includes('/answerPreCheckoutQuery')).map((c) => c.body);

    const ok = await starsWebhook(env, preCheckout(data.order.id, 750));
    assert.equal(ok.res.status, 200);
    assert.equal(ok.data.accepted, true);
    assert.deepEqual(answers().at(-1),
      { pre_checkout_query_id: 'pcq-1', ok: true });

    const badAmount = await starsWebhook(env, preCheckout(data.order.id, 749));
    assert.equal(badAmount.data.accepted, false);
    assert.equal(answers().at(-1).ok, false);
    assert.match(answers().at(-1).error_message, /金額/);

    const badCurrency = await starsWebhook(
      env, preCheckout(data.order.id, 750, 'USD'));
    assert.equal(badCurrency.data.accepted, false);

    const unknown = await starsWebhook(env, preCheckout('no-such-order', 750));
    assert.equal(unknown.data.accepted, false);
    assert.match(answers().at(-1).error_message, /訂單不存在/);

    // 已逾期（expires_at 已過）拒絕
    const expired = await starsWebhook(env, preCheckout(data.order.id, 750),
      NOW + 31 * 60 * 1000);
    assert.equal(expired.data.accepted, false);
    assert.match(answers().at(-1).error_message, /逾期/);

    // 付款完成後再 pre_checkout（非 pending）拒絕，避免重複付款
    await starsWebhook(env, starsPaid(data.order.id, 750));
    assert.equal(env.DB.orders[0].status, 'delivered');
    const again = await starsWebhook(env, preCheckout(data.order.id, 750));
    assert.equal(again.data.accepted, false);
    assert.match(answers().at(-1).error_message, /不要重複付款/);
  } finally { restore(); }
});

test('stars: successful_payment auto-delivers, duplicate webhook idempotent', async () => {
  const env = starsEnv();
  const calls = [];
  const restore = stubTelegram(calls);
  try {
    await addInventory(env, 'cpm2-500', { account: 's1', password: 'p1' });
    const { data } = await createOrder(env,
      { productId: 'cpm2-500', paymentMethod: 'stars' });
    const paid = await starsWebhook(env, starsPaid(data.order.id, 1250));
    assert.equal(paid.res.status, 200, JSON.stringify(paid.data));
    assert.equal(paid.data.status, 'delivered');
    assert.equal(env.DB.orders[0].status, 'delivered');
    assert.equal(env.DB.orders[0].stars_charge_id, 'charge-1');
    assert.equal(env.DB.deliveries.length, 1);
    assert.equal(env.DB.inventory[0].status, 'delivered');
    assert.ok(calls.some((c) => c.url.includes('/sendMessage')
      && c.body.text.includes('Telegram 星星已收款')
      && c.body.text.includes('已自動發號')), '通知管理員已收款發號');
    // 我的訂單看得到交付連結
    const mine = await userReq(env, '/api/my/orders',
      { method: 'GET', uid: 'uid-buyer@example.test' });
    assert.equal(mine.data.orders[0].status, 'delivered');
    assert.ok(mine.data.orders[0].items[0].deliveryToken);
    assert.ok(!mine.data.orders[0].starsPayment, '已交付不再顯示付款連結');

    // 同 charge_id 重送 webhook：冪等，不重複發號
    const dup = await starsWebhook(env, starsPaid(data.order.id, 1250));
    assert.equal(dup.data.duplicate, true);
    assert.equal(env.DB.deliveries.length, 1);

    // 不同 charge_id 重複付款：不發號、通知人工退款
    const dupPay = await starsWebhook(
      env, starsPaid(data.order.id, 1250, 'charge-2'));
    assert.equal(dupPay.data.duplicatePayment, true);
    assert.equal(env.DB.deliveries.length, 1, '不重複發號');
    assert.equal(env.DB.orders[0].stars_charge_id, 'charge-1',
      '原 charge_id 不被覆寫');
    assert.ok(calls.some((c) => c.url.includes('/sendMessage')
      && c.body.text.includes('重複付款')
      && c.body.text.includes('人工退款')), '通知管理員人工退款');
  } finally { restore(); }
});

test('stars: successful_payment amount mismatch does not deliver, admin notified', async () => {
  const env = starsEnv();
  const calls = [];
  const restore = stubTelegram(calls);
  try {
    await addInventory(env, 'cpm2-300', { account: 's1', password: 'p1' });
    const { data } = await createOrder(env,
      { productId: 'cpm2-300', paymentMethod: 'stars' });
    const bad = await starsWebhook(env, starsPaid(data.order.id, 100));
    assert.equal(bad.data.mismatch, true);
    assert.equal(env.DB.orders[0].status, 'pending');
    assert.equal(env.DB.orders[0].stars_charge_id, null);
    assert.equal(env.DB.deliveries.length, 0);
    assert.ok(calls.some((c) => c.url.includes('/sendMessage')
      && c.body.text.includes('金額不符')), '通知管理員金額不符');
    // 金額正確的付款之後仍可正常發號
    const ok = await starsWebhook(env, starsPaid(data.order.id, 750));
    assert.equal(ok.data.status, 'delivered');
    assert.equal(env.DB.deliveries.length, 1);
  } finally { restore(); }
});

test('stars: callback_query confirm flow still works alongside stars updates', async () => {
  const env = starsEnv();
  const calls = [];
  const restore = stubTelegram(calls);
  try {
    await addInventory(env, 'cpm2-500', { account: 'a1', password: 'p1' });
    const { data } = await createOrder(env); // bank
    await submitProof(env, data.order,
      { lastFive: '12345', amount: 500, paidAtText: '12/20 15:00', payerName: '王小明' });
    const secret = await telegramWebhookSecret(env);
    const res = await handleRequest(req('/api/telegram/webhook', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': secret },
      body: { callback_query: { id: 'cb-stars', data: `confirm:${data.order.id}`,
        message: { message_id: 9, chat: { id: 12345 }, text: '付款證明待確認' } } },
    }), env, NOW);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'delivered');
    assert.equal(env.DB.deliveries.length, 1);
    // enable-webhook 註冊的 allowed_updates 含星星事件
    const enable = await adminReq11(env, '/api/admin/telegram/enable-webhook',
      { method: 'POST', body: {} });
    assert.equal(enable.res.status, 200, JSON.stringify(enable.data));
    const setHook = calls.filter((c) => c.url.includes('/setWebhook')).at(-1);
    assert.deepEqual(setHook.body.allowed_updates,
      ['callback_query', 'pre_checkout_query', 'message']);
  } finally { restore(); }
});
