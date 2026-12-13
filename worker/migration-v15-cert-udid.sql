-- v2026.12.14-1: iOS 個人證書六品項 + 訂單 UDID 欄位
-- 證書效期約 330 天；variant_label 的天數是保固（質保）天數，保固期內掉簽免費補發。
ALTER TABLE orders ADD COLUMN udid TEXT;

INSERT OR IGNORE INTO products (id, name, variant_label, price_twd, active, sort, fulfillment, description) VALUES
  ('cert-iphone-35',  'iOS 個人證書（iPhone）', '保固 35 天',  199, 1, 40, 'made_to_order', '證書效期約 330 天，保固 35 天：保固期內掉簽免費補發，保固期外掉簽需重新購買。綁一台 iPhone 的 UDID，換手機不能用；UDID 填錯生成後不退。付款確認後由客服處理交付，請稍候客服通知。'),
  ('cert-iphone-180', 'iOS 個人證書（iPhone）', '保固 180 天', 299, 1, 41, 'made_to_order', '證書效期約 330 天，保固 180 天：保固期內掉簽免費補發，保固期外掉簽需重新購買。綁一台 iPhone 的 UDID，換手機不能用；UDID 填錯生成後不退。付款確認後由客服處理交付，請稍候客服通知。'),
  ('cert-iphone-330', 'iOS 個人證書（iPhone）', '保固 330 天', 499, 1, 42, 'made_to_order', '證書效期約 330 天，保固 330 天：保固期內掉簽免費補發，保固期外掉簽需重新購買。綁一台 iPhone 的 UDID，換手機不能用；UDID 填錯生成後不退。付款確認後由客服處理交付，請稍候客服通知。'),
  ('cert-ipad-20',    'iOS 個人證書（iPad）',   '保固 20 天',  149, 1, 43, 'made_to_order', '證書效期約 330 天，保固 20 天：保固期內掉簽免費補發，保固期外掉簽需重新購買。綁一台 iPad 的 UDID，換平板不能用；UDID 填錯生成後不退。付款確認後由客服處理交付，請稍候客服通知。'),
  ('cert-ipad-180',   'iOS 個人證書（iPad）',   '保固 180 天', 249, 1, 44, 'made_to_order', '證書效期約 330 天，保固 180 天：保固期內掉簽免費補發，保固期外掉簽需重新購買。綁一台 iPad 的 UDID，換平板不能用；UDID 填錯生成後不退。付款確認後由客服處理交付，請稍候客服通知。'),
  ('cert-ipad-330',   'iOS 個人證書（iPad）',   '保固 330 天', 399, 1, 45, 'made_to_order', '證書效期約 330 天，保固 330 天：保固期內掉簽免費補發，保固期外掉簽需重新購買。綁一台 iPad 的 UDID，換平板不能用；UDID 填錯生成後不退。付款確認後由客服處理交付，請稍候客服通知。');
