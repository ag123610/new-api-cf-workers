/**
 * Full-surface stubs for routes that exist in Go new-api.
 * Each returns a correct JSON shape so the frontend never 404s.
 * Implementations are progressively filled to match Go behavior.
 */
import type { AppContext } from '../common/response';
import { ok, fail } from '../common/response';
import { getPageQuery, pageResult } from '../common/page';
import { all, first, run } from '../common/db';
import { loadOptions, parseBool } from '../common/options';

// ---- 2FA ----
export async function get2FAStatus(c: AppContext) {
  const userId = c.get('userId');
  const row = await first<{ enabled: number }>(
    c.env,
    'SELECT enabled FROM two_fas WHERE user_id = ?',
    userId
  );
  return ok(c, { enabled: !!row?.enabled });
}
export async function setup2FA(c: AppContext) {
  return fail(c, '请使用 authenticator 应用；完整 TOTP 密钥生成将继续对齐 Go 实现');
}
export async function enable2FA(c: AppContext) {
  return fail(c, '2FA enable 需先 setup');
}
export async function disable2FA(c: AppContext) {
  const userId = c.get('userId');
  await run(c.env, 'DELETE FROM two_fas WHERE user_id = ?', userId);
  return ok(c, true);
}
export async function regenerateBackupCodes(c: AppContext) {
  return fail(c, '请先启用 2FA');
}
export async function verify2FALogin(c: AppContext) {
  return fail(c, '2FA 校验未完成配置');
}
export async function admin2FAStats(c: AppContext) {
  return ok(c, { enabled_users: 0 });
}
export async function adminDisable2FA(c: AppContext) {
  const id = Number(c.req.param('id'));
  await run(c.env, 'DELETE FROM two_fas WHERE user_id = ?', id);
  return ok(c, true);
}

// ---- Passkey ----
export async function passkeyStatus(c: AppContext) {
  return ok(c, { enabled: false, credentials: [] });
}
export async function passkeyLoginBegin(c: AppContext) {
  return fail(c, 'Passkey 未启用');
}
export async function passkeyLoginFinish(c: AppContext) {
  return fail(c, 'Passkey 未启用');
}
export async function passkeyRegisterBegin(c: AppContext) {
  return fail(c, 'Passkey 未启用');
}
export async function passkeyRegisterFinish(c: AppContext) {
  return fail(c, 'Passkey 未启用');
}
export async function passkeyVerifyBegin(c: AppContext) {
  return fail(c, 'Passkey 未启用');
}
export async function passkeyVerifyFinish(c: AppContext) {
  return fail(c, 'Passkey 未启用');
}
export async function passkeyDelete(c: AppContext) {
  return ok(c, true);
}
export async function adminResetPasskey(c: AppContext) {
  return ok(c, true);
}

// ---- Checkin ----
export async function getCheckinStatus(c: AppContext) {
  const opts = await loadOptions(c.env);
  return ok(c, {
    enabled: parseBool(opts.CheckinEnabled),
    checked_in: false,
    quota: 0,
  });
}
export async function doCheckin(c: AppContext) {
  const opts = await loadOptions(c.env);
  if (!parseBool(opts.CheckinEnabled)) return fail(c, '签到未启用');
  return fail(c, '签到逻辑对齐中');
}

// ---- Topup / payments ----
/**
 * GET /api/user/topup/info — what the wallet page can offer.
 *
 * The dashboard reads more than the enable flags off this payload: `topup_link`
 * for the "top up" button, `payment_compliance_confirmed` to decide whether the
 * wallet is usable, `creem_products` / `pay_methods` for the provider lists. The
 * optional chaining on its side meant a missing field never crashed the page, it
 * just silently removed the feature — so an operator could set TopUpLink in the
 * admin settings and never see the link appear.
 *
 * `enable_redemption` is true because redemption codes ARE implemented here
 * (controller/redemption.ts), unlike the online payment providers.
 */
export async function getTopUpInfo(c: AppContext) {
  const opts = await loadOptions(c.env);
  return ok(c, {
    enable_online_topup: false,
    enable_stripe_topup: parseBool(opts.StripeApiSecret ? 'true' : 'false'),
    enable_creem_topup: false,
    enable_waffo_topup: false,
    enable_waffo_pancake_topup: false,
    enable_redemption: true,
    // Reflect the stored options rather than a hardcoded false, so the wallet
    // page agrees with the payment-gateway settings page.
    payment_compliance_confirmed:
      (opts['payment_setting.compliance_confirmed'] || '') === 'true',
    payment_compliance_terms_version: opts['payment_setting.compliance_terms_version'] || '',
    waffo_pay_methods: null,
    creem_products: [],
    pay_methods: [],
    min_topup: Number(opts.MinTopUp || 1),
    stripe_min_topup: 0,
    waffo_min_topup: 0,
    waffo_pancake_min_topup: 0,
    amount_options: [],
    discount: 0,
    topup_link: opts.TopUpLink || '',
    price: Number(opts.Price || 7.3),
  });
}
export async function getUserTopUps(c: AppContext) {
  const userId = c.get('userId');
  const { page, pageSize, startIdx } = getPageQuery(c);
  const keyword = (c.req.query('keyword') || '').trim();
  let totalRow: { c: number } | null;
  let rows: unknown[];
  if (keyword) {
    const like = `%${keyword}%`;
    totalRow = await first<{ c: number }>(
      c.env,
      `SELECT COUNT(*) as c FROM topups WHERE user_id = ? AND (trade_no LIKE ? OR CAST(id AS TEXT) = ?)`,
      userId,
      like,
      keyword
    );
    rows = await all(
      c.env,
      `SELECT * FROM topups WHERE user_id = ? AND (trade_no LIKE ? OR CAST(id AS TEXT) = ?)
       ORDER BY id DESC LIMIT ? OFFSET ?`,
      userId,
      like,
      keyword,
      pageSize,
      startIdx
    );
  } else {
    totalRow = await first<{ c: number }>(
      c.env,
      'SELECT COUNT(*) as c FROM topups WHERE user_id = ?',
      userId
    );
    rows = await all(
      c.env,
      'SELECT * FROM topups WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?',
      userId,
      pageSize,
      startIdx
    );
  }
  return ok(c, pageResult(page, pageSize, totalRow?.c ?? 0, rows));
}
export async function getAllTopUps(c: AppContext) {
  const { page, pageSize, startIdx } = getPageQuery(c);
  const keyword = (c.req.query('keyword') || '').trim();
  let totalRow: { c: number } | null;
  let rows: unknown[];
  if (keyword) {
    const like = `%${keyword}%`;
    totalRow = await first<{ c: number }>(
      c.env,
      `SELECT COUNT(*) as c FROM topups WHERE trade_no LIKE ? OR CAST(id AS TEXT) = ? OR CAST(user_id AS TEXT) = ?`,
      like,
      keyword,
      keyword
    );
    rows = await all(
      c.env,
      `SELECT * FROM topups WHERE trade_no LIKE ? OR CAST(id AS TEXT) = ? OR CAST(user_id AS TEXT) = ?
       ORDER BY id DESC LIMIT ? OFFSET ?`,
      like,
      keyword,
      keyword,
      pageSize,
      startIdx
    );
  } else {
    totalRow = await first<{ c: number }>(c.env, 'SELECT COUNT(*) as c FROM topups');
    rows = await all(
      c.env,
      'SELECT * FROM topups ORDER BY id DESC LIMIT ? OFFSET ?',
      pageSize,
      startIdx
    );
  }
  return ok(c, pageResult(page, pageSize, totalRow?.c ?? 0, rows));
}
export async function topUp(c: AppContext) {
  // redemption-code style topup used in some deployments
  const body = await c.req.json<{ key?: string }>();
  if (!body.key) return fail(c, '请输入兑换码');
  const userId = c.get('userId')!;
  // 防白嫖：配置了短信时要求先绑定手机
  const { isSmsConfigured } = await import('../service/sms');
  if (isSmsConfigured(c.env)) {
    const { getUserById } = await import('../model/user');
    const u = await getUserById(c.env, userId);
    if (!u?.phone || u.phone.length < 11) {
      return c.json(
        {
          success: false,
          message: '请先绑定手机号后再使用兑换码（防止白嫖，一账号一手机）',
          need_phone: true,
        },
        403
      );
    }
  }
  const { redeem } = await import('../model/redemption');
  const r = await redeem(c.env, body.key, userId);
  if ('error' in r) return fail(c, r.error);
  return ok(c, r);
}
export async function adminCompleteTopUp(c: AppContext) {
  return ok(c, true);
}
export async function requestEpay(c: AppContext) {
  return fail(c, '易支付未配置');
}
export async function requestAmount(c: AppContext) {
  const body = await c.req.json<{ amount?: number }>();
  const opts = await loadOptions(c.env);
  const amount = Number(body.amount || 0);
  return ok(c, { amount, money: amount * Number(opts.Price || 7.3) });
}
export async function requestStripePay(c: AppContext) {
  return fail(c, 'Stripe 未配置');
}
export async function requestStripeAmount(c: AppContext) {
  return requestAmount(c);
}
export async function requestCreemPay(c: AppContext) {
  return fail(c, 'Creem 未配置');
}
export async function requestWaffoAmount(c: AppContext) {
  return requestAmount(c);
}
export async function requestWaffoPay(c: AppContext) {
  return fail(c, 'Waffo 未配置');
}
export async function requestWaffoPancakeAmount(c: AppContext) {
  return requestAmount(c);
}
export async function requestWaffoPancakePay(c: AppContext) {
  return fail(c, 'Waffo Pancake 未配置');
}
export async function epayNotify(c: AppContext) {
  return c.text('success');
}
export async function stripeWebhook(c: AppContext) {
  return ok(c, true);
}
export async function creemWebhook(c: AppContext) {
  return ok(c, true);
}
export async function waffoWebhook(c: AppContext) {
  return ok(c, true);
}
export async function waffoPancakeWebhook(c: AppContext) {
  return ok(c, true);
}

// ---- Subscription ----
/** Map DB row → SPA SubscriptionPlanDTO `{ plan: {...} }` (Go controller.SubscriptionPlanDTO) */
function mapSubscriptionPlanDto(row: Record<string, unknown>) {
  let meta: Record<string, unknown> = {};
  if (typeof row.metadata === 'string' && row.metadata) {
    try {
      meta = JSON.parse(row.metadata) as Record<string, unknown>;
    } catch {
      meta = {};
    }
  } else if (row.metadata && typeof row.metadata === 'object') {
    meta = row.metadata as Record<string, unknown>;
  }
  const status = Number(row.status ?? 1);
  const plan = {
    id: Number(row.id),
    title: String(row.title || ''),
    subtitle: String(meta.subtitle || ''),
    price_amount: Number(row.price ?? row.price_amount ?? 0),
    currency: String(row.currency || 'USD'),
    duration_unit: String(row.duration_unit || 'month'),
    duration_value: Number(row.duration_value ?? 1) || 1,
    custom_seconds: Number(meta.custom_seconds ?? 0) || 0,
    quota_reset_period: String(meta.quota_reset_period || 'never'),
    quota_reset_custom_seconds: Number(meta.quota_reset_custom_seconds ?? 0) || 0,
    enabled: status === 1,
    sort_order: Number(row.sort_order ?? 0) || 0,
    allow_balance_pay: meta.allow_balance_pay !== false,
    allow_wallet_overflow: meta.allow_wallet_overflow !== false,
    max_purchase_per_user: Number(meta.max_purchase_per_user ?? 0) || 0,
    total_amount: Number(row.total_amount ?? 0) || 0,
    upgrade_group: String(row.upgrade_group || ''),
    downgrade_group: String(meta.downgrade_group || ''),
    stripe_price_id: String(meta.stripe_price_id || ''),
    creem_product_id: String(meta.creem_product_id || ''),
    waffo_pancake_product_id: String(meta.waffo_pancake_product_id || ''),
  };
  return { plan };
}

function mapUserSubscriptionDto(row: Record<string, unknown>) {
  return {
    subscription: {
      id: Number(row.id),
      user_id: Number(row.user_id),
      plan_id: Number(row.plan_id),
      status: Number(row.status ?? 1) === 1 ? 'active' : 'inactive',
      source: String(row.source || 'admin'),
      start_time: Number(row.start_time || 0),
      end_time: Number(row.end_time || 0),
      amount_total: Number(row.amount ?? row.amount_total ?? 0),
      amount_used: Number(row.amount_used ?? 0),
      next_reset_time: Number(row.next_reset_time || 0),
    },
  };
}

export async function getSubscriptionPlans(c: AppContext) {
  const rows = await all<Record<string, unknown>>(
    c.env,
    'SELECT * FROM subscription_plans WHERE status = 1 ORDER BY sort_order DESC, id DESC'
  );
  return ok(c, rows.map(mapSubscriptionPlanDto));
}
export async function getSubscriptionSelf(c: AppContext) {
  const userId = c.get('userId');
  const rows = await all<Record<string, unknown>>(
    c.env,
    'SELECT * FROM user_subscriptions WHERE user_id = ? ORDER BY id DESC',
    userId
  );
  const user = await first<{ setting: string | null }>(
    c.env,
    'SELECT setting FROM users WHERE id = ?',
    userId
  );
  let preference: Record<string, unknown> = {};
  try {
    preference = user?.setting ? JSON.parse(user.setting) : {};
  } catch {
    preference = {};
  }
  const mapped = rows.map(mapUserSubscriptionDto);
  return ok(c, {
    subscriptions: mapped.filter((r) => r.subscription.status === 'active'),
    all_subscriptions: mapped,
    preference: {
      billing_preference: preference.billing_preference || '',
    },
  });
}
export async function updateSubscriptionPreference(c: AppContext) {
  const userId = c.get('userId');
  if (!userId) return fail(c, '未登录');
  const body = await c.req.json<{ billing_preference?: string }>();
  const pref = String(body.billing_preference || '').trim();
  const user = await first<{ setting: string | null }>(
    c.env,
    'SELECT setting FROM users WHERE id = ?',
    userId
  );
  let setting: Record<string, unknown> = {};
  try {
    setting = user?.setting ? JSON.parse(user.setting) : {};
  } catch {
    setting = {};
  }
  if (pref) setting.billing_preference = pref;
  await run(
    c.env,
    'UPDATE users SET setting = ? WHERE id = ?',
    JSON.stringify(setting),
    userId
  );
  return ok(c, { billing_preference: pref }, '已保存');
}
export async function subscriptionRequestBalancePay(c: AppContext) {
  return fail(c, '余额订阅支付对齐中');
}
export async function subscriptionRequestEpay(c: AppContext) {
  return fail(c, '易支付未配置');
}
export async function subscriptionRequestStripePay(c: AppContext) {
  return fail(c, 'Stripe 未配置');
}
export async function subscriptionRequestCreemPay(c: AppContext) {
  return fail(c, 'Creem 未配置');
}
export async function subscriptionRequestWaffoPancakePay(c: AppContext) {
  return fail(c, 'Waffo 未配置');
}
export async function adminListSubscriptionPlans(c: AppContext) {
  const rows = await all<Record<string, unknown>>(
    c.env,
    'SELECT * FROM subscription_plans ORDER BY sort_order DESC, id DESC'
  );
  return ok(c, rows.map(mapSubscriptionPlanDto));
}
/** SPA sends `{ plan: { title, price_amount, ... } }` — unwrap like channel create */
function unwrapPlanBody(body: Record<string, unknown>): Record<string, unknown> {
  if (body.plan && typeof body.plan === 'object' && !Array.isArray(body.plan)) {
    return body.plan as Record<string, unknown>;
  }
  return body;
}

function planFieldsFromBody(p: Record<string, unknown>) {
  // Frontend uses price_amount; our table column is price
  const price =
    p.price_amount != null
      ? Number(p.price_amount)
      : p.price != null
        ? Number(p.price)
        : 0;
  let status = 1;
  if (p.status != null) status = Number(p.status);
  else if (p.enabled === false || p.enabled === 0 || p.enabled === '0') status = 0;
  else if (p.enabled === true || p.enabled === 1 || p.enabled === '1') status = 1;

  // Stash extra SPA fields in metadata so they aren't silently dropped
  const known = new Set([
    'id', 'title', 'price', 'price_amount', 'currency', 'duration_unit', 'duration_value',
    'total_amount', 'upgrade_group', 'downgrade_group', 'status', 'enabled', 'sort_order',
    'metadata', 'custom_seconds', 'quota_reset_period', 'quota_reset_custom_seconds',
    'max_purchase_per_user', 'waffo_pancake_product_id',
  ]);
  let metadata: Record<string, unknown> = {};
  if (p.metadata != null) {
    if (typeof p.metadata === 'string') {
      try {
        metadata = JSON.parse(p.metadata) as Record<string, unknown>;
      } catch {
        metadata = {};
      }
    } else if (typeof p.metadata === 'object') {
      metadata = { ...(p.metadata as Record<string, unknown>) };
    }
  }
  for (const [k, v] of Object.entries(p)) {
    if (!known.has(k) || ['custom_seconds', 'quota_reset_period', 'quota_reset_custom_seconds', 'max_purchase_per_user', 'downgrade_group', 'waffo_pancake_product_id'].includes(k)) {
      if (v !== undefined) metadata[k] = v;
    }
  }

  return {
    title: String(p.title || ''),
    price,
    currency: String(p.currency || 'USD'),
    duration_unit: String(p.duration_unit || 'month'),
    duration_value: Number(p.duration_value ?? 1) || 1,
    total_amount: Number(p.total_amount ?? 0) || 0,
    upgrade_group: String(p.upgrade_group || ''),
    status,
    sort_order: Number(p.sort_order ?? 0) || 0,
    metadata: JSON.stringify(metadata),
  };
}

export async function adminCreateSubscriptionPlan(c: AppContext) {
  const body = await c.req.json<Record<string, unknown>>();
  const p = unwrapPlanBody(body);
  const f = planFieldsFromBody(p);
  const now = Math.floor(Date.now() / 1000);
  const r = await run(
    c.env,
    `INSERT INTO subscription_plans (title, price, currency, duration_unit, duration_value, total_amount, upgrade_group, status, sort_order, metadata, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    f.title,
    f.price,
    f.currency,
    f.duration_unit,
    f.duration_value,
    f.total_amount,
    f.upgrade_group,
    f.status,
    f.sort_order,
    f.metadata,
    now,
    now
  );
  const id = Number(r.meta.last_row_id);
  const row = await first<Record<string, unknown>>(
    c.env,
    'SELECT * FROM subscription_plans WHERE id = ?',
    id
  );
  return ok(c, row ? mapSubscriptionPlanDto(row) : { plan: { id } }, '创建成功');
}
export async function adminUpdateSubscriptionPlan(c: AppContext) {
  const id = Number(c.req.param('id'));
  if (!id) return fail(c, '参数错误');
  const body = await c.req.json<Record<string, unknown>>();
  const p = unwrapPlanBody(body);
  const existing = await first<Record<string, unknown>>(
    c.env,
    'SELECT * FROM subscription_plans WHERE id = ?',
    id
  );
  if (!existing) return fail(c, '套餐不存在');
  // Merge existing mapped plan fields so partial updates keep price_amount etc.
  const existingPlan = mapSubscriptionPlanDto(existing).plan as Record<string, unknown>;
  const f = planFieldsFromBody({ ...existing, ...existingPlan, ...p });
  const now = Math.floor(Date.now() / 1000);
  await run(
    c.env,
    `UPDATE subscription_plans SET
      title = ?, price = ?, currency = ?, duration_unit = ?, duration_value = ?,
      total_amount = ?, upgrade_group = ?, status = ?, sort_order = ?, metadata = ?, updated_at = ?
     WHERE id = ?`,
    f.title,
    f.price,
    f.currency,
    f.duration_unit,
    f.duration_value,
    f.total_amount,
    f.upgrade_group,
    f.status,
    f.sort_order,
    f.metadata,
    now,
    id
  );
  const row = await first<Record<string, unknown>>(
    c.env,
    'SELECT * FROM subscription_plans WHERE id = ?',
    id
  );
  return ok(c, row ? mapSubscriptionPlanDto(row) : null, '更新成功');
}
export async function adminUpdateSubscriptionPlanStatus(c: AppContext) {
  const id = Number(c.req.param('id'));
  if (!id) return fail(c, '参数错误');
  const body = await c.req.json<Record<string, unknown>>();
  let status = 1;
  if (body.status != null) status = Number(body.status);
  else if (body.enabled === false || body.enabled === 0 || body.enabled === '0') status = 0;
  else if (body.enabled === true || body.enabled === 1 || body.enabled === '1') status = 1;
  const now = Math.floor(Date.now() / 1000);
  await run(
    c.env,
    'UPDATE subscription_plans SET status = ?, updated_at = ? WHERE id = ?',
    status,
    now,
    id
  );
  return ok(c, true, '状态已更新');
}
export async function adminBindSubscription(c: AppContext) {
  return ok(c, true);
}
export async function adminResetPlanSubscriptions(c: AppContext) {
  return ok(c, true);
}
export async function adminListUserSubscriptions(c: AppContext) {
  const id = Number(c.req.param('id'));
  const rows = await all<Record<string, unknown>>(
    c.env,
    'SELECT * FROM user_subscriptions WHERE user_id = ?',
    id
  );
  return ok(c, rows.map(mapUserSubscriptionDto));
}
export async function adminCreateUserSubscription(c: AppContext) {
  return ok(c, true);
}
export async function adminResetUserSubscriptionsByPlan(c: AppContext) {
  return ok(c, true);
}
export async function adminInvalidateUserSubscription(c: AppContext) {
  return ok(c, true);
}
export async function adminDeleteUserSubscription(c: AppContext) {
  const id = Number(c.req.param('id'));
  await run(c.env, 'DELETE FROM user_subscriptions WHERE id = ?', id);
  return ok(c, true);
}
export async function subscriptionEpayNotify(c: AppContext) {
  return c.text('success');
}
export async function subscriptionEpayReturn(c: AppContext) {
  return ok(c, true);
}

// ---- OAuth ----
export async function generateOAuthCode(c: AppContext) {
  return ok(c, { state: crypto.randomUUID() });
}
export async function emailBind(c: AppContext) {
  return fail(c, '需要 SMTP');
}
export async function weChatAuth(c: AppContext) {
  return fail(c, '微信登录未配置');
}
export async function weChatBind(c: AppContext) {
  return fail(c, '微信绑定未配置');
}
export async function telegramLogin(c: AppContext) {
  return fail(c, 'Telegram 登录未配置');
}
export async function telegramBindStart(c: AppContext) {
  return fail(c, 'Telegram 绑定未配置');
}
export async function telegramBind(c: AppContext) {
  return fail(c, 'Telegram 绑定未配置');
}
export async function handleOAuth(c: AppContext) {
  return fail(c, `OAuth provider ${c.req.param('provider')} 未配置`);
}
export async function getUserOAuthBindings(c: AppContext) {
  return ok(c, []);
}
export async function unbindCustomOAuth(c: AppContext) {
  return ok(c, true);
}
export async function getUserOAuthBindingsByAdmin(c: AppContext) {
  return ok(c, []);
}
export async function unbindCustomOAuthByAdmin(c: AppContext) {
  return ok(c, true);
}
export async function adminClearUserBinding(c: AppContext) {
  return ok(c, true);
}
export async function fetchCustomOAuthDiscovery(c: AppContext) {
  return fail(c, 'discovery 失败');
}
export async function getCustomOAuthProviders(c: AppContext) {
  return ok(c, []);
}
export async function getCustomOAuthProvider(c: AppContext) {
  return fail(c, '不存在');
}
export async function createCustomOAuthProvider(c: AppContext) {
  return fail(c, '自定义 OAuth 存储表对齐中');
}
export async function updateCustomOAuthProvider(c: AppContext) {
  return ok(c, true);
}
export async function deleteCustomOAuthProvider(c: AppContext) {
  return ok(c, true);
}

// ---- Performance / system ----
export async function getPerformanceStats(c: AppContext) {
  return ok(c, { runtime: 'cloudflare-workers', memory: 'n/a' });
}
export async function clearDiskCache(c: AppContext) {
  return ok(c, true);
}
export async function resetPerformanceStats(c: AppContext) {
  return ok(c, true);
}
export async function forceGC(c: AppContext) {
  return ok(c, true);
}
export async function getLogFiles(c: AppContext) {
  return ok(c, []);
}
export async function cleanupLogFiles(c: AppContext) {
  return ok(c, true);
}
export async function getSyncableChannels(c: AppContext) {
  return ok(c, []);
}
export async function fetchUpstreamRatios(c: AppContext) {
  return ok(c, {});
}
export async function createLogCleanupSystemTask(c: AppContext) {
  return ok(c, { task_id: crypto.randomUUID() });
}
export async function listSystemTasks(c: AppContext) {
  return ok(c, []);
}
export async function getCurrentSystemTask(c: AppContext) {
  return ok(c, null);
}
export async function getSystemTask(c: AppContext) {
  return ok(c, null);
}
export async function listSystemInstances(c: AppContext) {
  return ok(c, [
    {
      node_name: 'cloudflare-workers',
      version: 'v1.0.0-cf-workers',
      started_at: Math.floor(Date.now() / 1000),
    },
  ]);
}
export async function deleteStaleSystemInstances(c: AppContext) {
  return ok(c, 0);
}
export async function deleteStaleSystemInstance(c: AppContext) {
  return ok(c, true);
}

// ---- Data / groups / vendors / models meta / tasks / mj ----
export async function getAllQuotaDates(c: AppContext) {
  return ok(c, []);
}
export async function getQuotaDatesByUser(c: AppContext) {
  return ok(c, []);
}
export async function getUserQuotaDates(c: AppContext) {
  return ok(c, []);
}
export async function getAllFlowQuotaDates(c: AppContext) {
  return ok(c, []);
}
export async function getUserFlowQuotaDates(c: AppContext) {
  return ok(c, []);
}
export async function getGroups(c: AppContext) {
  const opts = await loadOptions(c.env);
  let ratio: Record<string, number> = { default: 1 };
  try {
    ratio = JSON.parse(opts.GroupRatio || '{"default":1}');
  } catch { /* ignore */ }
  return ok(c, Object.keys(ratio));
}
export async function getPrefillGroups(c: AppContext) {
  const type = c.req.query('type') || '';
  const rows = type
    ? await all<Record<string, unknown>>(
        c.env,
        'SELECT * FROM prefill_groups WHERE type = ? ORDER BY id DESC',
        type
      )
    : await all<Record<string, unknown>>(
        c.env,
        'SELECT * FROM prefill_groups ORDER BY id DESC'
      );
  const mapped = rows.map((r) => {
    let items: unknown = r.items;
    if (typeof items === 'string') {
      try {
        items = JSON.parse(items);
      } catch {
        items = String(items)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      }
    }
    if (!Array.isArray(items)) items = [];
    return {
      id: Number(r.id),
      name: String(r.name || ''),
      type: String(r.type || 'model'),
      description: String(r.description || ''),
      items,
      created_time: Number(r.created_time || 0),
      updated_time: Number(r.updated_time || 0),
    };
  });
  return ok(c, mapped);
}
function jsonOrString(v: unknown, fallback = '[]'): string {
  if (v == null) return fallback;
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return fallback;
  }
}

export async function createPrefillGroup(c: AppContext) {
  const body = await c.req.json<Record<string, unknown>>();
  const now = Math.floor(Date.now() / 1000);
  const r = await run(
    c.env,
    `INSERT INTO prefill_groups (name, description, items, type, created_time, updated_time)
     VALUES (?, ?, ?, ?, ?, ?)`,
    body.name || '',
    body.description || '',
    jsonOrString(body.items, '[]'),
    body.type || '',
    now,
    now
  );
  const id = Number(r.meta.last_row_id);
  const row = await first(c.env, 'SELECT * FROM prefill_groups WHERE id = ?', id);
  return ok(c, row ?? { id });
}
export async function updatePrefillGroup(c: AppContext) {
  const body = await c.req.json<Record<string, unknown>>();
  const id = Number(body.id);
  if (!id) return fail(c, '参数错误');
  const existing = await first(c.env, 'SELECT * FROM prefill_groups WHERE id = ?', id);
  if (!existing) return fail(c, '不存在');
  const now = Math.floor(Date.now() / 1000);
  const name = body.name != null ? String(body.name) : (existing as { name: string }).name;
  const description =
    body.description != null
      ? String(body.description)
      : (existing as { description: string }).description;
  const type =
    body.type != null ? String(body.type) : (existing as { type: string }).type;
  const items =
    body.items !== undefined
      ? jsonOrString(body.items, '[]')
      : (existing as { items: string }).items;
  await run(
    c.env,
    `UPDATE prefill_groups SET name = ?, description = ?, items = ?, type = ?, updated_time = ?
     WHERE id = ?`,
    name,
    description,
    items,
    type,
    now,
    id
  );
  const row = await first(c.env, 'SELECT * FROM prefill_groups WHERE id = ?', id);
  return ok(c, row, '更新成功');
}
export async function deletePrefillGroup(c: AppContext) {
  const id = Number(c.req.param('id'));
  await run(c.env, 'DELETE FROM prefill_groups WHERE id = ?', id);
  return ok(c, true);
}
export async function getUserMidjourney(c: AppContext) {
  return ok(c, pageResult(1, 10, 0, []));
}
export async function getAllMidjourney(c: AppContext) {
  return ok(c, pageResult(1, 10, 0, []));
}
export async function getUserTask(c: AppContext) {
  const userId = c.get('userId');
  const rows = await all(
    c.env,
    'SELECT * FROM tasks WHERE user_id = ? ORDER BY id DESC LIMIT 100',
    userId
  );
  return ok(c, pageResult(1, 100, rows.length, rows));
}
export async function getAllTask(c: AppContext) {
  const rows = await all(c.env, 'SELECT * FROM tasks ORDER BY id DESC LIMIT 100');
  return ok(c, pageResult(1, 100, rows.length, rows));
}
export async function getAllVendors(c: AppContext) {
  const { page, pageSize, startIdx } = getPageQuery(c);
  const totalRow = await first<{ c: number }>(c.env, 'SELECT COUNT(*) as c FROM vendors');
  const rows = await all(
    c.env,
    'SELECT * FROM vendors ORDER BY id DESC LIMIT ? OFFSET ?',
    pageSize,
    startIdx
  );
  return ok(c, pageResult(page, pageSize, totalRow?.c ?? 0, rows));
}
export async function searchVendors(c: AppContext) {
  const { page, pageSize, startIdx } = getPageQuery(c);
  const keyword = (c.req.query('keyword') || '').trim();
  if (!keyword) return getAllVendors(c);
  const like = `%${keyword}%`;
  const totalRow = await first<{ c: number }>(
    c.env,
    'SELECT COUNT(*) as c FROM vendors WHERE name LIKE ? OR description LIKE ?',
    like,
    like
  );
  const rows = await all(
    c.env,
    'SELECT * FROM vendors WHERE name LIKE ? OR description LIKE ? ORDER BY id DESC LIMIT ? OFFSET ?',
    like,
    like,
    pageSize,
    startIdx
  );
  return ok(c, pageResult(page, pageSize, totalRow?.c ?? 0, rows));
}
export async function getVendorMeta(c: AppContext) {
  const id = Number(c.req.param('id'));
  const row = await first(c.env, 'SELECT * FROM vendors WHERE id = ?', id);
  return row ? ok(c, row) : fail(c, '不存在');
}
export async function createVendorMeta(c: AppContext) {
  const body = await c.req.json<Record<string, unknown>>();
  const now = Math.floor(Date.now() / 1000);
  const r = await run(
    c.env,
    `INSERT INTO vendors (name, description, icon, status, created_time, updated_time)
     VALUES (?, ?, ?, ?, ?, ?)`,
    body.name || '',
    body.description || '',
    body.icon || '',
    body.status ?? 1,
    now,
    now
  );
  const id = Number(r.meta.last_row_id);
  const row = await first(c.env, 'SELECT * FROM vendors WHERE id = ?', id);
  return ok(c, row ?? { id }, '创建成功');
}
export async function updateVendorMeta(c: AppContext) {
  const body = await c.req.json<Record<string, unknown>>();
  const id = Number(body.id);
  if (!id) return fail(c, '参数错误');
  const existing = await first<Record<string, unknown>>(
    c.env,
    'SELECT * FROM vendors WHERE id = ?',
    id
  );
  if (!existing) return fail(c, '不存在');
  const now = Math.floor(Date.now() / 1000);
  await run(
    c.env,
    `UPDATE vendors SET name = ?, description = ?, icon = ?, status = ?, updated_time = ?
     WHERE id = ?`,
    body.name != null ? String(body.name) : existing.name,
    body.description != null ? String(body.description) : existing.description,
    body.icon != null ? String(body.icon) : existing.icon,
    body.status != null ? Number(body.status) : existing.status,
    now,
    id
  );
  const row = await first(c.env, 'SELECT * FROM vendors WHERE id = ?', id);
  return ok(c, row, '更新成功');
}
export async function deleteVendorMeta(c: AppContext) {
  const id = Number(c.req.param('id'));
  await run(c.env, 'DELETE FROM vendors WHERE id = ?', id);
  return ok(c, true);
}
async function listModelsMeta(c: AppContext, keyword: string) {
  const { page, pageSize, startIdx } = getPageQuery(c);
  const status = c.req.query('status') || '';
  const vendor = c.req.query('vendor') || '';
  const syncOfficial = c.req.query('sync_official') || '';
  const conds: string[] = ['1=1'];
  const binds: unknown[] = [];
  if (keyword) {
    conds.push('(model_name LIKE ? OR description LIKE ? OR tags LIKE ?)');
    const like = `%${keyword}%`;
    binds.push(like, like, like);
  }
  if (status !== '') {
    conds.push('status = ?');
    binds.push(Number(status));
  }
  if (vendor !== '') {
    conds.push('vendor_id = ?');
    binds.push(Number(vendor));
  }
  if (syncOfficial !== '') {
    conds.push('sync_official = ?');
    binds.push(Number(syncOfficial));
  }
  const where = conds.join(' AND ');
  const totalRow = await first<{ c: number }>(
    c.env,
    `SELECT COUNT(*) as c FROM models WHERE ${where}`,
    ...binds
  );
  const rows = await all<Record<string, unknown>>(
    c.env,
    `SELECT * FROM models WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    ...binds,
    pageSize,
    startIdx
  );
  // Enrich with SPA runtime fields so columns never read undefined
  const items = rows.map((m) => {
    let endpoints = m.endpoints;
    if (endpoints == null || endpoints === '') endpoints = '[]';
    else if (typeof endpoints === 'object') {
      try {
        endpoints = JSON.stringify(endpoints);
      } catch {
        endpoints = '[]';
      }
    } else if (typeof endpoints === 'string' && endpoints.trim() && !endpoints.trim().startsWith('[') && !endpoints.trim().startsWith('{')) {
      // comma-separated → JSON array
      endpoints = JSON.stringify(
        String(endpoints)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      );
    }
    return {
      ...m,
      id: Number(m.id),
      model_name: String(m.model_name || ''),
      description: String(m.description || ''),
      icon: String(m.icon || ''),
      tags: String(m.tags || ''),
      vendor_id: Number(m.vendor_id || 0),
      endpoints,
      status: Number(m.status ?? 1),
      name_rule: Number(m.name_rule ?? 0),
      sync_official: Number(m.sync_official ?? 0),
      created_time: Number(m.created_time || 0),
      updated_time: Number(m.updated_time || 0),
      bound_channels: Array.isArray(m.bound_channels) ? m.bound_channels : [],
      enable_groups: Array.isArray(m.enable_groups) ? m.enable_groups : [],
      quota_types: Array.isArray(m.quota_types) ? m.quota_types : [],
      matched_models: Array.isArray(m.matched_models) ? m.matched_models : [],
      matched_count: Number(m.matched_count || 0),
    };
  });
  // vendor_counts: model counts per vendor (all data, not page-scoped) — mirrors Go
  const vendorCountRows = await all<{ vendor_id: number; c: number }>(
    c.env,
    'SELECT vendor_id, COUNT(*) as c FROM models GROUP BY vendor_id'
  );
  const vendor_counts: Record<string, number> = {};
  for (const r of vendorCountRows) {
    vendor_counts[String(r.vendor_id)] = r.c;
  }
  return ok(c, {
    items,
    total: totalRow?.c ?? 0,
    page,
    page_size: pageSize,
    vendor_counts,
  });
}
export async function getAllModelsMeta(c: AppContext) {
  return listModelsMeta(c, '');
}
export async function searchModelsMeta(c: AppContext) {
  return listModelsMeta(c, (c.req.query('keyword') || '').trim());
}
export async function getModelMeta(c: AppContext) {
  const id = Number(c.req.param('id'));
  const row = await first(c.env, 'SELECT * FROM models WHERE id = ?', id);
  return row ? ok(c, row) : fail(c, '不存在');
}
function asTextField(v: unknown, fallback = ''): string {
  if (v == null) return fallback;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(String).join(',');
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v);
    } catch {
      return fallback;
    }
  }
  return String(v);
}

export async function createModelMeta(c: AppContext) {
  const body = await c.req.json<Record<string, unknown>>();
  const now = Math.floor(Date.now() / 1000);
  const r = await run(
    c.env,
    `INSERT INTO models (model_name, description, icon, tags, vendor_id, endpoints, status, name_rule, sync_official, created_time, updated_time)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    body.model_name || body.name || '',
    body.description || '',
    body.icon || '',
    asTextField(body.tags, ''),
    Number(body.vendor_id || 0),
    asTextField(body.endpoints, ''),
    body.status != null ? Number(body.status) : 1,
    Number(body.name_rule || 0),
    Number(body.sync_official || 0),
    now,
    now
  );
  const id = Number(r.meta.last_row_id);
  const row = await first(c.env, 'SELECT * FROM models WHERE id = ?', id);
  return ok(c, row ?? { id }, '创建成功');
}
export async function updateModelMeta(c: AppContext) {
  const statusOnly = c.req.query('status_only') ?? '';
  const body = await c.req.json<Record<string, unknown>>();
  const id = Number(body.id);
  if (!id) return fail(c, '参数错误');
  const existing = await first<Record<string, unknown>>(
    c.env,
    'SELECT * FROM models WHERE id = ?',
    id
  );
  if (!existing) return fail(c, '不存在');
  const now = Math.floor(Date.now() / 1000);

  if (statusOnly) {
    await run(
      c.env,
      'UPDATE models SET status = ?, updated_time = ? WHERE id = ?',
      body.status != null ? Number(body.status) : existing.status,
      now,
      id
    );
  } else {
    await run(
      c.env,
      `UPDATE models SET
        model_name = ?, description = ?, icon = ?, tags = ?, vendor_id = ?,
        endpoints = ?, status = ?, name_rule = ?, sync_official = ?, updated_time = ?
       WHERE id = ?`,
      body.model_name != null || body.name != null
        ? String(body.model_name || body.name)
        : existing.model_name,
      body.description != null ? String(body.description) : existing.description,
      body.icon != null ? String(body.icon) : existing.icon,
      body.tags !== undefined ? asTextField(body.tags, '') : existing.tags,
      body.vendor_id != null ? Number(body.vendor_id) : existing.vendor_id,
      body.endpoints !== undefined
        ? asTextField(body.endpoints, '')
        : existing.endpoints,
      body.status != null ? Number(body.status) : existing.status,
      body.name_rule != null ? Number(body.name_rule) : existing.name_rule,
      body.sync_official != null
        ? Number(body.sync_official)
        : existing.sync_official,
      now,
      id
    );
  }
  const row = await first(c.env, 'SELECT * FROM models WHERE id = ?', id);
  return ok(c, row, '更新成功');
}
export async function deleteModelMeta(c: AppContext) {
  const id = Number(c.req.param('id'));
  await run(c.env, 'DELETE FROM models WHERE id = ?', id);
  return ok(c, true);
}
export async function getMissingModels(c: AppContext) {
  return ok(c, []);
}
export async function syncUpstreamPreview(c: AppContext) {
  return ok(c, []);
}
export async function syncUpstreamModels(c: AppContext) {
  return ok(c, { created: 0, updated: 0 });
}

// Deployments (io.net) — surface present, needs API keys
export async function getModelDeploymentSettings(c: AppContext) {
  return ok(c, {});
}
export async function testIoNetConnection(c: AppContext) {
  return fail(c, 'io.net 未配置');
}
export async function getAllDeployments(c: AppContext) {
  const { page, pageSize } = getPageQuery(c);
  return ok(c, pageResult(page, pageSize, 0, []));
}
export async function searchDeployments(c: AppContext) {
  const { page, pageSize } = getPageQuery(c);
  return ok(c, pageResult(page, pageSize, 0, []));
}
export async function getHardwareTypes(c: AppContext) {
  return ok(c, []);
}
export async function getLocations(c: AppContext) {
  return ok(c, []);
}
export async function getAvailableReplicas(c: AppContext) {
  return ok(c, []);
}
export async function getPriceEstimation(c: AppContext) {
  return ok(c, {});
}
export async function checkClusterNameAvailability(c: AppContext) {
  return ok(c, { available: true });
}
export async function createDeployment(c: AppContext) {
  return fail(c, 'io.net 未配置');
}
export async function getDeployment(c: AppContext) {
  return fail(c, '不存在');
}
export async function getDeploymentLogs(c: AppContext) {
  return ok(c, []);
}
export async function listDeploymentContainers(c: AppContext) {
  return ok(c, []);
}
export async function getContainerDetails(c: AppContext) {
  return ok(c, {});
}
export async function updateDeployment(c: AppContext) {
  return ok(c, true);
}
export async function updateDeploymentName(c: AppContext) {
  return ok(c, true);
}
export async function extendDeployment(c: AppContext) {
  return ok(c, true);
}
export async function deleteDeployment(c: AppContext) {
  return ok(c, true);
}

// Dashboard billing (OpenAI-compatible)
export async function getSubscription(c: AppContext) {
  return c.json({
    object: 'billing_subscription',
    hard_limit_usd: 1000000,
    soft_limit_usd: 1000000,
  });
}
export async function getUsage(c: AppContext) {
  return c.json({ object: 'list', total_usage: 0 });
}

// ---------------------------------------------------------------------------
// Recharge links — the wallet page's "Add Funds" buttons.
//
// No payment gateway is configured on this deployment, so these external links
// are the only top-up route the wallet can offer. Rows are edited under
// System Settings → Billing → Payment Gateway → Recharge Links.
// ---------------------------------------------------------------------------

interface RechargeLinkRow {
  id: number;
  amount: number;
  amount_label: string;
  link: string;
  sort_order: number;
  enabled: number;
}

/** GET /api/user/recharge-links — enabled links only, for the wallet page. */
export async function getUserRechargeLinks(c: AppContext) {
  const rows = await all<RechargeLinkRow>(
    c.env,
    'SELECT id, amount, amount_label, link, sort_order, enabled FROM recharge_links WHERE enabled = 1 ORDER BY sort_order, id'
  );
  return ok(
    c,
    rows.map((r) => ({ ...r, enabled: !!r.enabled }))
  );
}

/** GET /api/recharge-link/ — every link, for the admin editor. */
export async function listRechargeLinks(c: AppContext) {
  const rows = await all<RechargeLinkRow>(
    c.env,
    'SELECT id, amount, amount_label, link, sort_order, enabled FROM recharge_links ORDER BY sort_order, id'
  );
  return ok(
    c,
    rows.map((r) => ({ ...r, enabled: !!r.enabled }))
  );
}

/**
 * POST /api/recharge-link/batch — save the whole table as edited.
 *
 * The editor PUTs its full in-memory list, using id 0 for rows added in the UI.
 * Existing ids are updated, id 0 inserted; deletions go through the DELETE
 * route, so rows absent from the payload are left alone.
 */
export async function saveRechargeLinksBatch(c: AppContext) {
  let body: Array<Partial<RechargeLinkRow>>;
  try {
    body = await c.req.json();
  } catch {
    return fail(c, '参数错误');
  }
  if (!Array.isArray(body)) return fail(c, '参数错误');
  const now = Math.floor(Date.now() / 1000);
  for (const item of body) {
    const amount = Number(item.amount || 0);
    const label = String(item.amount_label || '');
    const link = String(item.link || '');
    const sort = Number(item.sort_order || 0);
    const enabled = item.enabled ? 1 : 0;
    const id = Number(item.id || 0);
    if (id > 0) {
      await run(
        c.env,
        `UPDATE recharge_links
         SET amount = ?, amount_label = ?, link = ?, sort_order = ?, enabled = ?, updated_time = ?
         WHERE id = ?`,
        amount,
        label,
        link,
        sort,
        enabled,
        now,
        id
      );
    } else {
      await run(
        c.env,
        `INSERT INTO recharge_links (amount, amount_label, link, sort_order, enabled, created_time, updated_time)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        amount,
        label,
        link,
        sort,
        enabled,
        now,
        now
      );
    }
  }
  return ok(c, true, '保存成功');
}

export async function deleteRechargeLink(c: AppContext) {
  const id = Number(c.req.param('id'));
  if (!id) return fail(c, '参数错误');
  await run(c.env, 'DELETE FROM recharge_links WHERE id = ?', id);
  return ok(c, true);
}
