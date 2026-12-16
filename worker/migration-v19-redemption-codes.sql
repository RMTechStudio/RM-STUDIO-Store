-- v2026.12.16-1: 兌換碼系統（私下付款後給碼，商店兌換拿商品）
-- redemption_codes 只存碼的 SHA-256 hash，明碼只在後台產生當下顯示一次。
-- orders.payment_method CHECK 加入 'redeem'、新增 redeem_code_id 標記來源，
-- SQLite 改 CHECK 需重建表。D1 全程強制 FK 且忽略 foreign_keys=OFF，
-- 順序比照 migration-v17：先建 orders_new，再把引用 orders 的子表重建為
-- 引用 orders_new（order_items 另有 deliveries/delivery_files 引用），
-- 最後 DROP 舊表並 RENAME，SQLite 自動把子表 FK 更新為新表名。
-- 欄位清單含 v11 折扣、v14 證明計數、v15 udid、v16 sign_tool、
-- v17 usdt、v18 查鏈三欄。勿重跑。

CREATE TABLE redemption_codes (
  id            TEXT PRIMARY KEY,
  code_hash     TEXT NOT NULL UNIQUE,       -- SHA-256(RM-XXXX-XXXX-XXXX)
  product_id    TEXT NOT NULL REFERENCES products(id),
  note          TEXT NOT NULL DEFAULT '',   -- 備註（給誰）
  status        TEXT NOT NULL DEFAULT 'unused'
                CHECK (status IN ('unused','used','disabled')),
  expires_at    INTEGER,                    -- epoch ms, NULL = 不過期
  created_at    INTEGER NOT NULL,
  used_at       INTEGER,
  used_by_uid   TEXT,
  used_by_email TEXT,
  order_id      TEXT                        -- 兌換建立的訂單（核銷後填）
);
CREATE INDEX idx_redemption_codes_status ON redemption_codes(status);
CREATE INDEX idx_redemption_codes_product ON redemption_codes(product_id);

-- 兌換失敗紀錄（防猜碼限流：每帳號每小時失敗上限）
CREATE TABLE redemption_attempts (
  id         TEXT PRIMARY KEY,
  user_uid   TEXT NOT NULL,
  email      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_redemption_attempts_user
  ON redemption_attempts(user_uid, created_at);

CREATE TABLE orders_new (
  id                  TEXT PRIMARY KEY,
  product_id          TEXT NOT NULL REFERENCES products(id),
  email               TEXT NOT NULL,
  contact             TEXT NOT NULL DEFAULT '',
  payment_method      TEXT NOT NULL CHECK (payment_method IN ('bank','apple','usdt','redeem','credit','atm','cvs')),
  amount_twd          INTEGER NOT NULL,
  fee_twd             INTEGER NOT NULL DEFAULT 0,
  total_twd           INTEGER NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','awaiting_confirmation','paid','procuring','delivered','expired','failed','rejected','paid_out_of_stock')),
  merchant_order_no   TEXT NOT NULL UNIQUE,
  delivery_token_hash TEXT,
  order_token_hash    TEXT,
  payment_proof_enc   TEXT,
  payment_proof_iv    TEXT,
  proof_submitted_at  INTEGER,
  user_uid            TEXT,
  subtotal_twd        INTEGER,
  member_discount_twd INTEGER NOT NULL DEFAULT 0,
  coupon_discount_twd INTEGER NOT NULL DEFAULT 0,
  coupon_code         TEXT,
  proof_submit_count  INTEGER NOT NULL DEFAULT 0,
  proof_upload_count  INTEGER NOT NULL DEFAULT 0,
  udid                TEXT,
  sign_tool           TEXT,
  usdt_rate           REAL,
  usdt_amount         REAL,
  usdt_address        TEXT,
  tx_id               TEXT,
  usdt_verified       TEXT,
  usdt_chain_amount   REAL,
  usdt_verify_note    TEXT,
  redeem_code_id      TEXT REFERENCES redemption_codes(id),
  created_at          INTEGER NOT NULL,
  paid_at             INTEGER,
  expires_at          INTEGER NOT NULL
);
INSERT INTO orders_new
  (id, product_id, email, contact, payment_method, amount_twd, fee_twd,
   total_twd, status, merchant_order_no, delivery_token_hash, order_token_hash,
   payment_proof_enc, payment_proof_iv, proof_submitted_at, user_uid,
   subtotal_twd, member_discount_twd, coupon_discount_twd, coupon_code,
   proof_submit_count, proof_upload_count, udid, sign_tool,
   usdt_rate, usdt_amount, usdt_address, tx_id,
   usdt_verified, usdt_chain_amount, usdt_verify_note,
   created_at, paid_at, expires_at)
  SELECT id, product_id, email, contact, payment_method, amount_twd, fee_twd,
   total_twd, status, merchant_order_no, delivery_token_hash, order_token_hash,
   payment_proof_enc, payment_proof_iv, proof_submitted_at, user_uid,
   subtotal_twd, member_discount_twd, coupon_discount_twd, coupon_code,
   proof_submit_count, proof_upload_count, udid, sign_tool,
   usdt_rate, usdt_amount, usdt_address, tx_id,
   usdt_verified, usdt_chain_amount, usdt_verify_note,
   created_at, paid_at, expires_at
    FROM orders;

CREATE TABLE order_items_new (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders_new(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL DEFAULT 1,
  unit_price_twd INTEGER NOT NULL,
  fulfillment TEXT NOT NULL DEFAULT 'stock',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','reserved','procuring','delivered','cancelled','paid_out_of_stock')),
  inventory_item_id TEXT REFERENCES inventory_items(id),
  delivery_id TEXT,
  created_at INTEGER NOT NULL
);
INSERT INTO order_items_new SELECT * FROM order_items;

CREATE TABLE deliveries_new (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders_new(id),
  order_item_id TEXT REFERENCES order_items_new(id),
  inventory_item_id TEXT UNIQUE REFERENCES inventory_items(id),
  payload_enc TEXT,
  payload_iv TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  token_enc TEXT NOT NULL,
  token_iv TEXT NOT NULL,
  viewed_at INTEGER,
  created_at INTEGER NOT NULL
);
INSERT INTO deliveries_new SELECT * FROM deliveries;
DROP TABLE deliveries;
ALTER TABLE deliveries_new RENAME TO deliveries;
CREATE INDEX idx_deliveries_order ON deliveries(order_id);

CREATE TABLE delivery_files_new (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders_new(id),
  order_item_id TEXT REFERENCES order_items_new(id),
  filename TEXT NOT NULL,
  ext TEXT NOT NULL CHECK (ext IN ('p12','mobileprovision','zip','txt')),
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  iv TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
INSERT INTO delivery_files_new SELECT * FROM delivery_files;
DROP TABLE delivery_files;
ALTER TABLE delivery_files_new RENAME TO delivery_files;
CREATE INDEX idx_delivery_files_order ON delivery_files(order_id);

CREATE TABLE proof_uploads_new (
  id           TEXT PRIMARY KEY,
  order_id     TEXT NOT NULL REFERENCES orders_new(id),
  kind         TEXT NOT NULL CHECK (kind IN ('bank_receipt','apple_serial','usdt_receipt')),
  r2_key       TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL,
  size         INTEGER NOT NULL,
  slot_index   INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  delete_after INTEGER
);
INSERT INTO proof_uploads_new
  SELECT id, order_id, kind, r2_key, content_type, size, slot_index, created_at, delete_after
    FROM proof_uploads;
DROP TABLE proof_uploads;
ALTER TABLE proof_uploads_new RENAME TO proof_uploads;
CREATE INDEX idx_proof_uploads_order ON proof_uploads(order_id);
CREATE INDEX idx_proof_uploads_delete_after ON proof_uploads(delete_after);

CREATE TABLE coupon_redemptions_new (
  id         TEXT PRIMARY KEY,
  coupon_id  TEXT NOT NULL REFERENCES coupons(id),
  order_id   TEXT NOT NULL UNIQUE REFERENCES orders_new(id),
  user_uid   TEXT,
  email      TEXT NOT NULL DEFAULT '',
  returned   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
INSERT INTO coupon_redemptions_new SELECT * FROM coupon_redemptions;
DROP TABLE coupon_redemptions;
ALTER TABLE coupon_redemptions_new RENAME TO coupon_redemptions;
CREATE INDEX idx_coupon_redemptions_coupon_user
  ON coupon_redemptions(coupon_id, user_uid);

DROP TABLE order_items;
ALTER TABLE order_items_new RENAME TO order_items;
CREATE INDEX idx_order_items_order ON order_items(order_id);
CREATE INDEX idx_order_items_product ON order_items(product_id);

DROP TABLE orders;
ALTER TABLE orders_new RENAME TO orders;
CREATE INDEX idx_orders_status ON orders(status);
CREATE INDEX idx_orders_user_uid ON orders(user_uid);
CREATE UNIQUE INDEX idx_orders_tx_id_unique
  ON orders(lower(tx_id)) WHERE tx_id IS NOT NULL;
