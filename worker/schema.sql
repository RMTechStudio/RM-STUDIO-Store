-- RM STUDIO store — Cloudflare D1 schema (v2026.12.12-11)
-- Apply with: wrangler d1 execute rm-studio-store --file=./schema.sql
-- Inventory payloads are stored AES-GCM encrypted (see worker/src/index.js).
-- NEVER insert plaintext account credentials into this database by hand;
-- use POST /api/admin/inventory so encryption happens in the Worker.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS products (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  variant_label TEXT NOT NULL DEFAULT '',
  price_twd     INTEGER NOT NULL DEFAULT 0,
  active        INTEGER NOT NULL DEFAULT 1,
  sort          INTEGER NOT NULL DEFAULT 0,
  fulfillment   TEXT NOT NULL DEFAULT 'stock'
                CHECK (fulfillment IN ('stock','made_to_order')), -- stock=現貨自動發號; made_to_order=客服逐單交付
  description   TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS inventory_items (
  id                TEXT PRIMARY KEY,
  product_id        TEXT NOT NULL REFERENCES products(id),
  payload_enc       TEXT NOT NULL,             -- base64 AES-GCM ciphertext
  payload_iv        TEXT NOT NULL,             -- base64 12-byte IV
  status            TEXT NOT NULL DEFAULT 'available'
                    CHECK (status IN ('available','reserved','delivered')),
  reserved_order_id TEXT,
  reserved_until    INTEGER,                   -- epoch ms
  delivered_order_id TEXT,
  account_hash      TEXT,                      -- SHA-256(product_id + normalized account), bulk-import dedupe
  disabled          INTEGER NOT NULL DEFAULT 0, -- 1 = 停用, never reserved/claimed (migration-inventory-disabled.sql)
  problem           INTEGER NOT NULL DEFAULT 0, -- 1 = 有問題 (admin flag, any status; migration-inventory-note.sql)
  note              TEXT,                       -- admin remark shown with the problem flag
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inventory_problem ON inventory_items(problem);
CREATE INDEX IF NOT EXISTS idx_inventory_product_status
  ON inventory_items(product_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_product_account_hash
  ON inventory_items(product_id, account_hash) WHERE account_hash IS NOT NULL;

-- 兌換碼（私下付款後給碼，商店兌換拿商品；migration-v19）。
-- 只存 SHA-256 hash，明碼只在後台產生當下顯示一次，遺失只能停用重產。
CREATE TABLE IF NOT EXISTS redemption_codes (
  id            TEXT PRIMARY KEY,
  code_hash     TEXT NOT NULL UNIQUE,
  product_id    TEXT NOT NULL REFERENCES products(id),
  note          TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'unused'
                CHECK (status IN ('unused','used','disabled')),
  expires_at    INTEGER,
  created_at    INTEGER NOT NULL,
  used_at       INTEGER,
  used_by_uid   TEXT,
  used_by_email TEXT,
  order_id      TEXT
);
CREATE INDEX IF NOT EXISTS idx_redemption_codes_status ON redemption_codes(status);
CREATE INDEX IF NOT EXISTS idx_redemption_codes_product ON redemption_codes(product_id);

-- 兌換失敗紀錄（防猜碼限流）
CREATE TABLE IF NOT EXISTS redemption_attempts (
  id         TEXT PRIMARY KEY,
  user_uid   TEXT NOT NULL,
  email      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_redemption_attempts_user
  ON redemption_attempts(user_uid, created_at);

CREATE TABLE IF NOT EXISTS orders (
  id                  TEXT PRIMARY KEY,
  product_id          TEXT NOT NULL REFERENCES products(id),
  email               TEXT NOT NULL,
  contact             TEXT NOT NULL DEFAULT '',
  payment_method      TEXT NOT NULL CHECK (payment_method IN ('bank','apple','usdt','stars','redeem','credit','atm','cvs')), -- bank/apple/usdt/stars（Telegram 星星，僅 CPM2）/redeem（兌換碼）; credit/atm/cvs reserved for future gateway
  amount_twd          INTEGER NOT NULL,        -- product price
  fee_twd             INTEGER NOT NULL DEFAULT 0, -- future gateway fees; 0 for bank/apple
  total_twd           INTEGER NOT NULL,        -- amount charged at gateway
  status              TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','awaiting_confirmation','paid','procuring','delivered','expired','failed','rejected','paid_out_of_stock')),
  merchant_order_no   TEXT NOT NULL UNIQUE,
  delivery_token_hash TEXT,
  order_token_hash    TEXT,                    -- SHA-256 of buyer order-access token (reveals payment instructions)
  payment_proof_enc   TEXT,                    -- AES-GCM encrypted proof JSON (匯款末五碼/金額/時間 or Apple 序號)
  payment_proof_iv    TEXT,
  proof_submitted_at  INTEGER,
  user_uid            TEXT,                    -- Firebase Auth uid (NULL for legacy guest orders)
  subtotal_twd        INTEGER,                 -- before member/coupon discounts (NULL = legacy = amount_twd)
  member_discount_twd INTEGER NOT NULL DEFAULT 0,
  coupon_discount_twd INTEGER NOT NULL DEFAULT 0,
  coupon_code         TEXT,
  created_at          INTEGER NOT NULL,
  paid_at             INTEGER,
  udid                TEXT,                    -- cert orders only: device UDID (migration-v15)
  sign_tool           TEXT,                    -- cert orders: quanneng/wanneng/gbox/rm-sign/files-only (migration-v16)
  proof_submit_count  INTEGER NOT NULL DEFAULT 0, -- v14 anti-abuse counters
  proof_upload_count  INTEGER NOT NULL DEFAULT 0,
  usdt_rate           REAL,                    -- USDT orders: locked rate 1 USDT = NT$X (migration-v17)
  usdt_amount         REAL,                    -- USDT orders: amount due, ceil to 2dp
  usdt_address        TEXT,                    -- USDT orders: TRC20 receiving address snapshot
  tx_id               TEXT,                    -- USDT orders: buyer-reported transaction hash
  usdt_verified       TEXT,                    -- verified/mismatch/unverified (migration-v18)
  usdt_chain_amount   REAL,                    -- on-chain USDT amount from TronGrid
  usdt_verify_note    TEXT,
  redeem_code_id      TEXT REFERENCES redemption_codes(id), -- 兌換碼訂單來源 (migration-v19)
  stars_amount        INTEGER,                 -- Telegram 星星訂單：應付星星數 = ceil(total_twd × 2.5) (migration-v21)
  stars_charge_id     TEXT,                    -- Telegram 星星訂單：successful_payment 的 telegram_payment_charge_id
  stars_invoice_url   TEXT,                    -- Telegram 星星訂單：createInvoiceLink 付款連結
  expires_at          INTEGER NOT NULL         -- reservation / payment deadline, epoch ms
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_user_uid ON orders(user_uid);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_tx_id_unique ON orders(lower(tx_id)) WHERE tx_id IS NOT NULL;

-- One row per unit in a (possibly cart) order; legacy orders have none and
-- fall back to orders.product_id. See migration-v11-features.sql.
CREATE TABLE IF NOT EXISTS order_items (
  id                TEXT PRIMARY KEY,
  order_id          TEXT NOT NULL REFERENCES orders(id),
  product_id        TEXT NOT NULL REFERENCES products(id),
  qty               INTEGER NOT NULL DEFAULT 1,
  unit_price_twd    INTEGER NOT NULL,
  fulfillment       TEXT NOT NULL DEFAULT 'stock',
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','reserved','procuring','delivered','cancelled','paid_out_of_stock')),
  inventory_item_id TEXT REFERENCES inventory_items(id),
  delivery_id       TEXT,
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_product ON order_items(product_id);

CREATE TABLE IF NOT EXISTS coupons (
  id             TEXT PRIMARY KEY,
  code           TEXT NOT NULL UNIQUE,
  type           TEXT NOT NULL CHECK (type IN ('fixed','percent')),
  value          INTEGER NOT NULL,
  min_spend_twd  INTEGER NOT NULL DEFAULT 0,
  max_uses       INTEGER,
  per_user_limit INTEGER,
  used_count     INTEGER NOT NULL DEFAULT 0,
  product_ids    TEXT NOT NULL DEFAULT '[]', -- JSON array; [] = all products
  active         INTEGER NOT NULL DEFAULT 1,
  expires_at     INTEGER,
  created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id         TEXT PRIMARY KEY,
  coupon_id  TEXT NOT NULL REFERENCES coupons(id),
  order_id   TEXT NOT NULL UNIQUE REFERENCES orders(id),
  user_uid   TEXT,
  email      TEXT NOT NULL DEFAULT '',
  returned   INTEGER NOT NULL DEFAULT 0, -- 1 = order rejected/expired, use given back
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon_user
  ON coupon_redemptions(coupon_id, user_uid);

-- Admin-editable settings as JSON values: announcement, member tiers,
-- low-stock threshold + low-stock notification dedupe markers.
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS deliveries (
  id                TEXT PRIMARY KEY,
  order_id          TEXT NOT NULL REFERENCES orders(id), -- not unique: cart orders deliver per unit
  order_item_id     TEXT REFERENCES order_items(id),
  inventory_item_id TEXT UNIQUE REFERENCES inventory_items(id), -- NULL for made-to-order
  payload_enc       TEXT,                    -- made-to-order delivery payload (AES-GCM)
  payload_iv        TEXT,
  token_hash        TEXT NOT NULL UNIQUE,      -- SHA-256 hex of one-time token
  token_enc         TEXT NOT NULL,             -- AES-GCM encrypted token, so the
  token_iv          TEXT NOT NULL,             -- order-status page can re-show the link
  viewed_at         INTEGER,                   -- set on first (and only) reveal
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deliveries_order ON deliveries(order_id);

-- Payment-proof images (匯款明細截圖 / Apple 點數序號照片) live in a PRIVATE
-- R2 bucket (binding PROOFS); only metadata is kept here. No public URL:
-- images are streamed only through the ADMIN_TOKEN-protected endpoint.
-- Retention: delete_after is set to delivery + 30 days (reject + 30 days,
-- abandoned upload + 7 days); the scheduled cleanup handler deletes the
-- R2 object and this row once delete_after passes.
CREATE TABLE IF NOT EXISTS proof_uploads (
  id           TEXT PRIMARY KEY,
  order_id     TEXT NOT NULL REFERENCES orders(id),
  kind         TEXT NOT NULL CHECK (kind IN ('bank_receipt','apple_serial','usdt_receipt')),
  r2_key       TEXT NOT NULL UNIQUE,           -- random key, never exposed publicly
  content_type TEXT NOT NULL,
  size         INTEGER NOT NULL,
  slot_index   INTEGER NOT NULL DEFAULT 0,   -- Apple 多張序號照片的第幾張 (0-based); bank=0
  created_at   INTEGER NOT NULL,
  delete_after INTEGER                         -- epoch ms; NULL while awaiting review
);
CREATE INDEX IF NOT EXISTS idx_proof_uploads_order ON proof_uploads(order_id);
CREATE INDEX IF NOT EXISTS idx_proof_uploads_delete_after ON proof_uploads(delete_after);

-- Delivery files (p12/mobileprovision/zip/txt) for made-to-order orders:
-- bytes AES-GCM encrypted in private KV (PROOFS, delivery-files/ prefix),
-- metadata + iv here, no public URL. Buyer downloads with delivery token.
CREATE TABLE IF NOT EXISTS delivery_files (
  id            TEXT PRIMARY KEY,
  order_id      TEXT NOT NULL REFERENCES orders(id),
  order_item_id TEXT REFERENCES order_items(id),
  filename      TEXT NOT NULL,
  ext           TEXT NOT NULL CHECK (ext IN ('p12','mobileprovision','zip','txt')),
  content_type  TEXT NOT NULL,
  size          INTEGER NOT NULL,
  storage_key   TEXT NOT NULL UNIQUE,
  iv            TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivery_files_order ON delivery_files(order_id);

-- Seed catalog. Prices are the source of truth for checkout; the frontend
-- mirrors them for display only and the Worker always re-prices from here.
INSERT OR IGNORE INTO products (id, name, variant_label, price_twd, active, sort, fulfillment) VALUES
  ('cpm2-300',   'CPM2 成品號',        '標準版',   300, 1, 10, 'stock'),
  ('cpm2-500',   'CPM2 成品號',        '推薦版',   500, 1, 11, 'stock'),
  ('cpm2-zl1-gtd','二代活動車 ZL1 + GTD 帳號','兩台活動車',160, 1, 12, 'stock'),
  ('disney-30',  'Disney+ 共享獨立位置', '30 天',    99, 1, 20, 'made_to_order'),
  ('disney-90',  'Disney+ 共享獨立位置', '90 天',   249, 1, 21, 'made_to_order'),
  ('disney-180', 'Disney+ 共享獨立位置', '180 天',  399, 1, 22, 'made_to_order'),
  ('disney-365', 'Disney+ 共享獨立位置', '365 天',  749, 1, 23, 'made_to_order'),
  ('carx-street','CarX Street 手機版',  '即將上架',   0, 0, 30, 'stock'),
  ('cert-iphone-35',  'iOS 個人證書（iPhone）', '保固 35 天',  199, 1, 40, 'made_to_order'),
  ('cert-iphone-180', 'iOS 個人證書（iPhone）', '保固 180 天', 299, 1, 41, 'made_to_order'),
  ('cert-iphone-330', 'iOS 個人證書（iPhone）', '保固 330 天', 499, 1, 42, 'made_to_order'),
  ('cert-ipad-20',    'iOS 個人證書（iPad）',   '保固 20 天',  149, 1, 43, 'made_to_order'),
  ('cert-ipad-180',   'iOS 個人證書（iPad）',   '保固 180 天', 249, 1, 44, 'made_to_order'),
  ('cert-ipad-330',   'iOS 個人證書（iPad）',   '保固 330 天', 399, 1, 45, 'made_to_order');
