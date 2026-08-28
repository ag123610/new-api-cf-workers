import type { AppContext } from '../common/response';
import type { Env, ChannelRow } from '../types';
import { ok, fail, safeErrorMessage } from '../common/response';
import { getPageQuery, pageResult } from '../common/page';
import * as channelModel from '../model/channel';
import * as abilityModel from '../model/ability';
import { ChannelBaseURLs, ChannelType } from '../constant';
import { loadOptions } from '../common/options';
import { assertSafeOutboundUrlForEnv } from '../common/security';

export async function getAllChannels(c: AppContext) {
  const { page, pageSize, startIdx } = getPageQuery(c);
  const idSort = c.req.query('id_sort') === 'true';
  const { rows, total } = await channelModel.listChannels(c.env, startIdx, pageSize, idSort);
  return ok(c, pageResult(page, pageSize, total, rows.map((ch) => channelModel.toChannelResponse(ch, true))));
}
export async function searchChannels(c: AppContext) {
  const { page, pageSize, startIdx } = getPageQuery(c);
  const { rows, total } = await channelModel.searchChannels(c.env, c.req.query('keyword')||'', c.req.query('group')||'', c.req.query('model')||'', startIdx, pageSize);
  return ok(c, pageResult(page, pageSize, total, rows.map((ch) => channelModel.toChannelResponse(ch, true))));
}
export async function getChannel(c: AppContext) {
  const ch = await channelModel.getChannelById(c.env, Number(c.req.param('id')));
  if (!ch) return fail(c, '渠道不存在');
  return ok(c, channelModel.toChannelResponse(ch, true));
}
export async function getChannelKey(c: AppContext) {
  const ch = await channelModel.getChannelById(c.env, Number(c.req.param('id')));
  if (!ch) return fail(c, '渠道不存在');
  c.header('Cache-Control', 'no-store');
  return ok(c, { key: ch.key });
}
/** Normalize string-ish form fields (frontend may send null / array). */
function asStr(v: unknown, fallback = ''): string {
  if (v == null) return fallback;
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean).join(',');
  return String(v);
}

function asNullableStr(v: unknown): string | null {
  if (v == null) return null;
  const s = asStr(v, '');
  return s === '' ? null : s;
}

/**
 * Map a channel object (flat fields) to DB insert/update shape.
 * Frontend create uses nested `{ mode, channel: {...} }`; update is flat `{ id, ...fields }`.
 */
function channelInput(body: Record<string, unknown>) {
  // channel_info may be object from client
  let channelInfo = body.channel_info;
  if (channelInfo != null && typeof channelInfo === 'object') {
    channelInfo = JSON.stringify(channelInfo);
  }
  const group = asStr(body.group, 'default') || 'default';
  return {
    type: Number(body.type ?? 1) || 1,
    key: asStr(body.key, ''),
    name: asStr(body.name, '') || 'channel',
    models: asStr(body.models, ''),
    group,
    base_url: asStr(body.base_url, ''),
    model_mapping: asNullableStr(body.model_mapping),
    status_code_mapping: asStr(body.status_code_mapping, ''),
    priority: body.priority != null && body.priority !== '' ? Number(body.priority) : 0,
    weight: body.weight != null && body.weight !== '' ? Number(body.weight) : 0,
    test_model: asNullableStr(body.test_model),
    tag: asNullableStr(body.tag),
    setting: asNullableStr(body.setting),
    param_override: asNullableStr(body.param_override),
    header_override: asNullableStr(body.header_override),
    remark: asNullableStr(body.remark),
    other: asStr(body.other, ''),
    settings: asStr(body.settings, ''),
    auto_ban: body.auto_ban != null ? Number(body.auto_ban) : 1,
    status: body.status != null ? Number(body.status) : 1,
    openai_organization: asNullableStr(body.openai_organization),
    channel_info: asStr(channelInfo, '{}') || '{}',
  };
}

function splitKeys(keyRaw: string): string[] {
  return keyRaw
    .split(/[\n\r]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * POST /api/channel — mirrors Go AddChannelRequest:
 * { mode: 'single'|'batch'|'multi_to_single', multi_key_mode?, channel: {...} }
 */
export async function addChannel(c: AppContext) {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    return fail(c, '参数错误');
  }

  // Legacy / bulk array form
  if (Array.isArray(body.channels)) {
    // One insert plus an ability rebuild per channel; capped so a single request
    // cannot exceed the Worker's 50-subrequest limit half-way through and leave
    // a partially created batch behind.
    const items = (body.channels as Array<Record<string, unknown>>).slice(0, 20);
    const created = [];
    for (const item of items) {
      const ch = await channelModel.createChannel(c.env, channelInput(item) as never);
      created.push(channelModel.toChannelResponse(ch, true));
    }
    return ok(c, created);
  }

  // Nested channel (current SPA) or flat body (compat)
  const nested =
    body.channel && typeof body.channel === 'object' && !Array.isArray(body.channel)
      ? (body.channel as Record<string, unknown>)
      : body;
  const mode = String(body.mode || 'single');
  const multiKeyMode = String(body.multi_key_mode || 'random');
  const batchPrefixName = !!body.batch_add_set_key_prefix_2_name;

  const base = channelInput(nested);
  if (base.base_url) {
    const safe = assertSafeOutboundUrlForEnv(c.env, base.base_url);
    if (!safe.ok) return fail(c, safe.error);
  }
  if (!base.key && mode !== 'batch') {
    // allow empty key for some types? Go validates — require key for normal OpenAI
    // Keep soft: still create if client insists; UI usually requires key.
  }

  try {
    if (mode === 'batch') {
      const keys = splitKeys(base.key);
      if (!keys.length) return fail(c, '密钥不能为空');
      const created = [];
      for (const key of keys) {
        const name =
          batchPrefixName && keys.length > 1
            ? `${base.name}-${key.slice(0, 6)}`
            : base.name;
        const ch = await channelModel.createChannel(c.env, {
          ...base,
          key,
          name,
        } as never);
        created.push(channelModel.toChannelResponse(ch, true));
      }
      return ok(c, created, '创建成功');
    }

    if (mode === 'multi_to_single') {
      const keys = splitKeys(base.key);
      if (!keys.length) return fail(c, '密钥不能为空');
      const channelInfo = {
        is_multi_key: true,
        multi_key_mode: multiKeyMode === 'polling' ? 'polling' : 'random',
        multi_key_size: keys.length,
      };
      const ch = await channelModel.createChannel(c.env, {
        ...base,
        key: keys.join('\n'),
        channel_info: JSON.stringify(channelInfo),
      } as never);
      return ok(c, channelModel.toChannelResponse(ch, true), '创建成功');
    }

    // single (default) — also accept flat body without mode
    const ch = await channelModel.createChannel(c.env, base as never);
    return ok(c, channelModel.toChannelResponse(ch, true), '创建成功');
  } catch (e) {
    return fail(c, (e as Error).message || '创建失败');
  }
}

export async function updateChannel(c: AppContext) {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    return fail(c, '参数错误');
  }
  // Nested update compat: { id, channel: {...} }
  const nested =
    body.channel && typeof body.channel === 'object' && !Array.isArray(body.channel)
      ? { ...(body.channel as Record<string, unknown>), id: body.id ?? (body.channel as Record<string, unknown>).id }
      : body;
  const id = Number(nested.id ?? body.id);
  if (!id) return fail(c, '参数错误');

  const existing = await channelModel.getChannelById(c.env, id);
  if (!existing) return fail(c, '渠道不存在');

  // Build patch from known fields only; empty key means "keep existing" (SPA omits re-entry)
  const patch: Record<string, unknown> = {};
  const allowed = [
    'type', 'key', 'openai_organization', 'test_model', 'name', 'weight', 'base_url',
    'other', 'models', 'group', 'model_mapping', 'status_code_mapping', 'priority',
    'auto_ban', 'other_info', 'tag', 'setting', 'param_override', 'header_override',
    'remark', 'channel_info', 'settings',
  ] as const;
  if (nested.base_url != null && String(nested.base_url).trim()) {
    const safe = assertSafeOutboundUrlForEnv(c.env, String(nested.base_url).trim());
    if (!safe.ok) return fail(c, safe.error);
  }
  for (const k of allowed) {
    if (!(k in nested) || nested[k] === undefined) continue;
    if (k === 'key' && (nested.key == null || String(nested.key).trim() === '')) continue;
    if (k === 'channel_info' && nested.channel_info != null && typeof nested.channel_info === 'object') {
      patch.channel_info = JSON.stringify(nested.channel_info);
      continue;
    }
    if (k === 'models' || k === 'group') {
      patch[k] = asStr(nested[k], k === 'group' ? 'default' : '');
      continue;
    }
    if (k === 'priority' || k === 'weight' || k === 'type' || k === 'auto_ban') {
      patch[k] = Number(nested[k] ?? 0);
      continue;
    }
    if (nested[k] === null) {
      patch[k] = k === 'base_url' || k === 'other' || k === 'settings' || k === 'status_code_mapping' ? '' : null;
      continue;
    }
    patch[k] = nested[k];
  }

  // multi-key append/replace (key_mode)
  const keyMode = nested.key_mode != null ? String(nested.key_mode) : '';
  if (patch.key != null && keyMode === 'append' && existing.key) {
    const merged = [...splitKeys(existing.key), ...splitKeys(String(patch.key))];
    patch.key = merged.join('\n');
    try {
      const info = channelModel.parseChannelInfo(existing.channel_info);
      if (info.is_multi_key) {
        info.multi_key_size = merged.length;
        patch.channel_info = JSON.stringify(info);
      }
    } catch {
      /* ignore */
    }
  }

  const ch = await channelModel.updateChannel(c.env, id, patch);
  if (!ch) return fail(c, '渠道不存在');
  return ok(c, channelModel.toChannelResponse(ch, true), '更新成功');
}
export async function deleteChannel(c: AppContext) {
  await channelModel.deleteChannel(c.env, Number(c.req.param('id')));
  return ok(c, true);
}
export async function deleteChannelBatch(c: AppContext) {
  const body = await c.req.json<{ ids?: number[] }>();
  return ok(c, await channelModel.deleteChannelBatch(c.env, body.ids || []));
}
export async function updateChannelStatus(c: AppContext) {
  const body = await c.req.json<{ status?: number }>();
  await channelModel.updateChannelStatus(c.env, Number(c.req.param('id')), Number(body.status));
  return ok(c, true);
}
export async function batchUpdateChannelStatus(c: AppContext) {
  const body = await c.req.json<{ ids?: number[]; status?: number }>();
  // Each id is a separate write; a Worker invocation may issue at most 50
  // subrequests, so an unbounded list failed midway with a bare 500 after
  // having already updated some rows.
  const ids = [
    ...new Set((body.ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)),
  ].slice(0, 40);
  for (const id of ids) await channelModel.updateChannelStatus(c.env, id, Number(body.status));
  return ok(c, ids.length);
}
export async function channelListModels(c: AppContext) {
  return ok(c, ['gpt-4o','gpt-4o-mini','gpt-4.1','o3','o4-mini','claude-sonnet-4-5','claude-opus-4','gemini-2.5-pro','gemini-2.5-flash','deepseek-chat','deepseek-reasoner']);
}
export async function enabledListModels(c: AppContext) { return ok(c, await abilityModel.getEnabledModels(c.env)); }
export async function fixChannelsAbilities(c: AppContext) { return ok(c, await abilityModel.fixAllAbilities(c.env)); }
export async function copyChannel(c: AppContext) {
  const ch = await channelModel.getChannelById(c.env, Number(c.req.param('id')));
  if (!ch) return fail(c, '渠道不存在');
  const copy = await channelModel.createChannel(c.env, { type: ch.type, key: ch.key, name: (ch.name||'channel')+' Copy', models: ch.models||'', group: ch.group, base_url: ch.base_url||'', model_mapping: ch.model_mapping, priority: ch.priority??0, weight: ch.weight??0 } as never);
  return ok(c, channelModel.toChannelResponse(copy, true));
}
/**
 * Channel connectivity test — type-aware path/headers; avoids /v1/v1 when base ends with /v1.
 * Reminds admin when model has neither price nor ratio configured (parity with Go ModelPriceHelper).
 */
export async function testChannel(c: AppContext) {
  const id = Number(c.req.param('id'));
  const ch = await channelModel.getChannelById(c.env, id);
  if (!ch) return fail(c, '渠道不存在');

  const model =
    (c.req.query('model') || ch.test_model || (ch.models || '').split(',')[0] || '').trim() ||
    'gpt-4o-mini';
  const base = channelModel.resolveBaseUrl(ch, ChannelBaseURLs);
  if (!base) {
    return fail(c, '渠道未配置 base_url，且该类型无默认上游地址');
  }
  {
    const safe = assertSafeOutboundUrlForEnv(c.env, base);
    if (!safe.ok) return fail(c, safe.error);
  }
  const key = channelModel.firstKey(ch.key);
  if (!key) return fail(c, '渠道密钥为空，请先填写 API Key');

  // Price / ratio reminder (admin channel test still needs billing config for real traffic)
  const opts = await loadOptions(c.env);
  let modelRatio: Record<string, number> = {};
  let modelPrice: Record<string, number> = {};
  try {
    modelRatio = JSON.parse(opts.ModelRatio || '{}');
  } catch {
    /* */
  }
  try {
    modelPrice = JSON.parse(opts.ModelPrice || '{}');
  } catch {
    /* */
  }
  const hasPrice =
    Object.prototype.hasOwnProperty.call(modelPrice, model) ||
    Object.prototype.hasOwnProperty.call(modelRatio, model);
  const priceWarning = hasPrice
    ? ''
    : `注意：模型「${model}」尚未配置价格或倍率，请在「运营设置 → 模型倍率/价格」中配置，否则正式调用可能无法计费。`;

  const started = Date.now();
  try {
    let url: string;
    let headers: Record<string, string>;
    let body: string;

    const isAnthropic =
      ch.type === ChannelType.Anthropic ||
      /anthropic/i.test(base) ||
      (c.req.query('endpoint_type') || '').toLowerCase() === 'anthropic';

    const isGemini =
      ch.type === ChannelType.Gemini ||
      /generativelanguage\.googleapis/i.test(base);

    if (isAnthropic) {
      url = channelModel.joinUpstreamUrl(base, '/v1/messages');
      headers = {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      };
      // Some OpenAI-compatible gateways on anthropic base also accept Bearer
      if (!/anthropic\.com/i.test(base)) {
        headers.Authorization = `Bearer ${key}`;
      }
      body = JSON.stringify({
        model,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hi' }],
      });
    } else if (isGemini) {
      // Gemini generateContent
      const path = `/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      url = channelModel.joinUpstreamUrl(base, path);
      const sep = url.includes('?') ? '&' : '?';
      url = `${url}${sep}key=${encodeURIComponent(key)}`;
      headers = { 'Content-Type': 'application/json' };
      body = JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: { maxOutputTokens: 1 },
      });
    } else {
      // OpenAI-compatible (type 1, custom, new-api, deepseek, etc.)
      url = channelModel.joinUpstreamUrl(base, '/v1/chat/completions');
      headers = {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      };
      body = JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1,
      });
    }

    const res = await fetch(url, { method: 'POST', headers, body });
    const ms = Date.now() - started;
    const text = await res.text();
    await channelModel.updateChannel(c.env, id, {
      test_time: Math.floor(Date.now() / 1000),
      response_time: ms,
    });

    if (!res.ok) {
      let hint = '';
      if (res.status === 404) {
        hint =
          '（常见原因：base_url 已含 /v1 被重复拼接，或渠道类型与上游协议不匹配。' +
          `当前请求 URL: ${url}）`;
      } else if (res.status === 401 || res.status === 403) {
        hint = '（密钥无效或无权访问该模型）';
      }
      const snip = text.replace(/\s+/g, ' ').slice(0, 180);
      return fail(c, `测试失败 HTTP ${res.status}: ${snip}${hint}`);
    }

    const msg = priceWarning ? `测试成功。${priceWarning}` : '测试成功';
    return ok(c, { time: ms, message: msg, url, model }, msg);
  } catch (e) {
    return fail(c, '测试失败: ' + (e as Error).message);
  }
}
export async function testAllChannels(c: AppContext) { return ok(c, null, '批量测试请逐个调用 test/:id'); }
export async function getChannelOps(c: AppContext) {
  // The relay's real retry budget, not a constant: this used to report 3 while
  // relayRequest never retried at all, so the dashboard advertised a fallback
  // policy that did not exist. Same 0-10 range the settings form validates.
  const opts = await loadOptions(c.env);
  const n = Number(opts.RetryTimes);
  return ok(c, { retry_times: Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 10) : 0 });
}
export async function deleteDisabledChannel(c: AppContext) {
  const rows = await channelModel.listChannels(c.env, 0, 10000); let n=0;
  for (const ch of rows.rows) { if (ch.status !== 1) { await channelModel.deleteChannel(c.env, ch.id); n++; } }
  return ok(c, n);
}
/**
 * Ask an upstream which models it serves.
 *
 * Shared by GET /channel/fetch_models/:id (saved channel) and
 * POST /channel/fetch_models (the unsaved form in the add-channel dialog).
 *
 * Anthropic-style upstreams often have no /v1/models at all, and OpenAI-style
 * ones disagree on whether the list lives at /v1/models or /models, so try the
 * plausible paths and use the first that answers with a list. Returning [] for
 * every upstream (which the POST variant used to do unconditionally) surfaced as
 * "fetched 0 models" and made the button look broken.
 */
async function probeUpstreamModels(
  env: Env,
  type: number,
  rawBase: string,
  rawKey: string
): Promise<{ models: string[]; tried: Array<{ url: string; status: number | string }> }> {
  const base = (rawBase || '').trim().replace(/\/+$/, '') || ChannelBaseURLs[type] || '';
  const key = channelModel.firstKey(rawKey || '');
  const tried: Array<{ url: string; status: number | string }> = [];
  if (!base) return { models: [], tried };

  const safe = assertSafeOutboundUrlForEnv(env, base);
  if (!safe.ok) throw new Error(safe.error);

  const isAnthropic = type === ChannelType.Anthropic || /anthropic/i.test(base);
  const isGemini = type === ChannelType.Gemini || /generativelanguage\.googleapis/i.test(base);

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (isAnthropic) {
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
    headers.Authorization = `Bearer ${key}`;
  } else if (!isGemini) {
    headers.Authorization = `Bearer ${key}`;
  }

  const paths = isGemini ? ['/v1beta/models'] : ['/v1/models', '/models'];
  for (const path of paths) {
    let url = channelModel.joinUpstreamUrl(base, path);
    if (isGemini) url += `${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(key)}`;
    let res: Response;
    try {
      res = await fetch(url, { headers });
    } catch (e) {
      tried.push({ url, status: (e as Error).message });
      continue;
    }
    if (!res.ok) {
      tried.push({ url, status: res.status });
      continue;
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      tried.push({ url, status: 'non-JSON response' });
      continue;
    }
    const models = extractModelIds(body);
    if (models.length) return { models, tried };
    tried.push({ url, status: 'empty list' });
  }
  return { models: [], tried };
}

/** Pull model ids out of the various list shapes upstreams use. */
function extractModelIds(body: unknown): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  };
  const list = Array.isArray(body)
    ? body
    : ((body as { data?: unknown[]; models?: unknown[] })?.data ??
      (body as { models?: unknown[] })?.models);
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item === 'string') push(item);
      else if (item && typeof item === 'object') {
        const o = item as { id?: unknown; name?: unknown; model?: unknown };
        // Gemini returns "models/gemini-1.5-pro" in `name`.
        push(
          typeof o.id === 'string'
            ? o.id
            : typeof o.model === 'string'
              ? o.model
              : typeof o.name === 'string'
                ? o.name.replace(/^models\//, '')
                : undefined
        );
      }
    }
  }
  return [...new Set(out)];
}

export async function fetchUpstreamModels(c: AppContext) {
  const ch = await channelModel.getChannelById(c.env, Number(c.req.param('id')));
  if (!ch) return fail(c, '渠道不存在');
  try {
    const { models, tried } = await probeUpstreamModels(
      c.env,
      ch.type,
      channelModel.resolveBaseUrl(ch, ChannelBaseURLs),
      ch.key
    );
    if (!models.length) return fail(c, upstreamProbeError(tried));
    return ok(c, models);
  } catch (e) {
    return fail(c, safeErrorMessage(e));
  }
}

/**
 * Explain why a probe found nothing, listing what was actually tried. Without
 * this the dialog just said "0 models" and gave no way to tell a wrong base_url
 * from a bad key from an upstream that simply has no model list.
 */
function upstreamProbeError(tried: Array<{ url: string; status: number | string }>): string {
  if (!tried.length) return '渠道未配置 base_url，且该类型无默认上游地址';
  const detail = tried.map((t) => `${t.url} → ${t.status}`).join('；');
  return `上游没有返回模型列表（${detail}）。多数 Anthropic 类型的上游不提供 /v1/models，请手动填写模型名。`;
}
/**
 * Fetch one channel's remaining balance from its provider.
 *
 * Every provider exposes this at its own path with its own response shape, so
 * there is no generic way to do it — the Go port keeps a per-type function and
 * returns 尚未实现 for the rest, which is mirrored here. This used to return a
 * flat `{balance: 0}` for every channel, so the dashboard's 余额 column read 0
 * even for providers that report it perfectly well.
 *
 * One outbound call, one D1 read and (only on success) one D1 write, triggered
 * by an explicit admin click.
 */
async function fetchUpstreamBalance(
  env: Env,
  ch: ChannelRow
): Promise<{ balance: number } | { error: string }> {
  const key = channelModel.firstKey(ch.key);
  if (!key) return { error: '渠道密钥为空，请先填写 API Key' };
  const base = channelModel.resolveBaseUrl(ch, ChannelBaseURLs);

  /** GET with the channel's own credential, returning parsed JSON. */
  const get = async (url: string): Promise<unknown> => {
    const safe = assertSafeOutboundUrlForEnv(env, url);
    if (!safe.ok) throw new Error(safe.error);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`上游返回 HTTP ${res.status}${text ? `：${text.slice(0, 200)}` : ''}`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`上游返回的不是 JSON：${text.slice(0, 200)}`);
    }
  };

  const numOf = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  };

  try {
    switch (ch.type) {
      case ChannelType.DeepSeek: {
        // https://api.deepseek.com/user/balance — balance_infos is a list, one
        // entry per currency; the CNY one is what the console shows.
        const body = (await get(`${base || 'https://api.deepseek.com'}/user/balance`)) as {
          balance_infos?: Array<{ currency?: string; total_balance?: string }>;
        };
        const infos = Array.isArray(body.balance_infos) ? body.balance_infos : [];
        const cny = infos.find((b) => b.currency === 'CNY') ?? infos[0];
        if (!cny) return { error: '上游未返回余额信息' };
        const balance = numOf(cny.total_balance);
        if (!Number.isFinite(balance)) return { error: '上游返回的余额无法解析' };
        return { balance };
      }
      case ChannelType.SiliconFlow: {
        const body = (await get(`${base || 'https://api.siliconflow.cn'}/v1/user/info`)) as {
          code?: number;
          message?: string;
          data?: { totalBalance?: string };
        };
        if (body.code !== 20000) return { error: `上游返回 code ${body.code}：${body.message ?? ''}` };
        const balance = numOf(body.data?.totalBalance);
        if (!Number.isFinite(balance)) return { error: '上游返回的余额无法解析' };
        return { balance };
      }
      case ChannelType.OpenRouter: {
        // Credits granted minus credits used.
        const body = (await get(`${base || 'https://openrouter.ai/api'}/v1/credits`)) as {
          data?: { total_credits?: number; total_usage?: number };
        };
        const granted = numOf(body.data?.total_credits);
        const used = numOf(body.data?.total_usage);
        if (!Number.isFinite(granted) || !Number.isFinite(used)) {
          return { error: '上游返回的余额无法解析' };
        }
        return { balance: granted - used };
      }
      case ChannelType.Moonshot: {
        const body = (await get(`${base || 'https://api.moonshot.cn'}/v1/users/me/balance`)) as {
          data?: { available_balance?: number };
        };
        const balance = numOf(body.data?.available_balance);
        if (!Number.isFinite(balance)) return { error: '上游返回的余额无法解析' };
        return { balance };
      }
      case ChannelType.OpenAI:
      case ChannelType.Custom: {
        // The legacy OpenAI dashboard endpoints: hard limit minus usage so far.
        // Long removed from api.openai.com itself, but still what most
        // OpenAI-compatible relays implement, which is why it is the fallback for
        // custom channels.
        if (!base) return { error: '渠道未配置 base_url，无法查询余额' };
        const sub = (await get(`${base}/v1/dashboard/billing/subscription`)) as {
          hard_limit_usd?: number;
          has_payment_method?: boolean;
        };
        const limit = numOf(sub.hard_limit_usd);
        const now = new Date();
        const end = now.toISOString().slice(0, 10);
        const start = sub.has_payment_method
          ? `${end.slice(0, 7)}-01`
          : new Date(now.getTime() - 100 * 86400_000).toISOString().slice(0, 10);
        const usage = (await get(
          `${base}/v1/dashboard/billing/usage?start_date=${start}&end_date=${end}`
        )) as { total_usage?: number };
        const spent = numOf(usage.total_usage);
        if (!Number.isFinite(limit) || !Number.isFinite(spent)) {
          return { error: '上游返回的余额无法解析' };
        }
        // total_usage is in cents.
        return { balance: limit - spent / 100 };
      }
      default:
        return { error: `渠道类型 ${ch.type} 暂不支持余额查询（上游未提供标准接口）` };
    }
  } catch (e) {
    return { error: safeErrorMessage(e) };
  }
}

export async function updateAllChannelsBalance(c: AppContext) {
  // Every channel means one outbound call each, and most types cannot report a
  // balance at all — so only the ones that can are visited, and a failure on one
  // does not abort the rest.
  const { rows } = await channelModel.listChannels(c.env, 0, 100, true);
  let updated = 0;
  for (const ch of rows) {
    if (ch.status !== 1) continue;
    const result = await fetchUpstreamBalance(c.env, ch);
    if ('balance' in result) {
      await channelModel.updateChannel(c.env, ch.id, {
        balance: result.balance,
        balance_updated_time: Math.floor(Date.now() / 1000),
      });
      updated++;
    }
  }
  return ok(c, updated);
}

export async function updateChannelBalance(c: AppContext) {
  const ch = await channelModel.getChannelById(c.env, Number(c.req.param('id')));
  if (!ch) return fail(c, '渠道不存在');
  const result = await fetchUpstreamBalance(c.env, ch);
  if ('error' in result) return fail(c, result.error);
  await channelModel.updateChannel(c.env, ch.id, {
    balance: result.balance,
    balance_updated_time: Math.floor(Date.now() / 1000),
  });
  return ok(c, { balance: result.balance });
}
export async function disableTagChannels(c: AppContext) {
  let body: { tag?: string } = {};
  try {
    body = await c.req.json<{ tag?: string }>();
  } catch {
    /* query fallback */
  }
  const tag = String(body.tag || c.req.query('tag') || '').trim();
  if (!tag) return fail(c, 'tag 不能为空');
  const r = await c.env.DB.prepare('UPDATE channels SET status = 2 WHERE tag = ?')
    .bind(tag)
    .run();
  return ok(c, r.meta.changes || 0, '已禁用');
}
export async function enableTagChannels(c: AppContext) {
  let body: { tag?: string } = {};
  try {
    body = await c.req.json<{ tag?: string }>();
  } catch {
    /* query fallback */
  }
  const tag = String(body.tag || c.req.query('tag') || '').trim();
  if (!tag) return fail(c, 'tag 不能为空');
  const r = await c.env.DB.prepare('UPDATE channels SET status = 1 WHERE tag = ?')
    .bind(tag)
    .run();
  return ok(c, r.meta.changes || 0, '已启用');
}
export async function editTagChannels(c: AppContext) {
  const body = await c.req.json<Record<string, unknown>>();
  const tag = String(body.tag || '').trim();
  if (!tag) return fail(c, 'tag 不能为空');
  const sets: string[] = [];
  const binds: unknown[] = [];
  const map: Record<string, string> = {
    new_tag: 'tag',
    priority: 'priority',
    weight: 'weight',
    models: 'models',
    groups: '"group"',
    group: '"group"',
    model_mapping: 'model_mapping',
    param_override: 'param_override',
    header_override: 'header_override',
  };
  // new_tag renames tag; other fields apply to all channels with this tag
  for (const [k, col] of Object.entries(map)) {
    if (body[k] === undefined || body[k] === null) continue;
    if (k === 'new_tag' && String(body[k]).trim() === '') continue;
    sets.push(`${col} = ?`);
    binds.push(k === 'models' || k === 'group' || k === 'groups' ? asStr(body[k], '') : body[k]);
  }
  if (!sets.length) return fail(c, '没有可更新的字段');
  binds.push(tag);
  const r = await c.env.DB.prepare(
    `UPDATE channels SET ${sets.join(', ')} WHERE tag = ?`
  )
    .bind(...binds)
    .run();
  // rebuild abilities for affected channels
  const { results } = await c.env.DB.prepare('SELECT * FROM channels WHERE tag = ?')
    .bind(body.new_tag != null && String(body.new_tag).trim() ? String(body.new_tag) : tag)
    .all();
  for (const row of results || []) {
    await abilityModel.rebuildAbilitiesForChannel(c.env, row as never);
  }
  return ok(c, r.meta.changes || 0, '更新成功');
}
/**
 * POST /channel/fetch_models — probe an upstream from the unsaved add-channel
 * form (type + key + base_url in the body). Used to return a hardcoded empty
 * array, so the dialog always reported "fetched 0 models".
 */
export async function fetchModels(c: AppContext) {
  let body: { type?: number; key?: string; base_url?: string } = {};
  try {
    body = await c.req.json<{ type?: number; key?: string; base_url?: string }>();
  } catch {
    return fail(c, '参数错误');
  }
  const type = Number(body.type || 0);
  const key = String(body.key || '');
  const base = String(body.base_url || '');
  if (!key.trim() && !base.trim()) return fail(c, '请先填写上游地址和密钥');
  try {
    const { models, tried } = await probeUpstreamModels(c.env, type, base, key);
    if (!models.length) return fail(c, upstreamProbeError(tried));
    return ok(c, models);
  } catch (e) {
    return fail(c, safeErrorMessage(e));
  }
}
export async function batchSetChannelTag(c: AppContext) {
  const body = await c.req.json<{ ids?: number[]; tag?: string | null }>();
  // Capped and de-duplicated: D1 rejects statements with over 100 bound
  // parameters, which surfaced as a bare 500 rather than a useful message.
  const ids = [
    ...new Set((body.ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)),
  ].slice(0, 90);
  if (!ids.length) return fail(c, '请选择渠道');
  const tag = body.tag == null ? null : String(body.tag);
  const ph = ids.map(() => '?').join(',');
  const r = await c.env.DB.prepare(
    `UPDATE channels SET tag = ? WHERE id IN (${ph})`
  )
    .bind(tag, ...ids)
    .run();
  return ok(c, r.meta.changes || 0, '已设置标签');
}
export async function getTagModels(c: AppContext) {
  const tag = String(c.req.query('tag') || '').trim();
  if (!tag) return ok(c, []);
  const { results } = await c.env.DB.prepare(
    'SELECT models FROM channels WHERE tag = ? AND models IS NOT NULL AND models != ""'
  )
    .bind(tag)
    .all<{ models: string }>();
  const set = new Set<string>();
  for (const row of results || []) {
    for (const m of String(row.models || '').split(',')) {
      const t = m.trim();
      if (t) set.add(t);
    }
  }
  return ok(c, [...set]);
}
export async function manageMultiKeys(c: AppContext) {
  // SPA multi-key manage; partial port — reject fake success
  return fail(c, '多密钥高级管理尚未完整实现，请在渠道编辑中直接修改密钥');
}
export async function applyChannelUpstreamModelUpdates(c: AppContext) { return ok(c, true); }
export async function applyAllChannelUpstreamModelUpdates(c: AppContext) { return ok(c, true); }
export async function detectChannelUpstreamModelUpdates(c: AppContext) { return ok(c, []); }
export async function detectAllChannelUpstreamModelUpdates(c: AppContext) { return ok(c, []); }
export async function refreshCodexChannelCredential(c: AppContext) { return fail(c, 'Codex OAuth 未配置'); }
export async function getCodexChannelUsage(c: AppContext) { return ok(c, {}); }
export async function getCodexChannelRateLimitResetCredits(c: AppContext) { return ok(c, {}); }
export async function resetCodexChannelUsage(c: AppContext) { return ok(c, true); }
export async function ollamaPullModel(c: AppContext) { return fail(c, '需可达 Ollama'); }
export async function ollamaPullModelStream(c: AppContext) { return fail(c, '需可达 Ollama'); }
export async function ollamaDeleteModel(c: AppContext) { return fail(c, '需可达 Ollama'); }
export async function ollamaVersion(c: AppContext) { return ok(c, { version: '' }); }
