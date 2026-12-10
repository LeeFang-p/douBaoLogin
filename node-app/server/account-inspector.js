'use strict';

/**
 * 账号画像与订阅特惠检测器（纯 HTTP，无需开浏览器）：
 *   1. 原生豆包号 vs 飞书号精准识别：
 *      调用 /passport/account/info/v2/，检查 data.mobile：
 *        - 有脱敏手机号（如 183******38 / +86 178******62）→ 原生豆包号（doubao）
 *        - 为空 / null → 飞书 SSO 映射号（lark）
 *   2. 会员状态识别：
 *      调用 /alice/commerce/sale/subscription/quota/summary/，识别当前是否已开通付费会员
 *      （标准/加强/高级套餐），已开通自动标记 canSeedance25=true，供 Seedance 2.5 调度使用。
 *   3. 会员特惠降价识别：
 *      调用 /alice/commerce/sale/trade/website_plans/，读取 doubao_personal_std 月卡价格，
 *      低于原价 ¥68（如 ¥38 / ¥28 / ¥1）自动标记 hasDiscount=true 并记录最低特惠价。
 *
 * 持久化：以 JSON 映射存入 PostgreSQL dl_settings（key = 'account_profiles'），重启不丢失。
 */

const { buildDoubaoHeaders, absorbSetCookies, chromeFetch, formatCookiesHeader } = require('./http-persona');

const SETTINGS_KEY = 'account_profiles';
const STD_MONTHLY_NORMAL_FEN = 6800; // 标准版连续包月正常原价 ¥68.00
const COMMERCE_QS = 'version_code=20800&language=zh&device_platform=web&doubao_device_platform=web&aid=497858&os=windows&real_aid=497858&pc_version=3.48.5&doubao_pc_version=3.48.5&samantha_web=1&web_platform=browser';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (minMs, maxMs) => sleep(minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs + 1)));

function cookieHeader(cookies) {
  return formatCookiesHeader(cookies);
}

function buildCommerceQs(cookies) {
  const ck = cookies && typeof cookies === 'object' ? cookies : {};
  const extra = new URLSearchParams();
  if (ck.device_id) extra.set('device_id', String(ck.device_id));
  if (ck.web_id) extra.set('web_id', String(ck.web_id));
  const svid = String(ck.s_v_web_id || '').trim();
  if (svid && !/^verify_\d+$/.test(svid)) extra.set('fp', svid);
  const tail = extra.toString();
  return tail ? `${COMMERCE_QS}&${tail}` : COMMERCE_QS;
}

function buildPassportWebInfoQs(cookies) {
  const ck = cookies && typeof cookies === 'object' ? cookies : {};
  const qs = new URLSearchParams({
    aid: '497858',
    account_sdk_source: 'web',
    sdk_version: '2.2.12-beta.3',
    account_app_language: 'zh-CN',
    language: 'zh',
    is_from_ttaccountsdk: '1',
  });
  const svid = String(ck.s_v_web_id || '').trim();
  if (svid && !/^verify_\d+$/.test(svid)) {
    qs.set('verifyFp', svid);
    qs.set('fp', svid);
  }
  return qs.toString();
}

function extractLowestPriceFen(card) {
  if (!card || typeof card !== 'object') return 0;
  const fields = [
    'pay_total_price',
    'actual_price',
    'discount_price',
    'sale_price',
    'first_period_price',
    'promo_price',
    'promotional_price',
    'list_total_price',
  ];
  let best = 0;
  for (const k of fields) {
    const v = Number(card[k]);
    if (Number.isFinite(v) && v > 0 && (best === 0 || v < best)) {
      best = v;
    }
  }
  // 兼容嵌套 discount_info / price_info
  for (const nestedKey of ['discount_info', 'price_info', 'first_period_info']) {
    const sub = card[nestedKey];
    if (sub && typeof sub === 'object') {
      const subBest = extractLowestPriceFen(sub);
      if (subBest > 0 && (best === 0 || subBest < best)) best = subBest;
    }
  }
  return best;
}

function parseWebsitePlans(data) {
  const skuList = Array.isArray(data?.sku_list) ? data.sku_list : [];
  const stdSku = skuList.find((s) => s.sku_key === 'doubao_personal_std') || skuList.find((s) => /std/i.test(String(s.sku_key || '')));
  const cards = Array.isArray(stdSku?.purchase_card_list) ? stdSku.purchase_card_list : [];

  let stdMonthlyFen = 0;
  let lowestMonthlyFen = 0;
  let lowestLabel = '';
  const allPlans = [];

  for (const card of cards) {
    const cardId = String(card.card_id || '');
    const label = String(card.label || cardId);
    const listFen = Number(card.list_total_price || 0);
    const actualFen = extractLowestPriceFen(card);
    allPlans.push({
      cardId,
      label,
      listYuan: listFen > 0 ? +(listFen / 100).toFixed(2) : 0,
      actualYuan: actualFen > 0 ? +(actualFen / 100).toFixed(2) : 0,
    });
    const isMonthly = /month/i.test(cardId) || /月/.test(label);
    if (cardId === 'doubao_personal_std_auto_renew_month' && listFen > 0) {
      stdMonthlyFen = listFen;
    }
    if (isMonthly && actualFen > 0) {
      if (lowestMonthlyFen === 0 || actualFen < lowestMonthlyFen) {
        lowestMonthlyFen = actualFen;
        lowestLabel = label;
      }
    }
  }

  if (!stdMonthlyFen) stdMonthlyFen = STD_MONTHLY_NORMAL_FEN;
  const lowestYuan = lowestMonthlyFen > 0 ? +(lowestMonthlyFen / 100).toFixed(2) : +(stdMonthlyFen / 100).toFixed(2);
  const normalYuan = +(stdMonthlyFen / 100).toFixed(2);
  const hasDiscount = lowestMonthlyFen > 0 && lowestMonthlyFen < STD_MONTHLY_NORMAL_FEN;

  return {
    stdMonthlyYuan: normalYuan,
    lowestPriceYuan: lowestYuan,
    lowestLabel,
    hasDiscount,
    discountLabel: hasDiscount ? `特惠 ¥${lowestYuan}（原¥${normalYuan}）` : `原价 ¥${normalYuan}`,
    plans: allPlans,
  };
}

function isPaidSubscription(cur = {}, mem = {}) {
  const skuKey = String(cur.sku_key || '').toLowerCase();
  const tierName = String(cur.display?.short_name || cur.display?.name || '').trim();
  // 排除免费体验套餐（如 doubao_personal_exp_work / 免费体验）
  const isFreeOrExp = (
    !skuKey
    || skuKey.includes('free')
    || skuKey.includes('_exp')
    || /免费|体验/.test(tierName)
  );
  if (isFreeOrExp) {
    if ((mem.hasEnterpriseSubscription || mem.has_business_subscription) && !/免费|体验/.test(tierName)) {
      return true;
    }
    return false;
  }
  const activeByFlag = Boolean(
    mem.hasActiveSubscription
    || mem.hasEnterpriseSubscription
    || mem.has_business_subscription,
  );
  const activeByTime = Number(cur.status || 0) > 0 && Number(cur.end_time || 0) > Date.now();
  const activeByPrice = Number(cur.agreement_price || 0) > 0 && Number(cur.end_time || 0) > Date.now();
  return activeByFlag || activeByTime || activeByPrice;
}

async function fetchJsonWithRetry(url, options = {}, retries = 2, cookieMap = null) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await chromeFetch(url, {
        ...options,
        timeoutMs: 15_000,
      });
      if (cookieMap) absorbSetCookies(res, cookieMap);
      const json = await res.json().catch(() => ({}));
      return { status: res.status, json };
    } catch (e) {
      lastErr = e;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

function formatRemainingMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '已到期';
  const totalMin = Math.floor(ms / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `剩 ${days}天 ${hours}小时`;
  if (hours > 0) return `剩 ${hours}小时 ${mins}分`;
  return `剩 ${Math.max(1, mins)}分钟`;
}

function formatCnDateTime(ts) {
  if (!ts || ts <= 0) return '';
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}

function extractDouyinConnect(passportData = null, accountInfoData = null) {
  let detected = false;
  let douyinBound = false;
  let douyinScreenName = '';

  const checkList = (arr) => {
    if (!Array.isArray(arr)) return;
    detected = true;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const pf = String(item.platform || item.platform_name || '').toLowerCase();
      if (pf === 'aweme_v2' || pf === 'aweme' || pf === 'douyin') {
        douyinBound = true;
        douyinScreenName = String(item.platform_screen_name || item.screen_name || douyinScreenName || '').trim();
      }
    }
  };

  if (accountInfoData && typeof accountInfoData === 'object') {
    checkList(accountInfoData.connect_account_info);
  }
  if (passportData && typeof passportData === 'object') {
    checkList(passportData.connects);
  }
  return { detected, douyinBound, douyinScreenName };
}

function mergeDouyinHistory(prev = {}, update = {}) {
  const p = prev && typeof prev === 'object' ? prev : {};
  const now = Number(update.now || Date.now());
  const hasBoundField = typeof update.douyinBound === 'boolean';
  const douyinBound = hasBoundField ? Boolean(update.douyinBound) : Boolean(p.douyinBound);
  const incomingName = String(update.douyinScreenName || '').trim();
  const prevHistoryName = String(
    update.prevDouyinScreenName || p.douyinLastScreenName || p.douyinScreenName || '',
  ).trim();

  // 是否曾经绑定过（解绑也算，一旦为 true 永久保持 true）
  const douyinEverBound = Boolean(
    p.douyinEverBound
    || p.douyinBound
    || douyinBound
    || update.everBound
    || update.wasBoundBefore,
  );
  const douyinScreenName = douyinBound ? (incomingName || String(p.douyinScreenName || '')) : '';
  const douyinLastScreenName = incomingName || prevHistoryName || '';

  let douyinBindCount = Number(p.douyinBindCount || 0);
  if (update.incrementBindCount) {
    douyinBindCount += 1;
  } else if (douyinEverBound && douyinBindCount === 0) {
    douyinBindCount = 1;
  }

  const douyinFirstBoundAt = Number(p.douyinFirstBoundAt || 0) || (douyinEverBound ? now : 0);
  const douyinLastBoundAt = (douyinBound && (!p.douyinBound || update.incrementBindCount))
    ? now
    : (Number(p.douyinLastBoundAt || 0) || (douyinBound ? now : 0));
  const douyinLastUnboundAt = (!douyinBound && (p.douyinBound || update.justUnbound))
    ? now
    : Number(p.douyinLastUnboundAt || 0);
  const douyinCheckedAt = hasBoundField
    ? now
    : Number(p.douyinCheckedAt || p.douyinUpdatedAt || 0);

  return {
    douyinBound,
    douyinEverBound,
    douyinScreenName,
    douyinLastScreenName,
    douyinBindCount,
    douyinFirstBoundAt,
    douyinLastBoundAt,
    douyinLastUnboundAt,
    douyinCheckedAt,
    douyinUpdatedAt: now,
  };
}

function enrichProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const now = Date.now();
  const expiresAt = Number(raw.expiresAt || 0);
  let isVip = Boolean(raw.isVip);
  let canSeedance25 = Boolean(raw.canSeedance25);
  let tierName = raw.tierName || '免费体验';
  let discountLabel = raw.discountLabel || '原价 ¥68';
  let vipDaysLeft = null;
  let vipRemainingMs = 0;
  let vipRemainingText = '';
  let expiresAtText = expiresAt > 0 ? formatCnDateTime(expiresAt) : '';
  let vipExpiringSoon = false;
  let vipExpired = false;

  if (isVip && expiresAt > 0) {
    if (expiresAt <= now) {
      // 套餐已过到期时间：自动降级迁回 Seedance 2.0 Fast 池
      isVip = false;
      canSeedance25 = false;
      vipExpired = true;
      tierName = '会员已过期';
      discountLabel = '已到期（回 2.0 Fast 池）';
      vipDaysLeft = 0;
      vipRemainingMs = 0;
      vipRemainingText = '已到期';
    } else {
      vipRemainingMs = expiresAt - now;
      vipDaysLeft = Math.max(1, Math.ceil(vipRemainingMs / 86_400_000));
      vipRemainingText = formatRemainingMs(vipRemainingMs);
      vipExpiringSoon = vipDaysLeft <= 3;
    }
  }
  return {
    ...raw,
    isVip,
    canSeedance25,
    pool: canSeedance25 ? 'seedance_2.5' : 'seedance_2.0_fast',
    tierName,
    discountLabel,
    expiresAtText,
    vipDaysLeft,
    vipRemainingMs,
    vipRemainingText,
    vipExpiringSoon,
    vipExpired,
  };
}

class AccountInspector {
  constructor({ db, logger = () => {} } = {}) {
    this.db = db || null;
    this.log = typeof logger === 'function' ? logger : () => {};
    this.profiles = {}; // accountId -> profile object
    this.loaded = false;
    this.sweepTimer = null;
    this.initSweepTimer = null;
    this.sweeping = false;
    this.lastSweepAt = 0;
    this.lastSweepSummary = null;
  }

  async init() {
    if (this.db) {
      try {
        const { profiles } = await this.db.loadAccountRuntimeStates();
        if (profiles && typeof profiles === 'object') this.profiles = { ...profiles };
      } catch (e) {
        this.log(`[账号画像] 读取缓存失败：${e.message}`);
      }
    }
    this.loaded = true;
    return this.profiles;
  }

  async reloadFromDb(snapshot = null) {
    if (!this.db && !snapshot) return this.profiles;
    try {
      const data = snapshot || await this.db.loadAccountRuntimeStates();
      const profiles = data?.profiles;
      if (profiles && typeof profiles === 'object') {
        if (data?.incremental) {
          Object.assign(this.profiles, profiles);
        } else {
          this.profiles = { ...profiles };
        }
      }
    } catch { /* ignore */ }
    return this.profiles;
  }

  getProfile(accountId) {
    const raw = this.profiles[String(accountId || '')];
    return raw ? enrichProfile(raw) : null;
  }

  async setProfile(accountId, profile) {
    const id = String(accountId || '');
    if (!id) return null;
    this.profiles[id] = profile;
    if (this.db) {
      await this.db.upsertAccountRuntimeField(id, 'profile', profile).catch(() => {});
    }
    return profile;
  }

  /** 原子更新单个账号的抖音绑定状态与历史记录（解绑也永久保留 douyinEverBound=true）。 */
  async updateDouyinStatus(accountId, update = {}, extraPatch = {}) {
    const id = String(accountId || '');
    if (!id) return null;
    const prev = this.profiles[id] || {};
    const dy = mergeDouyinHistory(prev, update);
    const next = {
      ...prev,
      ...extraPatch,
      ...dy,
    };
    await this.setProfile(id, next);
    return enrichProfile(next);
  }

  /**
   * 轻量纯 HTTP 检测当前账号的抖音绑定状态（无需启动浏览器，<0.5s）：
   * 同时探测 /alice/user/get_account_info 与 /passport/account/info/v2/，
   * 若检测到已绑定则自动标记 douyinBound=true 且 douyinEverBound=true。
   */
  async checkDouyinStatus(acc) {
    if (!acc || !acc.cookies || !acc.cookies.sessionid) {
      throw new Error('账号缺少有效 sessionid Cookie，无法检测绑定状态');
    }
    const ck = cookieHeader(acc.cookies);
    const cookiesSnap = JSON.stringify(acc.cookies || {});
    const baseHeaders = buildDoubaoHeaders({ cookie: ck });
    const commerceQs = buildCommerceQs(acc.cookies);
    const passportCsrf = String(acc.cookies?.passport_csrf_token || acc.cookies?.passport_csrf_token_default || '').trim();
    const passportHeaders = passportCsrf
      ? { ...baseHeaders, 'x-tt-passport-csrf-token': passportCsrf }
      : baseHeaders;

    let dPassport = null;
    let dAccountInfo = null;
    let passportExpiredMsg = '';
    const passportQs = buildPassportWebInfoQs(acc.cookies);
    const [r1, r2, r3] = await Promise.allSettled([
      fetchJsonWithRetry(
        `https://www.doubao.com/alice/user/get_account_info?${commerceQs}`,
        {
          method: 'POST',
          headers: { ...baseHeaders, 'Content-Type': 'application/json' },
          body: '{}',
        },
        1,
        acc.cookies,
      ),
      fetchJsonWithRetry(
        `https://accounts.doubao.com/passport/account/info/v2/?${passportQs}`,
        { headers: { ...passportHeaders, 'sec-fetch-site': 'same-site' } },
        1,
        acc.cookies,
      ),
      fetchJsonWithRetry(
        `https://www.doubao.com/passport/account/info/v2/?${passportQs}`,
        { headers: passportHeaders },
        1,
        acc.cookies,
      ),
    ]);

    if (r1.status === 'fulfilled' && r1.value?.json?.code === 0 && r1.value?.json?.data) {
      dAccountInfo = r1.value.json.data;
    }
    for (const rp of [r2, r3]) {
      if (rp.status === 'fulfilled') {
        const jp = rp.value?.json || {};
        const dp = jp.data || {};
        const uid = String(dp.user_id_str || dp.user_id || '').trim();
        if (jp.message === 'success' && uid) {
          dPassport = dp;
          break;
        }
        const desc = String(dp.description || jp.message || '').trim();
        if (Number(dp.error_code) === 13 || /会话过期|重新登录|登录态已失效/.test(desc)) {
          passportExpiredMsg = desc || '会话过期，请重新登录';
        }
      }
    }

    // 注意：/alice/user/get_account_info 在会话过期游客态下也会返回 code:0 空对象，必须以 Passport 校验为准！
    if (!dPassport) {
      if (passportExpiredMsg) {
        const prev = this.profiles[String(acc.id)] || {};
        await this.setProfile(acc.id, {
          ...prev,
          sessionOk: false,
          infoError: passportExpiredMsg,
          checkedAt: Date.now(),
        });
        throw new Error(`该豆包账号登录会话已失效（${passportExpiredMsg}），请重新登录该豆包号或换其他有效账号`);
      }
      const errMsg = (r2.status === 'fulfilled' && (r2.value?.json?.data?.description || r2.value?.json?.message))
        || (r3.status === 'fulfilled' && (r3.value?.json?.data?.description || r3.value?.json?.message))
        || (r2.status === 'rejected' && r2.reason?.message)
        || '无法校验豆包账号登录态（会话可能已失效）';
      throw new Error(errMsg);
    }

    const parsed = extractDouyinConnect(dPassport, dAccountInfo);
    const extraPatch = {
      sessionOk: true,
      infoError: '',
    };
    const mobile = String(dPassport?.mobile || dAccountInfo?.base_account_info?.mobile || '').trim();
    if (mobile && !this.profiles[String(acc.id)]?.doubaoMobile) {
      extraPatch.doubaoMobile = mobile;
    }

    const profile = await this.updateDouyinStatus(
      acc.id,
      {
        douyinBound: parsed.douyinBound,
        douyinScreenName: parsed.douyinScreenName,
      },
      extraPatch,
    );

    if (this.accountStore && JSON.stringify(acc.cookies || {}) !== cookiesSnap) {
      if (typeof this.accountStore.patchCookiesOnly === 'function') {
        await this.accountStore.patchCookiesOnly(acc, acc.cookies, { persistDisk: true }).catch(() => {});
      }
    }
    return profile;
  }

  setClusterManager(clusterManager) {
    this.clusterManager = clusterManager || null;
  }

  async #runSerial(label, fn) {
    if (this.clusterManager && typeof this.clusterManager.runNonGenSerial === 'function') {
      return this.clusterManager.runNonGenSerial(label, fn);
    }
    return fn();
  }

  /**
   * 检测单个账号：
   *   1) /passport/account/info/v2/ → doubaoMobile & accountKind (doubao | lark)
   *   2) /alice/commerce/sale/subscription/quota/summary/ → isVip / tierName / expiresAt / canSeedance25
   *   3) /alice/commerce/sale/trade/website_plans/ → lowestPriceYuan / hasDiscount
   */
  async inspectAccount(acc) {
    return this.#runSerial('inspect', async () => {
    if (!acc || !acc.cookies || !Object.keys(acc.cookies).length) {
      throw new Error('账号缺少 Cookie，无法检测');
    }
    if (acc.disabled) {
      throw new Error(`账号「${acc.name || acc.id}」已手动停用，禁止检测`);
    }
    if (this.clusterManager && !this.clusterManager.isAccountOwnedBySelf(acc)) {
      throw new Error(`账号「${acc.name || acc.id}」已绑定至节点「${acc.boundNodeName || acc.boundNodeId}」，禁止本机直连检测`);
    }
    const ck = cookieHeader(acc.cookies);
    const cookiesSnap = JSON.stringify(acc.cookies || {});
    const baseHeaders = buildDoubaoHeaders({ cookie: ck });
    const commerceQs = buildCommerceQs(acc.cookies);
    const passportCsrf = String(acc.cookies?.passport_csrf_token || acc.cookies?.passport_csrf_token_default || '').trim();
    const passportHeaders = passportCsrf
      ? { ...baseHeaders, 'x-tt-passport-csrf-token': passportCsrf }
      : baseHeaders;

    // 1) 账号信息：看 data.mobile 区分原生豆包号 vs 飞书号 + data.user_create_time 获取豆包真实注册时间
    let doubaoMobile = '';
    let accountKind = 'unknown';
    let sessionOk = false;
    let infoError = '';
    let doubaoRegisteredAt = 0;
    let fatalHttpStatus = 0;
    let passportDataForDouyin = null;
    try {
      const { status, json: j1 } = await fetchJsonWithRetry(
        `https://www.doubao.com/passport/account/info/v2/?${buildPassportWebInfoQs(acc.cookies)}`,
        { headers: passportHeaders },
        2,
        acc.cookies,
      );
      if (status === 429 || status === 403 || status >= 500) fatalHttpStatus = status;
      const d1 = j1.data || {};
      const uid = String(d1.user_id_str || d1.user_id || '');
      if (j1.message === 'success' && uid) {
        sessionOk = true;
        passportDataForDouyin = d1;
        doubaoMobile = String(d1.mobile || '').trim();
        accountKind = doubaoMobile ? 'doubao' : 'lark';
        const ct = Number(d1.user_create_time || 0);
        if (ct > 0) doubaoRegisteredAt = ct < 1e12 ? ct * 1000 : ct;
      } else {
        infoError = j1.data?.description || j1.message || `HTTP ${status}`;
        if (fatalHttpStatus || /2156|710022004|710022002|频繁|限流|风控/.test(String(infoError))) {
          throw new Error(`风控或限流拦截（${infoError || `HTTP ${status}`}）`);
        }
      }
    } catch (e) {
      infoError = e.message;
      if (fatalHttpStatus || /风控|限流|429|403|timeout|abort|ECONN|ENOTFOUND|ETIMEDOUT/i.test(String(e.message))) {
        throw e;
      }
    }

    // 2) 当前会员状态（是否已开通付费套餐，能否跑 Seedance 2.5；排除免费体验套餐）
    let isVip = false;
    let tierName = '免费体验';
    let skuKey = '';
    let expiresAt = 0;
    let agreementPriceYuan = 0;
    try {
      await jitter(400, 900);
      const { json: j2 } = await fetchJsonWithRetry(
        `https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/?${commerceQs}`,
        {
          method: 'POST',
          headers: { ...baseHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ product_line: 'membership' }),
        },
        2,
        acc.cookies,
      );
      const d2 = j2.data || {};
      const cur = d2.current_subscription || {};
      const mem = d2.member_info || {};
      isVip = isPaidSubscription(cur, mem);
      tierName = String(cur.display?.short_name || (isVip ? '标准套餐' : '免费体验'));
      skuKey = String(cur.sku_key || '');
      expiresAt = Number(cur.end_time || 0);
      agreementPriceYuan = Number(cur.agreement_price || 0) > 0 ? +(Number(cur.agreement_price) / 100).toFixed(2) : 0;
    } catch { /* 保持默认 */ }

    // 3) 订阅页定价（检测是否有低于 ¥68 的特惠降价）
    let planInfo = {
      stdMonthlyYuan: 68,
      lowestPriceYuan: 68,
      lowestLabel: '',
      hasDiscount: false,
      discountLabel: '原价 ¥68',
      plans: [],
    };
    try {
      await jitter(400, 900);
      const { json: j3 } = await fetchJsonWithRetry(
        `https://www.doubao.com/alice/commerce/sale/trade/website_plans/?${commerceQs}`,
        {
          method: 'POST',
          headers: { ...baseHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
        2,
        acc.cookies,
      );
      if (j3.data && Array.isArray(j3.data.sku_list)) {
        planInfo = parseWebsitePlans(j3.data);
      }
    } catch { /* 保持默认 */ }

    // 4) 抖音第三方绑定关系探测（/alice/user/get_account_info）并合并历史曾绑记录
    let accountInfoForDouyin = null;
    try {
      await jitter(250, 600);
      const { json: j4 } = await fetchJsonWithRetry(
        `https://www.doubao.com/alice/user/get_account_info?${commerceQs}`,
        {
          method: 'POST',
          headers: { ...baseHeaders, 'Content-Type': 'application/json' },
          body: '{}',
        },
        1,
        acc.cookies,
      );
      if (j4?.code === 0 && j4?.data) {
        accountInfoForDouyin = j4.data;
      }
    } catch { /* 保持已有 */ }

    const prevRaw = this.profiles[String(acc.id)] || {};
    const parsedDy = extractDouyinConnect(passportDataForDouyin, accountInfoForDouyin);
    const dyHistory = mergeDouyinHistory(
      prevRaw,
      parsedDy.detected
        ? { douyinBound: parsedDy.douyinBound, douyinScreenName: parsedDy.douyinScreenName }
        : {},
    );

    const profile = {
      ...dyHistory,
      sessionOk,
      infoError,
      doubaoMobile,
      doubaoRegisteredAt,
      accountKind, // 'doubao'（原生豆包号） | 'lark'（飞书号） | 'unknown'
      isVip,
      canSeedance25: isVip,
      tierName,
      skuKey,
      expiresAt,
      agreementPriceYuan,
      stdMonthlyYuan: planInfo.stdMonthlyYuan,
      lowestPriceYuan: planInfo.lowestPriceYuan,
      lowestLabel: planInfo.lowestLabel,
      hasDiscount: !isVip && planInfo.hasDiscount,
      discountLabel: isVip ? `${tierName}（支持 2.5）` : planInfo.discountLabel,
      checkedAt: Date.now(),
    };

    const prev = this.getProfile(acc.id);
    await this.setProfile(acc.id, profile);
    if (this.accountStore && JSON.stringify(acc.cookies || {}) !== cookiesSnap) {
      if (typeof this.accountStore.patchCookiesOnly === 'function') {
        await this.accountStore.patchCookiesOnly(acc, acc.cookies, { persistDisk: true }).catch(() => {});
      } else {
        await this.accountStore.saveOne(acc).catch(() => {});
      }
    }
    const enriched = enrichProfile(profile);
    // 池迁移日志：2.0 Fast 池充值开通付费会员 → 自动进入 2.5 池；会员到期 → 自动迁回 2.0 Fast 池
    if (!prev?.canSeedance25 && enriched.canSeedance25) {
      this.log(
        `[池迁移] ${acc.name || acc.id} 检测到开通付费会员（${enriched.tierName}，到期 ${enriched.expiresAtText || '-'}，${enriched.vipRemainingText}）→ 自动迁入 Seedance 2.5 池`,
      );
    } else if (prev?.canSeedance25 && !enriched.canSeedance25) {
      this.log(`[池迁移] ${acc.name || acc.id} 付费会员已失效/到期 → 自动迁回 Seedance 2.0 Fast 池`);
    }
    return enriched;
    });
  }

  /**
   * 轻量会员状态自动同步（默认每 30 分钟一次）：
   * 仅调 /subscription/quota/summary/，让 2.0 Fast 池新充值的号自动进入 2.5 池，
   * 已到期的 2.5 号自动落回 2.0 Fast 池。
   */
  async syncMembershipOne(acc) {
    return this.#runSerial('membership_sync', async () => {
    if (!acc || acc.disabled || !acc.cookies || !acc.cookies.sessionid) return null;
    if (this.clusterManager && !this.clusterManager.isAccountOwnedBySelf(acc)) return null;
    const prev = this.getProfile(acc.id);
    if (!prev) return this.inspectAccount(acc);
    const ck = cookieHeader(acc.cookies);
    const cookiesSnap = JSON.stringify(acc.cookies || {});
    const baseHeaders = buildDoubaoHeaders({ cookie: ck, contentType: 'application/json' });
    const { status, json: j2 } = await fetchJsonWithRetry(
      `https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/?${buildCommerceQs(acc.cookies)}`,
      { method: 'POST', headers: baseHeaders, body: JSON.stringify({ product_line: 'membership' }) },
      1,
      acc.cookies,
    );
    if (status === 429 || status === 403 || status >= 500) {
      throw new Error(`会员状态接口受限 HTTP ${status}`);
    }
    const errText = String(j2?.message || j2?.msg || j2?.data?.description || '');
    if (j2 && !j2.data && /2156|710022004|710022002|频繁|限流|风控/.test(errText)) {
      throw new Error(`会员状态接口触发限流：${errText}`);
    }
    const d2 = j2.data || {};
    const cur = d2.current_subscription || {};
    const mem = d2.member_info || {};
    const isVip = isPaidSubscription(cur, mem);
    const tierName = String(cur.display?.short_name || (isVip ? '标准套餐' : '免费体验'));
    const skuKey = String(cur.sku_key || '');
    const expiresAt = Number(cur.end_time || 0);
    const agreementPriceYuan = Number(cur.agreement_price || 0) > 0 ? +(Number(cur.agreement_price) / 100).toFixed(2) : 0;

    const updated = {
      ...this.profiles[String(acc.id)],
      isVip,
      canSeedance25: isVip,
      tierName,
      skuKey,
      expiresAt,
      agreementPriceYuan,
      hasDiscount: !isVip && Boolean(prev.hasDiscount),
      discountLabel: isVip ? `${tierName}（支持 2.5）` : (prev.hasDiscount ? `特惠 ¥${prev.lowestPriceYuan}（原¥${prev.stdMonthlyYuan || 68}）` : `原价 ¥${prev.stdMonthlyYuan || 68}`),
      checkedAt: Date.now(),
    };
    await this.setProfile(acc.id, updated);
    if (this.accountStore && JSON.stringify(acc.cookies || {}) !== cookiesSnap && typeof this.accountStore.patchCookiesOnly === 'function') {
      await this.accountStore.patchCookiesOnly(acc, acc.cookies, { persistDisk: true }).catch(() => {});
    }
    const enriched = enrichProfile(updated);
    if (!prev.canSeedance25 && enriched.canSeedance25) {
      this.log(
        `[池迁移] ${acc.name || acc.id} 充值会员生效（${enriched.tierName}，到期 ${enriched.expiresAtText}，${enriched.vipRemainingText}）→ 自动进入 Seedance 2.5 池`,
      );
    } else if (prev.canSeedance25 && !enriched.canSeedance25) {
      this.log(`[池迁移] ${acc.name || acc.id} 会员已到期 → 自动迁回 Seedance 2.0 Fast 池`);
    }
    return enriched;
    });
  }

  /** 启动 30 分钟周期的会员状态轻量同步（拟人化严格串行 + 随机 2~5s 错峰，仅扫描本机绑定号）。 */
  /** 启动 6 小时周期的会员状态轻量同步（按单号加锁防止占死串行通道 + 5h TTL 跳扫 + 连续限流熔断）。 */
  startMembershipSync({ accountStore, clusterManager = null, isVideoBusy = null, intervalMs = 6 * 60 * 60 * 1000 } = {}) {
    if (accountStore) this.accountStore = accountStore;
    if (clusterManager) this.clusterManager = clusterManager;
    if (this.memberSyncTimer) clearInterval(this.memberSyncTimer);
    const FRESH_TTL_MS = 5 * 60 * 60 * 1000; // 5 小时内刚同步过则跳过，大幅削减单 IP 每日直连请求频次
    const MAX_CONSECUTIVE_FAILS = 3;
    const runSync = async () => {
      if (this.sweeping || !accountStore) return;
      if (clusterManager && !clusterManager.isEnabled()) return;
      if (typeof isVideoBusy === 'function' && isVideoBusy()) return;
      const now = Date.now();
      const list = (accountStore.accounts || []).filter((a) => {
        if (!a || a.invalid || a.disabled || !a.cookies?.sessionid) return false;
        if (clusterManager && !clusterManager.isAccountOwnedBySelf(a)) return false;
        if (a.createdAt && (now - Number(a.createdAt)) < 95 * 60_000) return false;
        const prev = this.getProfile(a.id);
        if (prev && Number(prev.checkedAt || 0) > 0 && (now - Number(prev.checkedAt)) < FRESH_TTL_MS) {
          return false;
        }
        return true;
      });
      if (!list.length) return;
      const minMs = Math.max(3, Number(clusterManager?.config?.inspectDelayMinSec) || 4) * 1000;
      const maxMs = Math.max(minMs, Number(clusterManager?.config?.inspectDelayMaxSec || 9) * 1000);
      let consecutiveFails = 0;
      for (let i = 0; i < list.length; i += 1) {
        if (clusterManager && !clusterManager.isEnabled()) break;
        if (typeof isVideoBusy === 'function' && isVideoBusy()) {
          this.log('[会员同步] 检测到本机视频并发高峰，自动暂停后台同步让路');
          break;
        }
        try {
          // 仅按单号持有串行锁，允许远程指令 / 风控复检 / 养号在两号之间正常插队，绝不锁死 20+ 分钟
          await this.#runSerial('membership_sync_one', async () => {
            if (clusterManager && clusterManager.paceOutboundRequest) {
              await clusterManager.paceOutboundRequest(1500);
            }
            await this.syncMembershipOne(list[i]);
          });
          consecutiveFails = 0;
        } catch (err) {
          consecutiveFails += 1;
          if (consecutiveFails >= MAX_CONSECUTIVE_FAILS) {
            this.log(`[会员同步] 连续失败 ${consecutiveFails} 次（${err?.message || '限流/异常'}），触发本轮熔断保护`);
            break;
          }
        }
        if (i < list.length - 1) {
          await new Promise((r) => setTimeout(r, minMs + Math.floor(Math.random() * (maxMs - minMs + 1))));
        }
      }
    };
    this.memberSyncTimer = setInterval(runSync, Math.max(60 * 60 * 1000, intervalMs));
    if (typeof this.memberSyncTimer.unref === 'function') this.memberSyncTimer.unref();
  }

  /** 批量检测（拟人化严格串行并发=1 + 单轮个数上限 + TTL 跳扫 + 连续限流熔断，避免同一 IP 突发请求）。 */
  async inspectBatch(
    accounts,
    {
      onlyUnchecked = false,
      minAgeMs = 0,
      maxPerRound = 0,
      minDelayMs = 2500,
      maxDelayMs = 6000,
      maxConsecutiveFails = 3,
      shouldYield = null,
    } = {},
  ) {
    const now = Date.now();
    let valid = (Array.isArray(accounts) ? accounts : []).filter((a) => {
      if (!a || a.invalid || a.disabled || !a.cookies || !a.cookies.sessionid) return false;
      const prev = this.profiles[String(a.id)];
      if (onlyUnchecked && prev) return false;
      if (minAgeMs > 0 && prev && Number(prev.checkedAt || 0) > 0 && (now - Number(prev.checkedAt)) < minAgeMs) return false;
      return true;
    });
    valid.sort((a, b) => {
      const pa = Number(this.profiles[String(a.id)]?.checkedAt || 0);
      const pb = Number(this.profiles[String(b.id)]?.checkedAt || 0);
      return pa - pb;
    });
    if (maxPerRound > 0 && valid.length > maxPerRound) {
      valid = valid.slice(0, maxPerRound);
    }
    const results = [];
    let consecutiveFails = 0;
    for (let i = 0; i < valid.length; i += 1) {
      if (typeof shouldYield === 'function' && shouldYield()) {
        this.log('[账号巡检] 检测到本机视频并发高峰，自动中断后台巡检让路');
        break;
      }
      const acc = valid[i];
      try {
        const profile = await this.#runSerial('inspect_one', () => this.inspectAccount(acc));
        results.push({ id: acc.id, name: acc.name || acc.id, ok: true, profile });
        consecutiveFails = 0;
      } catch (e) {
        consecutiveFails += 1;
        results.push({ id: acc.id, name: acc.name || acc.id, ok: false, error: e.message });
        if (maxConsecutiveFails > 0 && consecutiveFails >= maxConsecutiveFails) {
          this.log(`[账号巡检] 连续失败 ${consecutiveFails} 次（${e.message}），触发本轮熔断止损`);
          break;
        }
      }
      if (i < valid.length - 1 && maxDelayMs > 0) {
        await new Promise((r) => setTimeout(r, minDelayMs + Math.floor(Math.random() * (maxDelayMs - minDelayMs + 1))));
      }
    }
    const summary = {
      total: results.length,
      doubaoCount: results.filter((r) => r.profile?.accountKind === 'doubao').length,
      larkCount: results.filter((r) => r.profile?.accountKind === 'lark').length,
      vipCount: results.filter((r) => r.profile?.isVip).length,
      discountCount: results.filter((r) => r.profile?.hasDiscount).length,
      failedCount: results.filter((r) => !r.ok).length,
    };
    return { summary, results };
  }

  /** 获取当前池内所有特惠降价账号（价格 < ¥68 且未开通会员）。 */
  getDiscountAccounts(accounts = []) {
    const out = [];
    for (const acc of accounts) {
      if (!acc || acc.invalid || acc.disabled) continue;
      const p = this.getProfile(acc.id);
      if (p && p.hasDiscount && !p.isVip) {
        out.push({
          id: acc.id,
          name: acc.name || acc.id,
          phone: acc.phone || '',
          doubaoMobile: p.doubaoMobile || '',
          accountKind: p.accountKind || 'unknown',
          lowestPriceYuan: p.lowestPriceYuan,
          stdMonthlyYuan: p.stdMonthlyYuan || 68,
          lowestLabel: p.lowestLabel || '连续包月',
          discountLabel: p.discountLabel,
          checkedAt: p.checkedAt || 0,
        });
      }
    }
    return out.sort((a, b) => (a.lowestPriceYuan || 999) - (b.lowestPriceYuan || 999));
  }

  /** 获取即将到期的会员账号（默认 3 天内）。 */
  getExpiringVipAccounts(accounts = [], days = 3) {
    const out = [];
    for (const acc of accounts) {
      if (!acc || acc.invalid || acc.disabled) continue;
      const p = this.getProfile(acc.id);
      if (p && p.isVip && p.vipDaysLeft !== null && p.vipDaysLeft <= days) {
        out.push({
          id: acc.id,
          name: acc.name || acc.id,
          phone: acc.phone || '',
          tierName: p.tierName,
          expiresAt: p.expiresAt,
          vipDaysLeft: p.vipDaysLeft,
        });
      }
    }
    return out.sort((a, b) => (a.vipDaysLeft || 99) - (b.vipDaysLeft || 99));
  }

  /** 启动定时特惠巡检（严格串行 + 仅扫描本机绑定号 + 节点未启用时静默）。 */
  startDailySweep({ accountStore, clusterManager = null, isVideoBusy = null, intervalMs = 12 * 3600 * 1000 } = {}) {
    if (accountStore) this.accountStore = accountStore;
    if (clusterManager) this.clusterManager = clusterManager;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.initSweepTimer) clearTimeout(this.initSweepTimer);
    const runSweep = async (onlyUnchecked) => {
      if (this.sweeping || !accountStore) return;
      if (clusterManager && !clusterManager.isEnabled()) return;
      if (typeof isVideoBusy === 'function' && isVideoBusy()) return;
      const nowTs = Date.now();
      const list = (accountStore.accounts || []).filter(
        (a) => !a.disabled
          && (!clusterManager || clusterManager.isAccountOwnedBySelf(a))
          && (!a.createdAt || (nowTs - Number(a.createdAt)) >= 95 * 60_000),
      );
      if (!list.length) return;
      this.sweeping = true;
      try {
        if (clusterManager && clusterManager.paceOutboundRequest) {
          await clusterManager.paceOutboundRequest(2000);
        }
        const minDelayMs = Math.max(8, Number(clusterManager?.config?.inspectDelayMinSec) || 10) * 1000;
        const maxDelayMs = Math.max(minDelayMs, Number(clusterManager?.config?.inspectDelayMaxSec || 18) * 1000);
        const minAgeMs = onlyUnchecked ? 0 : 12 * 3600 * 1000;
        const { summary } = await this.inspectBatch(list, {
          onlyUnchecked,
          minAgeMs,
          maxPerRound: 8,
          minDelayMs,
          maxDelayMs,
          maxConsecutiveFails: 3,
          shouldYield: isVideoBusy,
        });
        if (summary.total > 0) {
          this.lastSweepAt = Date.now();
          this.lastSweepSummary = summary;
          this.log(
            `[特惠巡检] 完成（${onlyUnchecked ? '补检新号' : '定时全扫'}）：共 ${summary.total}，原生 ${summary.doubaoCount}，飞书 ${summary.larkCount}，会员 ${summary.vipCount}，特惠 ${summary.discountCount}`,
          );
        }
      } catch (e) {
        this.log(`[特惠巡检] 异常：${e.message}`);
      } finally {
        this.sweeping = false;
      }
    };
    // 与 T+90s 保活巡检错开到 T+180s 启动，并按每 2 小时最多小步巡检 8 个过期缓存号平摊全天负载（杜绝 77 号同轮 231 请求突发）
    this.initSweepTimer = setTimeout(() => runSweep(true), 180_000);
    if (typeof this.initSweepTimer.unref === 'function') this.initSweepTimer.unref();
    const effectiveIntervalMs = Math.min(2 * 3600 * 1000, Math.max(30 * 60 * 1000, intervalMs));
    this.sweepTimer = setInterval(() => runSweep(false), effectiveIntervalMs);
    if (typeof this.sweepTimer.unref === 'function') this.sweepTimer.unref();
  }

  getSweepStatus() {
    return {
      sweeping: this.sweeping,
      lastSweepAt: this.lastSweepAt,
      lastSweepSummary: this.lastSweepSummary,
    };
  }
}

module.exports = { AccountInspector, parseWebsitePlans, enrichProfile, STD_MONTHLY_NORMAL_FEN };
