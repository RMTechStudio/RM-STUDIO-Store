// Static checks for ../index.html — run: node tools/check-frontend.mjs
// 1) inline <script> syntax  2) duplicate ids  3) required content
// 4) basic mobile-overflow guards (viewport, box-sizing, fluid grids)
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', 'index.html'), 'utf8');
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
};

// 1) Inline script syntax (equivalent of node --check for the extracted JS)
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
check('inline scripts found', scripts.length >= 1, `${scripts.length} block(s)`);
scripts.forEach((code, i) => {
  try {
    new vm.Script(code, { filename: `inline-script-${i}.js` });
    check(`inline script ${i} syntax`, true);
  } catch (err) {
    check(`inline script ${i} syntax`, false, err.message);
  }
});

// 2) Duplicate ids
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
check('no duplicate ids', dupes.length === 0, dupes.length ? dupes.join(', ') : `${ids.length} ids`);

// 3) Required content (products, policies, version, demo labeling)
const required = [
  'v2026.12.25-3',
  '轉出地址（必填）', '請填寫轉出地址（你轉出 USDT 的 TRC20 地址）',
  // v2026.12.14-1: iOS 證書六品項 + UDID 自動填入
  'iOS 個人證書（iPhone）', 'iOS 個人證書（iPad）',
  'cert-iphone-35', 'cert-iphone-180', 'cert-iphone-330',
  'cert-ipad-20', 'cert-ipad-180', 'cert-ipad-330',
  '保固 35 天', '保固 20 天', '效期約 330 天', '天數是保固，不是效期',
  '保固期內掉簽免費補發', '保固期外掉簽需重新購買',
  'UDID 填錯生成後不退', '換手機不能用',
  'co-udid', 'co-udid-auto', '自動取得 UDID', 'normalizeUdid',
  'rm-checkout-udid-return', 'restoreCheckoutFromUdid', 'goGetUdid',
  'https://rm-udid.rmcpmstore.workers.dev/', 'data-copy-udid', '複製 UDID',
  'renderCertPlans', 'selectCertPlan', 'CERT_PLANS',
  // v2026.12.14-2: 分享商品連結
  'data-share="cpm2-300"', 'data-share="cpm2-500"', 'id="disney-share"',
  'id="cert-iphone-share"', 'id="cert-ipad-share"', 'data-share="',
  'shareProduct', 'productShareUrl', 'applySharedProduct', 'navigator.share',
  '連結已複製', 'share-highlight', 'share-toast', '?p=', '請手動複製商品連結',
  'logo.png', 'rel="icon"', 'nav-admin', '/api/admin/me', 'adminHeaders',
  '管理員帳號登入', 'card-media', 'statusPill',
  '登入／註冊', '使用 Google 登入', 'Email 註冊', '忘記密碼', '我的訂單',
  '登入功能尚未啟用', 'FIREBASE', 'firebase-auth-compat', '/api/my/orders',
  'CPM2 成品號', 'NT$300', 'NT$500', '推薦',
  '5,000 萬綠鈔', '300 C 幣', '10,000+ 金幣', '14–20 台',
  'Disney+ 共享獨立位置', '4K 高級會員', '限一台裝置',
  'CarX Street', '即將上架',
  '購買流程', '付款方式', '交付方式與時間',
  '保固／補號規則', '退換貨政策', '服務條款', '隱私權政策', '聯絡我們',
  '常見問題', '示範模式',
  'Ryder Chang', 'https://www.facebook.com/share/1A6n2Chf5n/?mibextid=wwXIfr',
  '現貨自動發號', '客服處理交付', '客服處理中', '非即時交付',
  '自訂金額 NT$50–6000', '多張小額', '逐張', '面額合計須達訂單金額',
  'apple-rows', 'apple-add-row', 'proof-apple-total',
  '現貨庫存批量匯入', 'bulk-product', 'bulk-file', 'bulk-text', '預覽筆數',
  'account----password', '送出交付內容',
  'Apple 點數', '銀行匯款', '待確認', '匯款人姓名', '末五碼',
  '不接受代收代付', '金額須與訂單金額完全一致', '備註填訂單編號',
  '退款僅退回原付款帳戶', '管理員後台', '匯出紀錄',
  'data-admin-tab', 'admin-panel-overview', 'admin-panel-inventory', 'admin-panel-import',
  '/api/admin/stats', '/api/admin/inventory', '庫存帳號', '顯示密碼', '批次停用',
  'inv-edit-overlay', '今日營收', '本月營收', '待確認',
  '購買者：', '售出時間：', 'inv-buyer', 'b.orderNo', 'b.email',
  'data-inv-status', '已售出將被略過、無法刪除', '批次', '略過',
  '有問題', '標示問題', '取消標示／編輯備註', 'inv-problem-overlay',
  'inv-problem-flag', 'inv-problem-note', 'data-inv-problem',
  'value="problem"', '問題帳號', 'problemItems',
  '非人為', '可重複開啟', '3MB 以內', 'deliveryRequiresLogin',
  '帳號資訊請登入後至', 'escHtml(p.variant)', 'orderToken',
  '匯款成功明細截圖', '匯款人帳號', '收款帳號', '每張序號照片',
  '避免自己打錯序號', '交付後 30 天刪除', '餘額等無關資訊可以遮住',
  '截圖可偽造，確認前請核對銀行實際入帳', '刪除證明圖片',
  'proof-bank-image', 'proof-image',
  // v11: 公告／購物車／優惠碼會員折扣／後台商品優惠碼設定／低量警告
  'announcement-bar', 'announcement-close', 'rm-announcement-dismissed', '今日不再顯示',
  '加入購物車', 'data-add-cart', 'nav-cart', 'cart-badge', 'view-cart', 'rm-cart',
  'cart-list', 'cart-checkout', '前往結帳', 'data-cart-inc', 'data-cart-dec', 'data-cart-remove',
  'checkout-items', 'coupon-code', 'coupon-apply', '套用優惠碼', '/api/quote',
  '先會員折扣、再優惠碼', '登入後顯示會員折扣', '會員折扣', '優惠碼折扣',
  'member-card', '會員等級', '累積消費', '下一級',
  'admin-panel-products', 'admin-panel-coupons', 'admin-panel-settings',
  'data-admin-tab="products"', 'data-admin-tab="coupons"', 'data-admin-tab="settings"',
  '/api/admin/products', '/api/admin/coupons', '/api/admin/settings', '/api/admin/test-notify', '傳送測試通知', 'admin-content', 'admin-gate', 'updateAdminGate', '此頁僅供管理員使用',
  '新增商品', '儲存商品', '刪除商品', '新增優惠碼', '停用優惠碼', '啟用優惠碼',
  '公告橫幅', '啟用會員折扣', '庫存低量門檻', 'set-member-tiers',
  'lowStock', '庫存低量警告', 'orderItemId', 'data-order-item-id', 'data-fulfill-item',
  '更多商品', 'more-products', 'data-desc-for', 'product-desc', 'data-price-for',
  'orderItemsHtml', 'orderDiscountsHtml', 'memberCardHtml', 'renderAnnouncement',
  'renderCart', 'addToCart', 'goCartCheckout', 'refreshQuote', 'applyCoupon',
  // v13: Telegram 按鈕／到貨通知／限時特價倒數／黑名單
  'admin-telegram-webhook', '啟用 Telegram 按鈕', '/api/admin/telegram/enable-webhook',
  '確認收款發號', '拒絕訂單',
  '到貨通知我', 'data-stock-alert', '/api/stock-alerts', 'registerStockAlert',
  '已登記到貨通知', '到貨登記',
  '限時特價', '特價倒數', 'sale-countdown', 'data-sale-countdown-for',
  'effectivePrice', 'saleActive', 'priceHtml', 'updateSaleDisplays',
  'salePriceTwd', 'saleStartAt', 'saleEndAt', 'epochToTaipeiInput', 'taipeiInputToEpoch',
  'admin-panel-blacklist', 'data-admin-tab="blacklist"', '黑名單',
  '/api/admin/blacklist', '封鎖此客人', 'data-admin-block', '加入黑名單', '移除黑名單',
  '此帳號已被限制下單', 'loadAdminBlacklist', 'blockCustomer',
  // v2026.12.14-4: 簽名工具選擇 + 證書僅匯款 + 交付檔案
  '簽名工具（必選）', 'name="sign-tool"', 'value="quanneng"', 'value="wanneng"',
  'value="gbox"', 'value="rm-sign"', 'value="files-only"',
  '全能簽', '萬能簽', 'GBox', 'RM 簽', '只要證書檔案',
  'SIGN_TOOL_LABELS', 'currentSignTool', 'signTool: orderSignTool',
  '證書商品僅接受銀行匯款或 USDT (TRC20)，不接受 Apple 點數付款',
  'pay-apple', 'appleRadio.disabled = hasCert',
  'delivery-files', 'data-delivery-file', 'downloadDeliveryFile', 'deliveryFilesHtml',
  'data-delivery-file-upload', 'data-delivery-file-delete', 'adminUploadDeliveryFile',
  'adminDeleteDeliveryFile', '/delivery-files', '上傳交付檔案', '刪除檔案',
  'accept=".p12,.mobileprovision,.zip,.txt"', '交付檔案（可重複下載',
  'type="file" multiple accept=', '可一次選多個', '上傳中 ', '交付檔案上傳完成：成功 ',
  // 證書密碼固定說明（只證書訂單顯示，後台提示不用另外填）
  '匯入 p12 證書時，密碼是 1', 'CERT_PASSWORD_NOTE', 'certPasswordHtml',
  'data-copy-cert-password', '複製密碼', 'delivery-cert-password',
  'certDeliveryHtml(o.signTool || o.sign_tool',
  'certPwEl.innerHTML = certPasswordHtml() + certDeliveryHtml(data.signTool',
  'p12 密碼已自動向客人說明', '不用另外填',
  // v2026.12.14-5: 付款證明送出修復 + 重新回報付款入口
  'prepareProofFile', '圖片超過 3MB，送出時會自動壓縮',
  'showProofError', 'scrollIntoView', 'PROOF_ERROR_TEXT', 'proofApiError',
  'proofAuthHeaders', '連不上商店伺服器，付款資訊尚未送出',
  'openProofReport', 'proofReportButtonHtml', 'data-report-proof',
  '回報付款／上傳付款證明', 'canReportProof', 'paymentInstructions',
  '請登入下單帳號後至', 'proofImageExtOk',
  // v2026.12.14-6: 回報付款跳錯頁修復（hashchange 第二次 route 重置證明表單）
  'proofReportActive', 'if (proofReportActive) return;',
  "if (view !== 'checkout') proofReportActive = false;",
  // v2026.12.14-7: USDT (TRC20) 收款
  'pay-usdt', 'USDT (TRC20)', '只收 TRC20', '轉錯鏈無法找回',
  'usdt-pay-box', 'usdt-pay-address', 'usdt-copy-address', 'usdt-qr',
  'qrMatrix', 'drawUsdtQr', 'proof-usdt', 'proof-txid', 'proof-usdt-image',
  'set-usdt-rate', 'set-usdt-address', 'usdtPayment', 'data-copy-tx',
  'https://tronscan.org/#/transaction/', '退款以 USDT 退回原轉出地址',
  'usdtVerifyHtml', '鏈上已驗證', '鏈上不符', '未驗證（查鏈失敗',
  'paymentMethodLabel',
  // v2026.12.14-7: 交付檔案看不到修復（選檔直接送出自動上傳、交付頁不快取）
  'uploadDeliveryFiles', 'pendingFiles', 'adminMsgScroll',
  '選好檔案後直接按「送出交付內容」會自動上傳',
];
for (const text of required) check(`contains "${text}"`, html.includes(text));
const payValues = [...html.matchAll(/name="pay" value="([^"]+)"/g)].map((m) => m[1]);
check('checkout payment methods are bank/apple/usdt/stars',
  JSON.stringify(payValues) === JSON.stringify(['bank', 'apple', 'usdt', 'stars']),
  payValues.join(','));
check('no USDT receiving address in public page',
  !html.includes('TNVhQD9Yj7wxLEB8FmZxkYKXvjg8Q1bksz'));
check('no bank account details in public page/config',
  !/BANK_TRANSFER_INFO|匯款帳號[:：]\s*\d/.test(html));
check('does not claim PIN support',
  !/可設 PIN|可以設 PIN|支援 PIN|設定 PIN 碼/.test(html));
check('no template-escape accidents ($${)', !html.includes('$${'));
check('script/style blocks closed',
  (html.match(/<script[\s>]/g) || []).length === (html.match(/<\/script>/g) || []).length
  && (html.match(/<style>/g) || []).length === (html.match(/<\/style>/g) || []).length);

// 4) Mobile portrait overflow guards
check('viewport meta', /name="viewport"[^>]*width=device-width/.test(html));
check('global box-sizing', html.includes('*{box-sizing:border-box}'));
check('fluid product grid', html.includes('minmax(min(100%,300px),1fr)'));
check('table wrapped in overflow-x container',
  html.includes('class="tablewrap"') && html.includes('overflow-x:auto'));
const fixedWidths = [...html.matchAll(/(?:^|[;{]\s*)width:\s*(\d{3,})px/g)]
  .map((m) => Number(m[1])).filter((w) => w > 400);
check('no fixed widths > 400px', fixedWidths.length === 0, fixedWidths.join(', '));

check('openProofReport sets proofReportActive before hash change (no checkout reset)',
  /proofReportActive = true;[^}]*navigate\('#\/checkout'\);[^}]*showPaymentInstructions/.test(html)
  && (html.match(/proofReportActive = false;/g) || []).length >= 3);
check('disney plan selector has descendant space (blue frame moves)',
  html.includes("$$('#disney-plans .plan')") && !html.includes("$$('#disney-plans.plan')")
  && html.includes('btn.dataset.planId = id'));
check('mobile nav two-row flex, avatar-only chip, links evenly split',
  html.includes('class="nav-top"') && html.includes('class="nav-account"')
  && html.includes('class="nav-links"')
  && html.includes('.nav{flex-direction:column;align-items:stretch')
  && html.includes('.nav-top{display:flex;align-items:center;justify-content:space-between')
  && html.includes('.nav-links a{flex:none;text-align:center;white-space:nowrap')
  && html.includes('.user-chip .uemail{display:none}')
  && !html.includes('.nav nav{display:contents}')
  && !html.includes('grid-template-columns:1fr 1fr 1fr 1fr auto auto'));
check('white minimal theme (no dark bg)', html.includes('--bg:#ffffff') && !html.includes('--bg:#0b0d12'));
check('no customer-facing procurement wording',
  !/下單後採購|預購採購|採購中|淘寶|上游/.test(html));
check('no public placeholder contact text', !html.includes('待填'));
check('facebook contact link wired', html.includes('cfg-contact-fb-link'));

check('cart route registered', html.includes("'cart', 'checkout'") && html.includes("view === 'cart'"));
check('admin tabs horizontally scrollable on mobile',
  html.includes('.admin-tabs button{flex:1 0 auto') && html.includes('overflow-x:auto'));
check('checkout sends items + couponCode',
  html.includes('items: lines.map') && html.includes('couponCode: appliedCoupon'));
check('cart cleared only after cart checkout',
  (html.match(/if \(checkoutFromCart\) \{ saveCart\(\[\]\)/g) || []).length >= 2);
check('announcement dismissal stored per day',
  html.includes('rm-announcement-dismissed') && html.includes('dismissed.date === today'));
check('per-item fulfill sends orderItemId',
  html.includes('orderItemId: orderItemId || undefined'));
check('cert bank/usdt warning on both cert cards + checkout (>=3)',
  (html.match(/證書商品僅接受銀行匯款或 USDT \(TRC20\)，不接受 Apple 點數付款/g) || []).length >= 3,
  String((html.match(/證書商品僅接受銀行匯款或 USDT \(TRC20\)，不接受 Apple 點數付款/g) || []).length));
check('sign tool radios five options',
  JSON.stringify([...html.matchAll(/name="sign-tool" value="([^"]+)"/g)].map((m) => m[1]))
    === JSON.stringify(['rm-sign', 'quanneng', 'wanneng', 'gbox', 'files-only']));

check('delivery page refetches files (no loaded-token cache)',
  !html.includes('deliveryLoadedFor === token'));
check('fulfill uploads pending selected files before delivering',
  /pendingFiles\.length[\s\S]{0,400}uploadDeliveryFiles\(orderId, orderItemId, pendingFiles\)/.test(html));

check('cert checkout blocks apple only, allows bank/usdt (v8)',
  html.includes("if (paymentMethod === 'apple')")
  && !html.includes("if (paymentMethod !== 'bank')"));

// v2026.12.16-1 兌換碼
check('redeem nav + route + view registered',
  html.includes('<a href="#/redeem">兌換</a>')
  && html.includes("'my-orders', 'redeem'")
  && html.includes('id="view-redeem"')
  && html.includes("view === 'redeem') initRedeemView()"));
check('redeem preview/submit endpoints + cert fields',
  html.includes("'/api/redeem/preview'") && html.includes("'/api/redeem'")
  && html.includes('id="redeem-udid"')
  && JSON.stringify([...html.matchAll(/name="redeem-sign-tool" value="([^"]+)"/g)].map((m) => m[1]))
    === JSON.stringify(['rm-sign', 'quanneng', 'wanneng', 'gbox', 'files-only']));
check('redeem UDID auto-get returns to redeem page',
  html.includes('rm-redeem-udid-return') && html.includes("'#/redeem'"));
check('admin redemption tab + generate/list/disable + plaintext-once warning',
  html.includes('data-admin-tab="redemption"')
  && html.includes('id="admin-panel-redemption"')
  && html.includes("'/api/admin/redemption-codes'")
  && html.includes('/disable')
  && html.includes('明碼只在產生當下顯示一次')
  && html.includes('遺失只能停用舊碼重新產生'));
check('redeem payment label + admin order note',
  html.includes("method === 'redeem' ? '兌換碼'")
  && html.includes('🎟️ 兌換碼訂單') && html.includes('redeem_note'));


check('redeem product select never empty (static options + sync on tab/products load)',
  html.includes('<select id="redeem-gen-product"><option value="cpm2-300">')
  && html.includes('value="cert-ipad-330"')
  && html.includes('syncRedeemProductOptions(data.products || [])')
  && html.includes("if (name === 'redemption') { syncRedeemProductOptions(); loadAdminRedemption(); }")
  && html.includes('adminProductsCache'));

check('redeem preview never silent (global init + immediate bind + loading/error msg)',
  html.includes('window.initRedeemView = initRedeemView')
  && html.includes('initRedeemView();\n$(\'#admin-redeem-gen-btn\')')
  && html.includes("showMsg('#redeem-msg', '查詢兌換商品中…', 'info')")
  && html.includes("'兌換碼查詢失敗，請稍後再試。'")
  && html.includes("'連不上商店伺服器，請檢查網路後再試一次。'")
  && html.includes("$('#redeem-preview-btn').addEventListener('click', previewRedeem)"));

check('redeem admin fns exposed globally (tab entry + loadAdminAll + products sync)',
  html.includes('window.syncRedeemProductOptions = syncRedeemProductOptions')
  && html.includes('window.loadAdminRedemption = loadAdminRedemption'));
check('redeem UDID return not hijacked by checkout restore',
  html.includes("if (!hash.startsWith('#/checkout')) return false;"));
check('redeem waits for auth restore + stale preview invalidated + copy feedback',
  html.includes('waitForAuthUser') && html.includes('redeemPreviewCode')
  && html.includes('兌換碼已變更，請重新按')
  && html.includes('已複製到剪貼簿'));

check('zl1-gtd product card + image + buy/share/stock-alert + admin selects',
  html.includes('二代活動車 ZL1 + GTD 帳號') && html.includes('zl1-gtd.jpg')
  && html.includes('data-buy="cpm2-zl1-gtd"') && html.includes('data-share="cpm2-zl1-gtd"')
  && html.includes('data-stock-alert="cpm2-zl1-gtd"')
  && (html.match(/value="cpm2-zl1-gtd"/g) || []).length >= 4
  && html.includes("'cpm2-zl1-gtd': { name:"));
// v2026.12.20-2 Telegram 星星付款（僅 CPM2 成品號）
check('stars checkout option + eligibility disable + amount text',
  html.includes('id="pay-stars"') && html.includes('id="pay-stars-opt"')
  && html.includes('id="pay-stars-desc"') && html.includes('updateStarsOption')
  && html.includes('starsEnabled') && html.includes('STARS_PRODUCT_IDS')
  && html.includes('僅開放 CPM2 成品號（標準版／推薦版）；購物車含其他商品時不能用星星付款')
  && html.includes('Telegram 星星付款目前未開放'));
check('stars pay box + button + no proof form for stars orders',
  html.includes('id="stars-pay-box"') && html.includes('id="stars-pay-link"')
  && html.includes('開啟 Telegram 付款')
  && html.includes("currentOrder.paymentMethod === 'stars' ? 'none' : ''")
  && html.includes('付完星星後系統自動發號，不用上傳付款證明'));
check('stars my-orders/status/admin display + label',
  html.includes('starsPayButtonHtml') && html.includes('starsPayment')
  && html.includes("method === 'stars' ? 'Telegram 星星'")
  && html.includes('應付 Telegram 星星')
  && html.includes('Stars 交易編號'));
check('stars public copy scoped to CPM2 only + refund to original account',
  (html.match(/Telegram 星星（僅 CPM2 成品號）/g) || []).length >= 5
  && html.includes('星星退款退回原 Telegram 帳號')
  && html.includes('應付星星數為訂單總額 × 2.5')
  && !html.includes('所有商品都可以用星星')
  && !html.includes('Disney+ 可以用星星'));
// v2026.12.20-3 待付款訂單保留倒數
check('reserve countdown core: single interval + format + urgent + expired',
  html.includes('function formatCountdown')
  && html.includes('function updateReserveCountdowns')
  && html.includes('function reserveCountdownHtml')
  && (html.match(/setInterval\(updateReserveCountdowns, 1000\)/g) || []).length === 1
  && html.includes('[data-countdown-expires]')
  && html.includes('remain < 5 * 60 * 1000')
  && html.includes("classList.toggle('urgent'")
  && html.includes('.reserve-countdown.urgent'));
check('reserve countdown on pay page with wording variants',
  html.includes('id="pay-countdown"')
  && html.includes('data-countdown-pay="1"')
  && html.includes('⏳ 現貨保留倒數 ')
  && html.includes('⏳ 訂單保留倒數 ')
  && html.includes('完成星星付款')
  && html.includes('完成付款並回報')
  && html.includes('逾期訂單自動取消')
  && html.includes('countdownDeadlineText(currentOrder.expiresAt)'));
check('reserve countdown expiry disables proof submit + stars link',
  html.includes('已逾期，訂單已自動取消，請重新下單')
  && html.includes("const proofBtn = $('#proof-submit');")
  && html.includes('proofBtn.disabled = true')
  && html.includes("const starsLink = $('#stars-pay-link');")
  && html.includes("starsLink.style.display = 'none'"));
check('reserve countdown in my-orders + order status (pending only)',
  (html.match(/o\.status === 'pending' \? reserveCountdownHtml\(o\.expiresAt\)/g) || []).length >= 2
  && html.includes('⏳ 保留倒數 ')
  && html.includes('已逾期，請重新整理確認狀態'));
check('currentOrder carries expiresAt (real + demo + proof report)',
  html.includes('expiresAt: data.order.expiresAt')
  && html.includes('expiresAt: Date.now() + 30 * 60 * 1000')
  && html.includes('expiresAt: o.expiresAt ?? o.expires_at ?? null'));
{
  const start = html.indexOf('function formatCountdown');
  const end = html.indexOf('function countdownDeadlineText');
  let fmt = null;
  try {
    fmt = new Function(html.slice(start, end) + '; return formatCountdown;')();
  } catch { fmt = null; }
  check('formatCountdown mm:ss / hh:mm:ss values',
    !!fmt
    && fmt(29 * 60000 + 59000) === '29:59'
    && fmt(5 * 60000 + 3000) === '05:03'
    && fmt(1000) === '00:01'
    && fmt(3661000) === '01:01:01'
    && fmt(2 * 3600000) === '02:00:00'
    && fmt(0) === '00:00');
}

// v2026.12.23-1 證書交付頁＋安裝教學整合
check('cert delivery URL + in-site tutorial (no external tutorial link)',
  html.includes("const CERT_DELIVERY_URL = 'https://rmtechstudio.github.io/RM-Delivery/';")
  && !html.includes('tutorial.html') && html.includes('data-cert-tutorial')
  && html.includes('id="cert-tutorial-overlay"')
  && html.includes('function certDeliveryHtml(signTool)'));
check('cert delivery copy split by tool (self-install vs RM-sign link)',
  html.includes('請自行安裝＋匯入證書')
  && html.includes('用 Safari 開啟證書交付頁')
  && html.includes('你選的是 RM 簽名：不用到證書交付頁安裝')
  && html.includes('客服會另外給你專屬交付連結')
  && html.includes('你選的是只要證書檔案')
  && html.includes('證書安裝方式依你購買時選的工具'));
check('cert guide shown once per order + on delivery page',
  html.includes('let certGuideShown = false;')
  && html.includes('isCertId(it.productId) && !certGuideShown')
  && html.includes('certDeliveryHtml(data.signTool'));
check('v4 tutorial NOT public + in-site: only delivery-page install URL remains',
  !html.includes('tutorial.html')
  && (html.match(/RM-Delivery\//g) || []).length === 1
  && !html.includes('購買前可先看')
  && html.includes('購買後安裝教學會附在「我的訂單」，可隨時重複查看'));
{
  const footer = html.slice(html.indexOf('<footer>'), html.indexOf('</footer>'));
  const nav = html.slice(html.indexOf('<nav class="nav-links">'), html.indexOf('</nav>'));
  check('v4 footer/nav have no cert tutorial link',
    !footer.includes('RM-Delivery') && !nav.includes('RM-Delivery') && !nav.includes('證書教學'));
  check('v4 mobile nav proportional flex (no overlap)',
    html.includes('.nav-links a{flex:none;text-align:center;white-space:nowrap')
    && html.includes('font-size:clamp(.66rem,3.2vw,.88rem);padding:8px 0'));
}
check('v5 cert guide in my-orders delivered only (not pending/awaiting/procuring), repeatable',
  html.includes('function orderItemsHtml(o, withDelivery, showCertGuide)')
  && html.includes('orderItemsHtml(o, true, true)')
  && html.includes("(it.deliveryToken || certStatus === 'delivered')")
  && !html.includes("['pending', 'awaiting_confirmation', 'procuring', 'delivered'")
  && !html.includes("'expired', 'rejected'")
  && html.includes('看安裝教學（站內，可重複查看）')
  && html.includes('VPN 與裝置管理') && html.includes('常見問題'));
check('v2026.12.24-2 tutorial: all tools switchable, RM-sign screenshots, no dev-mode/trust steps',
  !html.includes('開發者模式') && !html.includes('未受信任') && !html.includes('信任開發者')
  && html.includes('允許」下載 UDID 描述檔') && html.includes('輸入鎖屏密碼')
  && html.includes('回 Safari，點「立即安裝」')
  && html.includes('Setting') && html.includes('導入文件') && html.includes('證書有效')
  && html.includes('Source') && html.includes('立即簽名')
  && ['quanneng','wanneng','gbox','rm-sign','files-only'].every((k) =>
    html.includes('data-tut="' + k + '"') && html.includes('data-tut-tab="' + k + '"'))
  && html.includes('function showCertTutorial(tool, purchasedTool)') && html.includes('（你選的）') && html.includes('ov.dataset.purchasedTool')
  && html.includes("data-cert-tutorial=\"'")
  && (html.match(/tutorial\/rm-sign\/step/g) || []).length === 7
  && html.includes('點交付連結安裝 RM 簽名') && html.includes('證書已內建在交付連結裡')
  && html.includes('選擇 IPA 檔案') && html.includes('開始簽名') && html.includes('安裝到桌面')
  && !html.includes('圖 A1') && !html.includes('圖 B：'));
check('v2026.12.25-3 border beam on featured card, reduced-motion respected',
  html.includes('@property --beam-angle') && html.includes('.card.featured::before')
  && html.includes('conic-gradient(from var(--beam-angle)')
  && html.includes('.card.featured>:not(.tag){position:relative;z-index:1}')
  && html.includes('pointer-events:none;z-index:0')
  && html.includes('@media (prefers-reduced-motion:reduce){.card.featured::before{animation:none}}'));
check('cert card/checkout/redeem copy matches delivery flow',
  html.includes('選全能簽／萬能簽／GBox：交付後到證書交付頁自行安裝工具')
  && html.includes('選 RM 簽名：客服給專屬交付連結')
  && html.includes('交付後到證書交付頁自行安裝全能簽')
  && html.includes('RM 簽名（客服給專屬交付連結，證書自動匯入）')
  && !html.includes('交付全能簽安裝連結＋證書'));
check('admin hint: delivery page auto-attached, RM-sign paste link',
  html.includes('證書交付頁連結與站內安裝教學已自動附在客人訂單')
  && html.includes('選 RM 簽名：把專屬交付連結貼在交付內容'));
{
  // 行為測試：抽出 certDeliveryHtml 實際跑四種工具，確認連結與文案不混
  const start = html.indexOf('const CERT_DELIVERY_URL');
  const end = html.indexOf("document.addEventListener('click'", start);
  let fn = null;
  try {
    fn = new Function("const escHtml = (v) => String(v == null ? '' : v); const SIGN_TOOL_LABELS = { quanneng: '全能簽', wanneng: '萬能簽', gbox: 'GBox', 'rm-sign': 'RM 簽', 'files-only': '只要證書檔案' };"
      + html.slice(start, end) + '; return certDeliveryHtml;')();
  } catch { fn = null; }
  const D = 'https://rmtechstudio.github.io/RM-Delivery/';
  const T = 'data-cert-tutorial';
  check('certDeliveryHtml behavior per sign tool',
    !!fn
    && fn('quanneng').includes(D) && fn('quanneng').includes(T) && fn('quanneng').includes('全能簽')
    && fn('wanneng').includes(D) && fn('gbox').includes(D)
    && fn('files-only').includes(D) && fn('files-only').includes(T)
    && fn('rm-sign').includes('data-cert-tutorial="rm-sign"') && fn('quanneng').includes('data-cert-tutorial="quanneng"') && !fn('rm-sign').includes('href="' + D + '"')
    && fn('rm-sign').includes('專屬交付連結')
    && fn('').includes(D) && fn('').includes(T));
}
check('v5 perf: instant tap feedback + touch-action + no smooth scroll',
  html.includes('touch-action:manipulation') && html.includes('.btn:active')
  && html.includes("addEventListener('pointerdown'") && html.includes('aria-busy')
  && !html.includes('scroll-behavior:smooth'));
check('v5 perf: navigate once (no hash+route double render)',
  html.includes('function navigate(hash)')
  && !/location\.hash = [^;]+; route\(\);/.test(html));
check('v5 perf: products cache + in-flight dedupe + plan render signature',
  html.includes('rm-products-cache-v1') && html.includes('applyCachedProducts()')
  && html.includes('refreshStockInFlight') && html.includes('disneyPlansSig')
  && html.includes('certPlansSig') && html.includes('moreProductsSig'));
check('v5 perf: firebase defer + preconnect + mobile header no backdrop blur',
  html.includes('<script defer src="https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js">')
  && html.includes('rel="preconnect" href="https://rm-studio-store.rmcpmstore.workers.dev"')
  && html.includes('backdrop-filter:none'));
console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll frontend checks passed.');
process.exit(failures ? 1 : 0);

// v2026.12.23-3 導覽不貼邊：.nav 不可用 padding 簡寫蓋掉 .wrap 左右內距
check('v3 導覽左右內距保留（登入不切）',
  html.includes('.nav{display:flex;align-items:center;gap:18px;padding-top:10px;padding-bottom:10px')
  && html.includes('padding-top:8px;padding-bottom:2px')
  && !html.includes('padding:8px 0 2px')
  && html.includes('justify-content:space-between')
  && html.includes('font-size:clamp(.66rem,3.2vw,.88rem)'));
