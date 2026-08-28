import type { AppContext } from '../common/response';
import { ok, fail } from '../common/response';
import { loadOptions, setOption, defaultOptions } from '../common/options';

const SECRET_KEY_RE = /secret|token|key|password|private|cert/i;
const PUBLIC_SECRET_KEYS = new Set([
  'GitHubClientId', 'LinuxDOClientId', 'DiscordClientId', 'TurnstileSiteKey',
  'OIDCClientId', 'TelegramBotName', 'StripePriceId',
]);

function isSecretKey(key: string): boolean {
  if (PUBLIC_SECRET_KEYS.has(key)) return false;
  return SECRET_KEY_RE.test(key);
}

export async function getOptions(c: AppContext) {
  const opts = await loadOptions(c.env, true);
  return ok(
    c,
    Object.entries(opts).map(([key, value]) => ({
      key,
      value: isSecretKey(key) && value ? '********' : value,
    }))
  );
}

/** Mirror Go Interface2String — frontend may send boolean/number raw */
function optionValueToString(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

export async function updateOption(c: AppContext) {
  const body = await c.req.json<{ key?: string; value?: unknown }>();
  if (!body.key) return fail(c, '参数错误');
  if (body.value === '********') return ok(c, true);
  await setOption(c.env, body.key, optionValueToString(body.value));
  return ok(c, true);
}

/**
 * POST /api/option/payment_compliance — record that the operator accepted the
 * compliance terms.
 *
 * The dashboard gates subscription-plan editing on
 * `payment_setting.compliance_confirmed` being true AND
 * `payment_setting.compliance_terms_version` being exactly "v1". Writing only a
 * `PaymentComplianceConfirmed` flag (as this used to) left the banner saying
 * plans were locked no matter how many times the terms were confirmed.
 */
export async function confirmPaymentCompliance(c: AppContext) {
  const now = Math.floor(Date.now() / 1000);
  await setOption(c.env, 'payment_setting.compliance_confirmed', 'true');
  await setOption(c.env, 'payment_setting.compliance_terms_version', 'v1');
  await setOption(c.env, 'payment_setting.compliance_confirmed_at', String(now));
  await setOption(c.env, 'payment_setting.compliance_confirmed_by', String(c.get('userId') || 0));
  await setOption(
    c.env,
    'payment_setting.compliance_confirmed_ip',
    c.req.header('CF-Connecting-IP') || ''
  );
  // Kept for the older flag name so an existing deployment stays consistent.
  await setOption(c.env, 'PaymentComplianceConfirmed', 'true');
  return ok(c, true);
}
export async function getChannelAffinityCacheStats(c: AppContext) {
  return ok(c, { size: 0, hits: 0, misses: 0 });
}
export async function clearChannelAffinityCache(c: AppContext) {
  return ok(c, true);
}
export async function resetModelRatio(c: AppContext) {
  const defaults = defaultOptions(c.env);
  await setOption(c.env, 'ModelRatio', defaults.ModelRatio || '{}');
  await setOption(c.env, 'CompletionRatio', defaults.CompletionRatio || '{}');
  return ok(c, true);
}
export async function listWaffoPancakeCatalog(c: AppContext) {
  return ok(c, []);
}
export async function createWaffoPancakePair(c: AppContext) {
  return fail(c, 'Waffo Pancake 未配置');
}
export async function saveWaffoPancake(c: AppContext) {
  return fail(c, 'Waffo Pancake 未配置');
}
export async function createWaffoPancakeSubscriptionProduct(c: AppContext) {
  return fail(c, 'Waffo Pancake 未配置');
}
export async function listWaffoPancakeSubscriptionProductOptions(c: AppContext) {
  return ok(c, []);
}
