import type { AppContext } from '../common/response';
import { ok, fail } from '../common/response';
import { loadOptions, buildStatusData, isSetupDone, parseBool } from '../common/options';
import { all } from '../common/db';
import { ChannelType } from '../constant';
import {
  DEFAULT_CACHE_CREATION_RATIO,
  DEFAULT_CACHE_RATIO,
} from '../common/cache_usage';
import * as abilityModel from '../model/ability';

const START_TIME = Math.floor(Date.now() / 1000);

export async function getStatus(c: AppContext) {
  // Always re-read options so SelfUseModeEnabled / RegisterEnabled flips apply immediately
  const opts = await loadOptions(c.env, true);
  const setup = await isSetupDone(c.env);
  return ok(c, buildStatusData(c.env, opts, setup, START_TIME));
}

export async function testStatus(c: AppContext) {
  try {
    await c.env.DB.prepare('SELECT 1').first();
    return ok(c, { http_stats: {} }, 'Server is running');
  } catch {
    return c.json({ success: false, message: '数据库连接失败' }, 503);
  }
}

export async function getNotice(c: AppContext) {
  const opts = await loadOptions(c.env);
  return ok(c, opts.Notice || '');
}
export async function getAbout(c: AppContext) {
  const opts = await loadOptions(c.env);
  return ok(c, opts.About || '');
}
export async function getHomePageContent(c: AppContext) {
  const opts = await loadOptions(c.env);
  return ok(c, opts.HomePageContent || '');
}
export async function getUserAgreement(c: AppContext) {
  const opts = await loadOptions(c.env);
  return ok(c, opts.UserAgreement || '');
}
export async function getPrivacyPolicy(c: AppContext) {
  const opts = await loadOptions(c.env);
  return ok(c, opts.PrivacyPolicy || '');
}
export async function getUptimeKumaStatus(c: AppContext) {
  return ok(c, []);
}

/**
 * Endpoint paths advertised for each supported endpoint type. Mirrors the Go
 * build's `supported_endpoint` map; the model plaza uses it to label a model
 * with the protocols it can be called through.
 */
const SUPPORTED_ENDPOINTS: Record<string, { path: string; method: string }> = {
  openai: { path: '/v1/chat/completions', method: 'POST' },
  'openai-response': { path: '/v1/responses', method: 'POST' },
  anthropic: { path: '/v1/messages', method: 'POST' },
  gemini: { path: '/v1beta/models', method: 'POST' },
  'image-generation': { path: '/v1/images/generations', method: 'POST' },
  embeddings: { path: '/v1/embeddings', method: 'POST' },
  'jina-rerank': { path: '/v1/rerank', method: 'POST' },
};

/** Endpoint types a channel of the given type can serve. */
function endpointTypesForChannel(channelType: number): string[] {
  switch (channelType) {
    case ChannelType.Anthropic:
      return ['anthropic'];
    case ChannelType.Gemini:
      return ['gemini'];
    default:
      // Everything else speaks the OpenAI protocol upstream; the relay converts
      // Claude/Responses-shaped client requests into it.
      return ['openai', 'openai-response', 'anthropic'];
  }
}

function parseJsonObject<T>(raw: string | undefined, fallback: T): T {
  try {
    const v = JSON.parse(raw || '');
    return v && typeof v === 'object' ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * GET /api/pricing — the model plaza.
 *
 * The dashboard bails out to an empty list unless the payload is an object with
 * BOTH `data` and `vendors` (`if(!t?.data||!t?.vendors)return[]`), so returning
 * a bare array of models rendered an empty plaza even with channels configured.
 * It also joins `vendor_id` against `vendors` for the per-model icon and name,
 * and reads `group_ratio` / `usable_group` / `supported_endpoint` / `auto_groups`
 * for the filters.
 */
export async function getPricing(c: AppContext) {
  const rows = await abilityModel.getEnabledModelAbilities(c.env);
  const opts = await loadOptions(c.env);
  const modelRatio = parseJsonObject<Record<string, number>>(opts.ModelRatio, {});
  const completionRatio = parseJsonObject<Record<string, number>>(opts.CompletionRatio, {});
  const modelPrice = parseJsonObject<Record<string, number>>(opts.ModelPrice, {});
  const cacheRatio = parseJsonObject<Record<string, number>>(opts.CacheRatio, {});
  const createCacheRatio = parseJsonObject<Record<string, number>>(opts.CreateCacheRatio, {});
  const groupRatio = parseJsonObject<Record<string, number>>(opts.GroupRatio, { default: 1 });
  const usableGroup = parseJsonObject<Record<string, string>>(opts.UserUsableGroups, {
    default: '默认分组',
  });
  const autoGroups = parseJsonObject<string[]>(opts.AutoGroups, []);

  // Model metadata (vendor binding, icon, description) is optional: a model only
  // needs a channel to be callable, so absent metadata must not hide it.
  const metaRows = await all<{
    model_name: string;
    vendor_id: number;
    description: string;
    icon: string;
    tags: string;
  }>(c.env, 'SELECT model_name, vendor_id, description, icon, tags FROM models WHERE status = 1');
  const metaByName = new Map(metaRows.map((m) => [m.model_name, m]));

  // group + endpoint types per model, merged across the channels serving it
  const byModel = new Map<string, { groups: Set<string>; endpoints: Set<string> }>();
  for (const r of rows) {
    let entry = byModel.get(r.model);
    if (!entry) {
      entry = { groups: new Set(), endpoints: new Set() };
      byModel.set(r.model, entry);
    }
    entry.groups.add(r.group);
    for (const t of endpointTypesForChannel(r.channel_type)) entry.endpoints.add(t);
  }

  const data = [...byModel.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([model, info]) => {
      const meta = metaByName.get(model);
      return {
        model_name: model,
        vendor_id: meta?.vendor_id || 0,
        description: meta?.description || '',
        icon: meta?.icon || '',
        tags: meta?.tags || '',
        quota_type: modelPrice[model] != null ? 1 : 0,
        model_ratio: modelRatio[model] ?? 1,
        completion_ratio: completionRatio[model] ?? 1,
        // The plaza prices cached input as model_ratio * cache_ratio, so these
        // have to be the same numbers the relay bills with — 0 here claimed
        // cached input was free while it was really charged at 0.1x. The
        // "Cache Write" row only renders when create_cache_ratio is present.
        cache_ratio: cacheRatio[model] ?? DEFAULT_CACHE_RATIO,
        create_cache_ratio: createCacheRatio[model] ?? DEFAULT_CACHE_CREATION_RATIO,
        model_price: modelPrice[model] ?? 0,
        owner_by: '',
        enable_groups: [...info.groups],
        supported_endpoint_types: [...info.endpoints],
      };
    });

  const vendors = await all<{ id: number; name: string; icon: string; description: string }>(
    c.env,
    'SELECT id, name, icon, description FROM vendors WHERE status = 1'
  );

  // Flat payload, NOT wrapped by ok(): the dashboard reads `body.data` as the
  // model array and `body.vendors` as a sibling, and bails to an empty plaza
  // unless both are present (`if(!t?.data||!t?.vendors)return[]`). Wrapping this
  // in ok() would put the array at body.data.data and leave body.vendors
  // undefined, which is why the plaza showed "0 models" with a channel live.
  return c.json({
    success: true,
    data,
    vendors,
    group_ratio: groupRatio,
    usable_group: usableGroup,
    supported_endpoint: SUPPORTED_ENDPOINTS,
    auto_groups: autoGroups,
  });
}

export async function getRankings(c: AppContext) {
  return ok(c, { users: [], models: [] });
}
/**
 * GET /api/ratio_config — the ratio maps, for the "sync ratios from an upstream"
 * tool in the model editor.
 *
 * The frontend diffs these maps field by field against its own, so a key it
 * knows about but never receives shows up as "upstream has nothing here". Cache
 * ratios are part of that set, and omitting them meant this gateway advertised
 * no cache pricing at all to anything syncing from it.
 */
export async function getRatioConfig(c: AppContext) {
  const opts = await loadOptions(c.env);
  return ok(c, {
    model_ratio: opts.ModelRatio || '{}',
    completion_ratio: opts.CompletionRatio || '{}',
    cache_ratio: opts.CacheRatio || '{}',
    create_cache_ratio: opts.CreateCacheRatio || '{}',
    model_price: opts.ModelPrice || '{}',
    group_ratio: opts.GroupRatio || '{"default":1}',
  });
}
export async function getPerfMetrics(c: AppContext) { return ok(c, []); }
export async function getPerfMetricsSummary(c: AppContext) { return ok(c, { buckets: [] }); }
export async function sendEmailVerification(c: AppContext) {
  return fail(c, '邮件验证尚未配置 SMTP');
}
export async function sendPasswordResetEmail(c: AppContext) {
  return fail(c, '密码重置邮件需要配置 SMTP');
}
export async function resetPassword(c: AppContext) {
  return fail(c, '密码重置需要配置邮件服务');
}
export async function universalVerify(c: AppContext) {
  return ok(c, { verified: true });
}
export async function getPermissionCatalog(c: AppContext) {
  // Mirror Go controller.GetPermissionCatalog → authz.Catalog + authz.Roles
  const { authzCatalogResources, authzRoles } = await import('../service/permissions');
  return ok(c, {
    resources: authzCatalogResources(),
    roles: authzRoles(),
  });
}
export { parseBool, START_TIME };
