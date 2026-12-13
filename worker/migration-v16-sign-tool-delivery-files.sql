-- v2026.12.14-3: 證書訂單簽名工具選擇 + 交付檔案（p12/描述檔/zip/txt）
-- sign_tool: quanneng 全能簽 / wanneng 萬能簽 / gbox GBox / rm-sign RM 簽 /
--            files-only 只要證書檔案；非證書訂單 NULL。
-- delivery_files: 檔案內容 AES-GCM 加密後存私有 KV（PROOFS binding，
-- delivery-files/ prefix，storage_key 隨機），D1 只存 metadata 與 iv，
-- 無公開 URL；客人以交付 token 下載，後台可刪除/取代。
ALTER TABLE orders ADD COLUMN sign_tool TEXT;

CREATE TABLE IF NOT EXISTS delivery_files (
  id            TEXT PRIMARY KEY,
  order_id      TEXT NOT NULL REFERENCES orders(id),
  order_item_id TEXT REFERENCES order_items(id), -- NULL = whole order
  filename      TEXT NOT NULL,                   -- sanitized display name
  ext           TEXT NOT NULL CHECK (ext IN ('p12','mobileprovision','zip','txt')),
  content_type  TEXT NOT NULL,
  size          INTEGER NOT NULL,                -- plaintext bytes
  storage_key   TEXT NOT NULL UNIQUE,            -- random KV key, never public
  iv            TEXT NOT NULL,                   -- AES-GCM iv (base64)
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivery_files_order ON delivery_files(order_id);
