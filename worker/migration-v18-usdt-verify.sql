-- v2026.12.14-9: USDT TxID 查重 + 自動查鏈驗證
-- usdt_verified: verified / mismatch / unverified（TronGrid 查鏈結果）
-- 唯一索引 partial：同一 TxID 不可被兩筆訂單使用（tx_id 已正規化小寫）。
-- 執行前先查既有重複：SELECT lower(tx_id), COUNT(*) FROM orders
--   WHERE tx_id IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1;
ALTER TABLE orders ADD COLUMN usdt_verified TEXT;
ALTER TABLE orders ADD COLUMN usdt_chain_amount REAL;
ALTER TABLE orders ADD COLUMN usdt_verify_note TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_tx_id_unique
  ON orders(lower(tx_id)) WHERE tx_id IS NOT NULL;
