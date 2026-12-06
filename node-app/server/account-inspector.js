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

const SETTINGS_KEY = 'account_profiles';
const STD_MONTHLY_NORMAL_FEN = 6800; // 标准版连续包月正常原价 ¥68.00
const COMMERCE_QS = 'version_code=20800&language=zh&device_platform=web&doubao_device_platform=web&aid=497858&os=windows&real_aid=497858';

function cookieHeader(cookies) {
  const obj = cookies && typeof cookies === 'object' ? cookies : {};
  const parts = [];
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'device_id' || k === 'web_id' || k === 'fp') continue;
    if (v === null || v === undefined) continue;
    const val = typeof v === 'object' ? (v.value ?? '') : String(v);
    if (val !== '') parts.push(`${k}=${val}`);
  }
  return parts.join('; ');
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

async function fetchJsonWithRetry(url, options = {}, retries = 2) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(15_000),
      });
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

function enrichProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const now = Date.now();
  const expiresAt = Number(raw.expiresAt || 0);
  let isVip = Boolean(raw.isVip);
  let canSeedance25 = Boolean(raw.canSeedance25);
  let tierName = raw.tierName || '免费体验';
  let discountLabel = raw.discountLabel || '原价 ¥68';
  let vipDaysLeft = null;
  let vipExpiringSoon = false;
  let vipExpired = false;

  if (isVip && expiresAt > 0) {
    if (expiresAt <= now) {
      // 套餐已过到期时间：自动降级出 Seedance 2.5 会员池
      isVip = false;
      canSeedance25 = false;
      vipExpired = true;
      tierName = '会员已过期';
      discountLabel = '会员已过期';
      vipDaysLeft = 0;
    } else {
      vipDaysLeft = Math.max(1, Math.ceil((expiresAt - now) / 86_400_000));
      vipExpiringSoon = vipDaysLeft <= 3;
    }
  }
  return {
    ...raw,
    isVip,
    canSeedance25,
    tierName,
    discountLabel,
    vipDaysLeft,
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
        const saved = await this.db.getSetting(SETTINGS_KEY, {});
        if (saved && typeof saved === 'object') this.profiles = { ...saved };
      } catch (e) {
        this.log(`[账号画像] 读取缓存失败：${e.message}`);
      }
    }
    this.loaded = true;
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
      await this.db.setSetting(SETTINGS_KEY, this.profiles).catch(() => {});
    }
    return profile;
  }

  /**
   * 检测单个账号：
   *   1) /passport/account/info/v2/ → doubaoMobile & accountKind (doubao | lark)
   *   2) /alice/commerce/sale/subscription/quota/summary/ → isVip / tierName / expiresAt / canSeedance25
   *   3) /alice/commerce/sale/trade/website_plans/ → lowestPriceYuan / hasDiscount
   */
  async inspectAccount(acc) {
    if (!acc || !acc.cookies || !Object.keys(acc.cookies).length) {
      throw new Error('账号缺少 Cookie，无法检测');
    }
    const ck = cookieHeader(acc.cookies);
    const baseHeaders = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
      Origin: 'https://www.doubao.com',
      Referer: 'https://www.doubao.com/',
      Cookie: ck,
    };

    // 1) 账号信息：看 data.mobile 区分原生豆包号 vs 飞书号（网络抖动自动重试 2 次）
    let doubaoMobile = '';
    let accountKind = 'unknown';
    let sessionOk = false;
    let infoError = '';
    try {
      const { status, json: j1 } = await fetchJsonWithRetry(
        'https://www.doubao.com/passport/account/info/v2/?aid=497858&account_sdk_source=web&language=zh',
        { headers: baseHeaders },
        2,
      );
      const d1 = j1.data || {};
      const uid = String(d1.user_id_str || d1.user_id || '');
      if (j1.message === 'success' && uid) {
        sessionOk = true;
        doubaoMobile = String(d1.mobile || '').trim();
        accountKind = doubaoMobile ? 'doubao' : 'lark';
      } else {
        infoError = j1.data?.description || j1.message || `HTTP ${status}`;
      }
    } catch (e) {
      infoError = e.message;
    }

    // 2) 当前会员状态（是否已开通付费套餐，能否跑 Seedance 2.5；排除免费体验套餐）
    let isVip = false;
    let tierName = '免费体验';
    let skuKey = '';
    let expiresAt = 0;
    let agreementPriceYuan = 0;
    try {
      const { json: j2 } = await fetchJsonWithRetry(
        `https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/?${COMMERCE_QS}`,
        {
          method: 'POST',
          headers: { ...baseHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ product_line: 'membership' }),
        },
        2,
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
      const { json: j3 } = await fetchJsonWithRetry(
        `https://www.doubao.com/alice/commerce/sale/trade/website_plans/?${COMMERCE_QS}`,
        {
          method: 'POST',
          headers: { ...baseHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
        2,
      );
      if (j3.data && Array.isArray(j3.data.sku_list)) {
        planInfo = parseWebsitePlans(j3.data);
      }
    } catch { /* 保持默认 */ }

    const profile = {
      sessionOk,
      infoError,
      doubaoMobile,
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

    await this.setProfile(acc.id, profile);
    return enrichProfile(profile);
  }

  /** 批量检测（低并发防风控），支持仅检测未检测过的账号。 */
  async inspectBatch(accounts, { concurrency = 2, onlyUnchecked = false } = {}) {
    const valid = (Array.isArray(accounts) ? accounts : []).filter(
      (a) => a && !a.invalid && a.cookies && a.cookies.sessionid
        && (!onlyUnchecked || !this.profiles[String(a.id)]),
    );
    const results = [];
    for (let i = 0; i < valid.length; i += concurrency) {
      const chunk = valid.slice(i, i + concurrency);
      const part = await Promise.all(
        chunk.map(async (acc) => {
          try {
            const profile = await this.inspectAccount(acc);
            return { id: acc.id, name: acc.name || acc.id, ok: true, profile };
          } catch (e) {
            return { id: acc.id, name: acc.name || acc.id, ok: false, error: e.message };
          }
        }),
      );
      results.push(...part);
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
      if (!acc || acc.invalid) continue;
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
      if (!acc || acc.invalid) continue;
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

  /** 启动定时特惠巡检（启动 90s 后先补检未检测账号，之后每 12 小时全池轻扫一次）。 */
  startDailySweep({ accountStore, intervalMs = 12 * 3600 * 1000 } = {}) {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.initSweepTimer) clearTimeout(this.initSweepTimer);
    const runSweep = async (onlyUnchecked) => {
      if (this.sweeping || !accountStore) return;
      const list = accountStore.accounts || [];
      if (!list.length) return;
      this.sweeping = true;
      try {
        const { summary } = await this.inspectBatch(list, { concurrency: 2, onlyUnchecked });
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
    this.initSweepTimer = setTimeout(() => runSweep(true), 90_000);
    if (typeof this.initSweepTimer.unref === 'function') this.initSweepTimer.unref();
    this.sweepTimer = setInterval(() => runSweep(false), Math.max(30 * 60 * 1000, intervalMs));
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
