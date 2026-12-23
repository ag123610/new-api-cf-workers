/**
 * Core relay — OpenAI-compatible upstream proxy with streaming,
 * model mapping, quota consume, multi-channel types.
 * Port of controller.Relay + relay/channel adapters (unified path).
 */
import type { AppContext } from '../common/response';
import { openAIError } from '../common/response';
import * as abilityModel from '../model/ability';
import * as channelModel from '../model/channel';
import * as tokenModel from '../model/token';
import * as userModel from '../model/user';
import * as logModel from '../model/log';
import { ChannelBaseURLs, ChannelType, LogTypeConsume } from '../constant';
import type { ChannelRow, TokenRow, Env } from '../types';
import { assertSafeOutboundUrlForEnv } from '../common/security';
import {
  type CacheUsage,
  emptyCacheUsage,
  mergeCacheUsage,
  parseCacheUsage,
  type RawUsage,
  CACHE_CREATION_1H_MULTIPLIER,
  DEFAULT_CACHE_CREATION_RATIO,
  DEFAULT_CACHE_RATIO,
  DEFAULT_TOOL_PRICES,
  normalizeCacheWriteSplit,
  TOOL_WEB_SEARCH,
  toolPriceFor,
} from '../common/cache_usage';
import {
  claudeRequestToOpenAI,
  openAIResponseToClaude,
  openAIRequestToClaude,
  claudeResponseToOpenAI,
  OpenAIToClaudeStream,
  ClaudeToOpenAIStream,
  type Json,
} from './claude';

export type RelayFormat =
  | 'openai'
  | 'claude'
  | 'gemini'
  | 'embedding'
  | 'image'
  | 'audio'
  | 'rerank'
  | 'responses'
  | 'responses_compact'
  | 'alpha_search'
  | 'realtime';

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  const p = path.startsWith('/') ? path : `/${path}`;
  // avoid double /v1/v1
  if (b.endsWith('/v1') && p.startsWith('/v1/')) {
    return b + p.slice(3);
  }
  if (b.includes('generativelanguage.googleapis.com') && p.startsWith('/v1/')) {     if (b.endsWith('/v1beta')) return b + '/openai' + p.slice(3);     if (b.endsWith('/v1beta/openai')) return b + p.slice(3);     if (!b.includes('/v1beta')) return b + '/v1beta/openai' + p.slice(3);   }   return b + p;
}

function guardUpstreamUrl(env: Env, url: string): string | null {
  const r = assertSafeOutboundUrlForEnv(env, url);
  return r.ok ? null : r.error;
}

function applyModelMapping(ch: ChannelRow, model: string): string {
  if (!ch.model_mapping) return model;
  try {
    const map = JSON.parse(ch.model_mapping) as Record<string, string>;
    return map[model] || model;
  } catch {
    return model;
  }
}

/** Wire protocol an upstream channel actually speaks. */
export type UpstreamProtocol = 'openai' | 'claude' | 'gemini';

/**
 * Channel types that host an Anthropic-compatible endpoint of their own, and the
 * path it lives at under the channel's base URL.
 *
 * These providers accept a Claude-shaped body verbatim, so a Claude client should
 * be forwarded untouched instead of being translated into Chat Completions.
 * Translating cost real capability: server-side tools (`web_search`, `web_fetch`)
 * have no Chat Completions equivalent, so they were dropped and the model
 * answered without ever searching — while the client kept showing an empty search
 * result. Reasoning models were worse off still, since the reasoning stream had to
 * survive a round trip through a protocol that names it differently.
 *
 * Mirrors GetRequestURL in the Go port's per-channel adaptors, e.g.
 * relay/channel/deepseek/adaptor.go returns `{base}/anthropic/v1/messages` for
 * RelayFormatClaude.
 */
const NATIVE_CLAUDE_PATHS: Record<number, string> = {
  [ChannelType.DeepSeek]: '/anthropic/v1/messages',
  [ChannelType.Moonshot]: '/anthropic/v1/messages',
};

/** Does this channel serve Claude-shaped requests itself? */
function hasNativeClaudePath(ch: ChannelRow): boolean {
  return ch.type === ChannelType.Anthropic || NATIVE_CLAUDE_PATHS[ch.type] != null;
}

/**
 * What protocol to speak to this channel for a request in `format`.
 *
 * Depends on the client format, not only on the channel: a provider can host both
 * an OpenAI-compatible and an Anthropic-compatible surface, and the right answer
 * is whichever matches what the caller already sent.
 */
function upstreamProtocol(ch: ChannelRow, format?: RelayFormat): UpstreamProtocol {
  if (ch.type === ChannelType.Anthropic) return 'claude';
  if (ch.type === ChannelType.Gemini) return 'gemini';
  if (format === 'claude' && NATIVE_CLAUDE_PATHS[ch.type] != null) return 'claude';
  return 'openai';
}

/**
 * Which body translation to run, given what the client speaks and what the
 * channel speaks. Previously the relay forwarded bodies verbatim, so a Claude
 * request against an OpenAI channel was POSTed to api.openai.com/v1/messages
 * and came back as an empty 404.
 */
export type Conversion = 'none' | 'claude->openai' | 'openai->claude';

function planConversion(format: RelayFormat, proto: UpstreamProtocol): Conversion {
  const clientSpeaksClaude = format === 'claude';
  if (clientSpeaksClaude && proto === 'openai') return 'claude->openai';
  if (!clientSpeaksClaude && proto === 'claude' && isChatLike(format)) return 'openai->claude';
  return 'none';
}

/** Only chat-shaped requests can be translated; images/audio/rerank cannot. */
function isChatLike(format: RelayFormat): boolean {
  return format === 'openai' || format === 'claude';
}

function buildUpstream(
  ch: ChannelRow,
  path: string,
  format: RelayFormat,
  proto: UpstreamProtocol = upstreamProtocol(ch, format)
): { url: string; headers: Record<string, string> } {
  const base = channelModel.resolveBaseUrl(ch, ChannelBaseURLs);
  const key = channelModel.firstKey(ch.key);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  // Azure
  if (ch.type === ChannelType.Azure) {
    // settings may contain api-version
    let apiVersion = '2024-02-15-preview';
    try {
      const s = JSON.parse(ch.settings || '{}') as { api_version?: string };
      if (s.api_version) apiVersion = s.api_version;
    } catch { /* ignore */ }
    headers['api-key'] = key;
    const url = joinUrl(base, path) + (path.includes('?') ? '&' : '?') + `api-version=${apiVersion}`;
    return { url, headers };
  }

  // Anthropic — keyed off the channel type only. Keying off the client format
  // used to send Claude-shaped requests to OpenAI hosts with an x-api-key.
  if (ch.type === ChannelType.Anthropic) {
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
    const url = joinUrl(base || 'https://api.anthropic.com', path);
    return { url, headers };
  }

  // A provider's own Anthropic-compatible surface. It expects Anthropic's auth
  // header, not the Bearer token its OpenAI surface takes — DeepSeek documents
  // x-api-key as the supported one — and both headers are sent because some
  // providers accept only one of them.
  if (proto === 'claude' && NATIVE_CLAUDE_PATHS[ch.type] != null) {
    headers['x-api-key'] = key;
    headers.Authorization = `Bearer ${key}`;
    headers['anthropic-version'] = '2023-06-01';
    if (ch.header_override) {
      try {
        Object.assign(headers, JSON.parse(ch.header_override) as Record<string, string>);
      } catch { /* ignore */ }
    }
    return { url: joinUrl(base, path), headers };
  }

  // Gemini native
  if (ch.type === ChannelType.Gemini && format === 'gemini') {
    const url = joinUrl(base || ChannelBaseURLs[24]!, path);
    const sep = url.includes('?') ? '&' : '?';
    return { url: `${url}${sep}key=${encodeURIComponent(key)}`, headers };
  }

  // Cloudflare AI gateway style
  if (ch.type === ChannelType.Cloudflare) {
    headers.Authorization = `Bearer ${key}`;
    return { url: joinUrl(base, path), headers };
  }

  // Default OpenAI-compatible (OpenAI, DeepSeek, OpenRouter, SiliconFlow, Moonshot, Xai, Mistral, Custom, ...)
  headers.Authorization = `Bearer ${key}`;
  if (ch.openai_organization) {
    headers['OpenAI-Organization'] = ch.openai_organization;
  }
  // header override
  if (ch.header_override) {
    try {
      const ov = JSON.parse(ch.header_override) as Record<string, string>;
      Object.assign(headers, ov);
    } catch { /* ignore */ }
  }
  return { url: joinUrl(base || 'https://api.openai.com', path), headers };
}

function pathForRequest(
  c: AppContext,
  format: RelayFormat,
  conversion: Conversion,
  ch: ChannelRow
): string {
  const url = new URL(c.req.url);
  let path = url.pathname;
  // playground
  if (path.startsWith('/pg/')) path = path.replace('/pg/', '/v1/');
  // A translated body must go to the endpoint of the protocol it now speaks.
  if (conversion === 'claude->openai') return '/v1/chat/completions';
  if (conversion === 'openai->claude') return '/v1/messages';
  if (format === 'claude') {
    // A provider that hosts an Anthropic-compatible surface alongside its own
    // usually puts it on a sub-path — DeepSeek serves /anthropic/v1/messages and
    // 404s on /v1/messages. Sending the untranslated body to the wrong path is
    // why a Claude client got nothing back from such a channel.
    const native = NATIVE_CLAUDE_PATHS[ch.type];
    if (native) {
      // Preserve the sub-resource the caller asked for, e.g. count_tokens.
      const suffix = path.replace(/^.*\/v1\/messages/, '');
      return native + suffix;
    }
    if (!path.includes('/messages')) return '/v1/messages';
  }
  return path;
}

/**
 * Choose the channels that can serve this request, best first.
 *
 * Returns the whole candidate list rather than one channel so a caller retrying
 * a failed upstream can walk to the next one without another D1 query (see
 * relayRequest). The model-permission check reads the token out of the request
 * context — token auth already loaded that row, so re-reading it here was one
 * wasted D1 read on every single relay call.
 */
async function selectChannel(
  c: AppContext,
  model: string
): Promise<{ candidates: ChannelRow[]; group: string } | Response> {
  const group = c.get('usingGroup') || c.get('userGroup') || c.get('tokenGroup') || 'default';
  let tryGroup = group || 'default';
  if (tryGroup === 'auto' || tryGroup === '') tryGroup = 'default';

  if (c.get('tokenModelLimitEnabled')) {
    const limits = c.get('tokenModelLimit') || {};
    // An enabled limit that lists nothing has always meant "no restriction"
    // (see tokenAllowsModel); only a non-empty list actually filters.
    if (Object.keys(limits).length > 0 && !limits[model]) {
      return openAIError(
        c,
        `Model ${model} is not allowed for this token`,
        'invalid_request_error',
        403
      );
    }
  }

  // prefer channel forced by context
  const forcedId = c.get('channelId');
  if (forcedId) {
    const ch = await channelModel.getChannelById(c.env, forcedId);
    if (ch) return { candidates: [ch], group: tryGroup };
  }

  const candidates = await abilityModel.pickChannelCandidates(c.env, tryGroup, model);
  if (candidates.length) return { candidates, group: tryGroup };

  // try default group fallback
  if (tryGroup !== 'default') {
    const fallback = await abilityModel.pickChannelCandidates(c.env, 'default', model);
    if (fallback.length) return { candidates: fallback, group: 'default' };
  }
  return openAIError(c, `无可用渠道 for model ${model} (group=${tryGroup})`, 'new_api_error', 503);
}

function estimateTokensFromMessages(body: Record<string, unknown>): number {
  try {
    let chars = 0;
    // Anthropic carries the system prompt outside `messages`.
    if (typeof body.system === 'string') chars += body.system.length;
    else if (body.system != null) chars += JSON.stringify(body.system).length;
    const msgs = body.messages as Array<{ content?: unknown }> | undefined;
    if (!Array.isArray(msgs)) return chars ? Math.max(1, Math.ceil(chars / 4)) : 100;
    for (const m of msgs) {
      if (typeof m.content === 'string') chars += m.content.length;
      else chars += JSON.stringify(m.content || '').length;
    }
    return Math.max(1, Math.ceil(chars / 4));
  } catch {
    return 100;
  }
}

/**
 * Did the client ask for a usage report on its stream?
 *
 * OpenAI spells this `stream_options.include_usage`. Anthropic has no
 * equivalent — its streams always carry usage — so on a converted stream the
 * flag decides whether to synthesise OpenAI's usage-only trailing chunk.
 */
function wantsStreamUsage(body: Record<string, unknown>): boolean {
  const so = body.stream_options;
  return !!so && typeof so === 'object' && (so as Record<string, unknown>).include_usage === true;
}

/**
 * Channel types whose upstream honours `stream_options.include_usage`.
 *
 * An OpenAI-protocol upstream reports NO usage at all on a stream unless asked,
 * so without this the relay had nothing to bill from and fell back to its own
 * estimate — which is how a 59k-token conversation was logged as 116 prompt
 * tokens and a hardcoded 16 completion tokens per call, with the prompt cache
 * invisible. Mirrors streamSupportedChannels in the Go port's
 * relay/common/relay_info.go; a type not listed here is left alone, because an
 * upstream that does not recognise the field may reject the whole request.
 */
const STREAM_USAGE_CHANNELS = new Set<number>([
  ChannelType.OpenAI,
  ChannelType.Azure,
  ChannelType.Ollama,
  ChannelType.Anthropic,
  ChannelType.Gemini,
  ChannelType.Zhipu,
  ChannelType.Ali,
  ChannelType.Baidu,
  ChannelType.Moonshot,
  ChannelType.SiliconFlow,
  ChannelType.DeepSeek,
  ChannelType.VolcEngine,
  ChannelType.Xai,
  ChannelType.MiniMax,
  ChannelType.Aws,
  ChannelType.Cloudflare,
  ChannelType.Codex,
  ChannelType.AdvancedCustom,
]);

/**
 * Rough count of the characters an upstream actually streamed back.
 *
 * Only used when the upstream reported no usage of its own — the alternative was
 * a hardcoded 16 completion tokens for every stream, which billed a 4000-token
 * answer and a one-word answer identically. Scans for the content field of
 * either protocol with plain indexOf rather than parsing each frame: a stream can
 * carry hundreds of frames and the Free plan's per-request CPU budget is 10ms, so
 * JSON.parse per frame is not affordable here.
 *
 * A pattern split across a chunk boundary is missed, and an escape like `\n`
 * counts as two characters. Both are acceptable in a figure that only ever
 * substitutes for a missing report.
 */
function countStreamedChars(chunk: string): number {
  let chars = 0;
  for (const marker of ['"content":"', '"text":"', '"thinking":"', '"reasoning_content":"']) {
    let i = chunk.indexOf(marker);
    while (i !== -1) {
      const start = i + marker.length;
      // Stop at the first unescaped quote.
      let j = start;
      while (j < chunk.length) {
        if (chunk[j] === '"' && chunk[j - 1] !== '\\') break;
        j++;
      }
      chars += j - start;
      i = chunk.indexOf(marker, j);
    }
  }
  return chars;
}

/**
 * Turn a streamed character count into a token estimate.
 *
 * Same ~4 chars/token rule the prompt estimator uses. Deliberately crude: it
 * only ever stands in for a usage report the upstream did not send.
 */
function estimateTokensFromChars(chars: number): number {
  return chars > 0 ? Math.max(1, Math.ceil(chars / 4)) : 1;
}

/**
 * Is this OpenAI SSE frame the usage-only trailer, carrying no content?
 *
 * `include_usage` makes an upstream append a frame whose `choices` is empty and
 * whose only payload is `usage`. When the relay asked for that frame and the
 * caller did not, it must not reach the caller — some clients treat a
 * choices-less chunk as malformed. A frame that has both usage and content
 * (which is how several gateways report) is content first and stays.
 */
function isUsageOnlyFrame(data: string): boolean {
  try {
    const j = JSON.parse(data) as { choices?: unknown[]; usage?: unknown };
    return !!j.usage && Array.isArray(j.choices) && j.choices.length === 0;
  } catch {
    return false;
  }
}

/**
 * Rewrite the `developer` role to `system` in an OpenAI-shaped body.
 *
 * OpenAI renamed the system role to `developer` for its reasoning models, and
 * clients now send whichever their own defaults use — Codex and several IDE
 * agents send `developer` for any gpt-5-ish model name. Most OpenAI-compatible
 * upstreams only implement `system` and reject the other outright:
 *
 *   unknown variant `developer`, expected one of `system`, `user`, `assistant`, `tool`
 *
 * which is a 400 the caller can do nothing about, since they did not choose the
 * upstream. The rename went one way only: `system` is still accepted everywhere,
 * including by the models that prefer `developer` (OpenAI converts it internally),
 * so downgrading is safe for every upstream while the reverse is not. That is why
 * this does not mirror the Go port's model-name table — that table decides what
 * OpenAI itself wants, which is the wrong question for a relay pointed at
 * arbitrary providers.
 *
 * Returns the body unchanged when there is nothing to rename, so a request that
 * was already fine is forwarded byte-for-byte.
 */
function normalizeSystemRole(bodyText: string): string {
  // Cheap reject before parsing: most bodies have nothing to change.
  if (!bodyText.includes('"developer"')) return bodyText;
  try {
    const b = JSON.parse(bodyText) as {
      messages?: Array<{ role?: unknown }>;
      input?: Array<{ role?: unknown }>;
    };
    let changed = false;
    // `messages` is Chat Completions; `input` is the Responses API, which carries
    // the same roles on its input items.
    for (const list of [b.messages, b.input]) {
      if (!Array.isArray(list)) continue;
      for (const msg of list) {
        if (msg && typeof msg === 'object' && msg.role === 'developer') {
          msg.role = 'system';
          changed = true;
        }
      }
    }
    return changed ? JSON.stringify(b) : bodyText;
  } catch {
    return bodyText;
  }
}

/**
 * Bill a finished request and write its consume log.
 *
 * Applies the configured ratios rather than charging one quota unit per token:
 * `(prompt*modelRatio + completion*modelRatio*completionRatio) * groupRatio`,
 * or the flat per-request `ModelPrice` when one is set for the model. Without
 * this, everything set in 「模型倍率 / 分组倍率」 was ignored — a model priced at
 * ratio 5 in a group at ratio 0.1 still cost exactly its token count, so the
 * dashboard's cost column and the deducted balance disagreed with the settings.
 *
 * Prompt-cache tokens are billed in their own buckets (see common/cache_usage.ts
 * for how the two protocols report them): a cache read at `cacheRatio` and a
 * cache write at `cacheCreationRatio`, both relative to modelRatio. Charging
 * them at the full input rate — which is what happened before, since the cached
 * count was folded into promptTokens — erased the entire saving a cache exists
 * for. A write with a 1-hour TTL costs more than the 5-minute default, so that
 * slice is charged at `cacheCreationRatio1h` when the upstream breaks it out.
 */
async function settleQuota(
  c: AppContext,
  opts: {
    model: string;
    channel: ChannelRow;
    group: string;
    usage: CacheUsage;
    useTimeMs: number;
    /**
     * Milliseconds until the first content frame reached the caller, or null when
     * that is not knowable (a non-streamed reply, or a stream that produced
     * nothing). Surfaces in the log as `other.frt`, which the dashboard renders
     * as 首字 next to the total duration.
     */
    firstByteMs?: number | null;
    isStream: boolean;
    preConsumed: number;
  }
) {
  const {
    modelRatio,
    completionRatio,
    groupRatio,
    modelPrice,
    quotaPerUnit,
    cacheRatio,
    cacheCreationRatio,
    cacheCreationRatio1h,
  } = await loadBillingRatios(c.env, opts.model, opts.group);

  const u = opts.usage;

  // A 1h write is priced above the 5m default, so the two slices are charged
  // separately — and the same split feeds the log, so the explanation of a
  // charge always adds up to the charge. Running it through the normaliser
  // again covers a CacheUsage that reached here without one (an upstream that
  // reported only a flat total, or a converter that tracked only the total):
  // everything unattributed lands in the 5m slice, which is billed at the flat
  // rate, so such a request costs exactly what it did before TTLs existed.
  const { write5m, write1h } = normalizeCacheWriteSplit(
    u.cacheWrite,
    u.cacheWrite5m,
    u.cacheWrite1h
  );
  const cacheWriteTokens = write5m + write1h;
  const totalTokens = u.prompt + u.completion + u.cacheRead + cacheWriteTokens;

  // Provider-run tools (a web search the model performed on its own) are charged
  // per call, not per token, so the surcharge is computed separately and added on
  // top — including on a per-request ModelPrice, where the tokens are free but the
  // search still costs the provider money. Prices are per 1000 calls.
  const toolPrices = await loadToolPrices(c.env);
  const toolCharges: Array<{ name: string; count: number; price: number }> = [];
  let toolSurcharge = 0;
  for (const [name, count] of Object.entries(u.toolCalls ?? {})) {
    if (!(count > 0)) continue;
    const price = toolPriceFor(toolPrices, name, opts.model);
    if (!(price > 0)) continue;
    toolCharges.push({ name, count, price });
    toolSurcharge += (price * count) / 1000 * quotaPerUnit * groupRatio;
  }

  let quota: number;
  if (modelPrice != null) {
    // Per-request pricing: ModelPrice is in USD, quota is in units.
    quota = Math.round(modelPrice * quotaPerUnit * groupRatio);
  } else {
    quota = Math.round(
      (u.prompt * modelRatio +
        u.completion * modelRatio * completionRatio +
        u.cacheRead * modelRatio * cacheRatio +
        write5m * modelRatio * cacheCreationRatio +
        write1h * modelRatio * cacheCreationRatio1h) *
        groupRatio
    );
  }
  quota += Math.round(toolSurcharge);
  // A request can carry zero tokens and still be billable through a tool call,
  // so the floor is applied to the combined figure.
  if (quota < 1 && (totalTokens > 0 || toolCharges.length > 0)) quota = 1;
  if (quota < 0) quota = 0;

  const userId = c.get('userId') || 0;
  const tokenId = c.get('tokenId');

  // `other` is a JSON blob the dashboard's log detail parses to explain a
  // charge; these are the exact field names it reads (cache rows only render
  // when one of the *_tokens counts is above zero).
  const other: Record<string, number | boolean> = {
    model_ratio: modelRatio,
    completion_ratio: completionRatio,
    group_ratio: groupRatio,
  };
  // Time to first content, in ms. The log page reads `frt` and shows it next to
  // the total duration; with the field missing it rendered N/A on every row.
  if (opts.firstByteMs != null && opts.firstByteMs >= 0) other.frt = opts.firstByteMs;
  if (modelPrice != null) other.model_price = modelPrice;
  // The log UI gates each tool row on a `<tool>` flag plus its call count, so
  // both go out under the names it reads.
  for (const { name, count, price } of toolCharges) {
    other[name] = true;
    other[`${name}_call_count`] = count;
    other[`${name}_price`] = price;
  }
  if (u.cacheRead > 0) {
    other.cache_tokens = u.cacheRead;
    other.cache_ratio = cacheRatio;
  }
  if (cacheWriteTokens > 0) {
    // cache_creation_tokens is the count as reported; cache_write_tokens is the
    // normalised one the charge was actually computed from. They differ only
    // when an upstream's TTL slices disagree with its own total, and the log UI
    // prefers the slices, so what is displayed always matches what was billed.
    other.cache_creation_tokens = u.cacheWrite;
    other.cache_creation_ratio = cacheCreationRatio;
    other.cache_write_tokens = cacheWriteTokens;
    other.cache_creation_tokens_5m = write5m;
    other.cache_creation_ratio_5m = cacheCreationRatio;
    if (write1h > 0) {
      other.cache_creation_tokens_1h = write1h;
      other.cache_creation_ratio_1h = cacheCreationRatio1h;
    }
  }

  const cacheNote =
    u.cacheRead > 0 || cacheWriteTokens > 0
      ? `，缓存读取 ${u.cacheRead} tokens（倍率 ${cacheRatio}），缓存写入 ${cacheWriteTokens} tokens（倍率 ${cacheCreationRatio}${
          write1h > 0 ? `，其中 1 小时 ${write1h} tokens 倍率 ${cacheCreationRatio1h}` : ''
        }）`
      : '';
  const toolNote = toolCharges.length
    ? '，' +
      toolCharges
        .map(({ name, count, price }) => `${name} ${count} 次（单价 ${price}/1K 次）`)
        .join('，')
    : '';

  // One batch for the whole settlement. These used to be four sequential
  // statements plus a getTokenById to re-read a row token auth had already
  // loaded; the read is now unnecessary (only the id and the unlimited flag are
  // needed, both in context) and the writes share a single round trip. Row
  // count is unchanged — this is about D1 queries and latency, not rows.
  const stmts: D1PreparedStatement[] = [];
  if (userId > 0) {
    stmts.push(userModel.postConsumeUserQuotaStmt(c.env, userId, opts.preConsumed, quota));
  }
  if (tokenId && quota > 0) {
    stmts.push(
      tokenModel.consumeTokenQuotaStmt(c.env, tokenId, c.get('tokenUnlimited') === true, quota)
    );
  }
  // used_quota needs an increment, which updateChannel cannot express; calling
  // it with an empty field map only cost an extra D1 read per relay request.
  stmts.push(
    c.env.DB.prepare('UPDATE channels SET used_quota = used_quota + ? WHERE id = ?').bind(
      quota,
      opts.channel.id
    )
  );
  stmts.push(
    logModel.insertLogStmt(c.env, {
      type: LogTypeConsume,
      user_id: userId,
      username: c.get('username') || '',
      token_name: c.get('tokenName') || '',
      model_name: opts.model,
      quota,
      prompt_tokens: u.prompt,
      completion_tokens: u.completion,
      use_time: Math.round(opts.useTimeMs / 1000),
      is_stream: opts.isStream ? 1 : 0,
      channel: opts.channel.id,
      group: opts.group,
      ip: c.req.header('CF-Connecting-IP') || '',
      request_id: c.get('requestId') || '',
      other: JSON.stringify(other),
      content:
        modelPrice != null
          ? `按次计费 ${modelPrice}，分组倍率 ${groupRatio}${cacheNote}${toolNote}`
          : `模型倍率 ${modelRatio}，补全倍率 ${completionRatio}，分组倍率 ${groupRatio}${cacheNote}${toolNote}`,
    })
  );
  await c.env.DB.batch(stmts);
}

/**
 * Read the billing ratios that apply to (model, group) from the options table.
 *
 * Kept local to the relay and driven by the group actually chosen for this
 * request, rather than reusing common/quota.ts's context-based helpers: those
 * read `usingGroup`/`originalModel` off the context, which the fallback in
 * selectChannel can leave pointing at a different group than the one that
 * served the request.
 */
/**
 * Per-call prices for provider-run tools, merged over the built-in defaults.
 *
 * Reads the same option the 「工具价格」 settings page writes, so a price changed
 * there takes effect without a redeploy. Uses the already-cached options row, so
 * this costs no extra D1 read.
 */
async function loadToolPrices(env: Env): Promise<Record<string, number>> {
  const { loadOptions } = await import('../common/options');
  const opts = await loadOptions(env);
  try {
    const raw = JSON.parse(opts['tool_price_setting.prices'] || '{}') as unknown;
    // The settings page stores either the map itself or {prices: {...}}.
    const obj =
      raw && typeof raw === 'object' && 'prices' in (raw as Record<string, unknown>)
        ? (raw as { prices?: unknown }).prices
        : raw;
    if (obj && typeof obj === 'object') {
      return { ...DEFAULT_TOOL_PRICES, ...(obj as Record<string, number>) };
    }
  } catch {
    /* malformed config must not stop a request from being billed */
  }
  return DEFAULT_TOOL_PRICES;
}

async function loadBillingRatios(
  env: Env,
  model: string,
  group: string
): Promise<{
  modelRatio: number;
  completionRatio: number;
  groupRatio: number;
  modelPrice: number | null;
  quotaPerUnit: number;
  cacheRatio: number;
  cacheCreationRatio: number;
  cacheCreationRatio1h: number;
}> {
  const { loadOptions } = await import('../common/options');
  const opts = await loadOptions(env);
  const num = (v: unknown, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const parse = (raw: string | undefined): Record<string, number> => {
    try {
      const v = JSON.parse(raw || '{}');
      return v && typeof v === 'object' ? (v as Record<string, number>) : {};
    } catch {
      return {};
    }
  };
  const mr = parse(opts.ModelRatio);
  const cr = parse(opts.CompletionRatio);
  const gr = parse(opts.GroupRatio);
  const mp = parse(opts.ModelPrice);
  const cacheR = parse(opts.CacheRatio);
  const cacheCreateR = parse(opts.CreateCacheRatio);
  const cacheCreationRatio = num(cacheCreateR[model], DEFAULT_CACHE_CREATION_RATIO);
  return {
    modelRatio: num(mr[model], 1),
    completionRatio: num(cr[model], 1),
    groupRatio: num(gr[group] ?? gr.default, 1),
    // 0 is a valid "free" price, so only an absent key means "not priced".
    modelPrice: Object.prototype.hasOwnProperty.call(mp, model) ? Number(mp[model]) : null,
    quotaPerUnit: num(env.QUOTA_PER_UNIT, 500000),
    // Both are relative to modelRatio, so a model's own price still drives the
    // absolute cost. See common/cache_usage.ts for where the defaults come from.
    cacheRatio: num(cacheR[model], DEFAULT_CACHE_RATIO),
    cacheCreationRatio,
    cacheCreationRatio1h: cacheCreationRatio * CACHE_CREATION_1H_MULTIPLIER,
  };
}

/**
 * Take a channel out of rotation when the upstream rejects its credential.
 *
 * A revoked key keeps being rejected, and with several channels serving the same
 * model the weighted pick kept landing on the dead one — so a fraction of
 * requests failed at random with no indication which channel was at fault.
 * Disabling drops its ability rows, so the next request routes to a working
 * channel instead.
 *
 * Deliberately conservative, because disabling the wrong channel can take the
 * whole relay offline:
 *  - 401 always counts; no provider returns it for a healthy key.
 *  - 403 only when the body does NOT look like a Cloudflare/WAF interstitial.
 *    Those are edge responses, not the provider's verdict on the key, and they
 *    clear on their own.
 * Gated on `AutomaticDisableChannelEnabled` so it can be turned off. Never
 * throws: this runs while building an error response.
 */
async function disableChannelOnAuthFailure(
  c: AppContext,
  ch: ChannelRow,
  status: number,
  body: string
): Promise<boolean> {
  try {
    const { loadOptions, parseBool } = await import('../common/options');
    const opts = await loadOptions(c.env);
    if (!parseBool(opts.AutomaticDisableChannelEnabled, true)) return false;
    if (status === 403) {
      const looksLikeEdgeBlock =
        /<!doctype html|cloudflare|attention required|cf-error|just a moment/i.test(body);
      if (looksLikeEdgeBlock || !body.trim()) return false;
    }
    await channelModel.updateChannelStatus(c.env, ch.id, 2, `upstream ${status}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Should a failed upstream attempt be retried on a different channel?
 *
 * The ranges are the Go port's defaults (AutomaticRetryStatusCodeRanges): retry
 * 1xx, 3xx, 401-407, 409-499, 500-503, 505-523, 525-599. The exclusions matter
 * more than the inclusions:
 *  - 2xx never retries, it succeeded.
 *  - 400 is the caller's own malformed request; another channel rejects it too.
 *  - 408 / 504 / 524 are timeouts. The upstream may well have started work, and
 *    on the Free plan a second slow attempt risks the per-request CPU budget.
 * A status outside 100-599 means the transport failed rather than the provider
 * answering, which is worth another channel.
 */
function shouldRetryStatus(status: number): boolean {
  if (status < 100 || status > 599) return true;
  if (status >= 200 && status < 300) return false;
  if (status === 400 || status === 408 || status === 504 || status === 524) return false;
  return true;
}

/**
 * How many extra channels a failed request may fall back to.
 *
 * Read from the `RetryTimes` option, which the dashboard exposes under 系统设置
 * → 路由可靠性 → 重试设置 and validates as 0-10; the same range is honoured here
 * so the setting means what the form says. It was previously read by nothing at
 * all, while /api/channel/ops reported a hardcoded 3, so the dashboard claimed a
 * retry policy the relay did not implement.
 *
 * The real bound is usually the channel count: a request can only fall back to
 * another channel that serves the same model.
 */
async function loadRetryTimes(env: Env): Promise<number> {
  try {
    const { loadOptions } = await import('../common/options');
    const opts = await loadOptions(env);
    const n = Number(opts.RetryTimes);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(Math.floor(n), 10);
  } catch {
    return 0;
  }
}

export async function relayRequest(c: AppContext, format: RelayFormat = 'openai') {
  const started = Date.now();
  let bodyText = '';
  let body: Record<string, unknown> = {};

  const contentType = c.req.header('Content-Type') || '';
  if (contentType.includes('multipart/form-data')) {
    // audio etc — forward raw
    bodyText = '';
  } else {
    bodyText = await c.req.text();
    try {
      body = bodyText ? JSON.parse(bodyText) : {};
    } catch {
      return openAIError(c, 'Invalid JSON body', 'invalid_request_error', 400);
    }
  }

  // param override merge later
  let model = String(body.model || c.req.query('model') || '');
  // gemini path: /v1beta/models/xxx:generateContent
  if (!model) {
    const path = new URL(c.req.url).pathname;
    const m = path.match(/models\/([^/:]+)/);
    if (m) model = decodeURIComponent(m[1]!);
  }
  if (!model && format !== 'audio') {
    return openAIError(c, 'model is required', 'invalid_request_error', 400);
  }

  const selected = await selectChannel(c, model || 'default');
  if (selected instanceof Response) return selected;
  const { candidates, group } = selected;

  // Model mapping and param_override are per-channel, so the request body is
  // rebuilt from this original for each attempt rather than mutated in place —
  // otherwise a retry would send the previous channel's overrides.
  const originalBody = body;
  const originalBodyText = bodyText;

  const isStream = !!body.stream;
  // Scale the upfront hold by the model/group ratios too, otherwise an account
  // whose balance only covers the raw token count passes this check and then
  // goes negative at settlement, where the real (ratio-applied) charge lands.
  // Priced off the first candidate; a retry lands on the same model, and any
  // difference is reconciled at settlement anyway.
  const rawEstimate = Math.max(estimateTokensFromMessages(body) + 16, 50);
  const preRatios = await loadBillingRatios(
    c.env,
    applyModelMapping(candidates[0]!, model) || model,
    group
  );
  const preEstimate =
    preRatios.modelPrice != null
      ? Math.max(1, Math.round(preRatios.modelPrice * preRatios.quotaPerUnit * preRatios.groupRatio))
      : Math.max(1, Math.round(rawEstimate * preRatios.modelRatio * preRatios.groupRatio));
  const userId = c.get('userId') || 0;

  // A capped token's remaining balance is its whole point, so it is checked
  // BEFORE the upstream call, not just settled after. Token auth only rejected
  // an already-exhausted token, which let a token with 100 left run a
  // 50000-quota request and go negative — one oversized request could breach the
  // cap outright.
  //
  // This reads the figure token auth put in the context rather than reserving it
  // in the row (which is what the Go TryReserveTokenQuota does): an atomic
  // reserve would add a D1 write to every single relay call, and on the free
  // plan rows-written is the binding limit. The tradeoff is that two requests
  // racing on the same token can both pass this check; settlement still deducts
  // both, so the row goes negative and tokenIsValid rejects the next call.
  if (c.get('tokenUnlimited') !== true && c.get('tokenId')) {
    const remain = c.get('tokenRemainQuota') ?? 0;
    if (remain < preEstimate) {
      return openAIError(c, '令牌额度不足', 'insufficient_quota', 403);
    }
  }

  // pre-consume
  const preOk = await userModel.preConsumeUserQuota(c.env, userId, preEstimate);
  if (!preOk) {
    return openAIError(c, 'Insufficient user quota', 'insufficient_quota', 403);
  }

  // A failed upstream can fall back to another channel serving the same model.
  // The candidate list came out of the ONE query selectChannel already ran, so
  // retrying costs no further D1 reads — only the extra upstream call, which is
  // why it stays off (RetryTimes = 0) unless an operator asks for it. A single
  // candidate has nothing to fall back to.
  const maxAttempts =
    candidates.length > 1
      ? Math.min(candidates.length, (await loadRetryTimes(c.env)) + 1)
      : 1;
  const attempted: number[] = [];

  // Each attempt targets one channel. Everything downstream of the channel
  // choice — model mapping, param_override, protocol translation, the upstream
  // URL and headers — is rebuilt per attempt from the untouched original body,
  // because those are all per-channel settings.
  let lastFailure: Response | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const ch = candidates[attempt]!;
    attempted.push(ch.id);
    const isLastAttempt = attempt + 1 >= maxAttempts;

    body = originalBody;
    bodyText = originalBodyText;
    const mappedModel = applyModelMapping(ch, model);
    if (mappedModel !== model && body.model) {
      body = { ...body, model: mappedModel };
      bodyText = JSON.stringify(body);
    }

    // param_override
    if (ch.param_override && bodyText) {
      try {
        const ov = JSON.parse(ch.param_override) as Record<string, unknown>;
        body = { ...body, ...ov, model: body.model };
        bodyText = JSON.stringify(body);
      } catch { /* ignore */ }
    }

    // Translate the body when the client protocol and the channel protocol differ.
    // `proto` depends on the client format too: a provider hosting both an
    // OpenAI- and an Anthropic-compatible surface should be spoken to in whichever
    // one the caller already used, so nothing has to be translated away.
    const proto = upstreamProtocol(ch, format);
    const conversion = planConversion(format, proto);
    if (conversion === 'claude->openai') {
      bodyText = JSON.stringify(claudeRequestToOpenAI(body as Json));
    } else if (conversion === 'openai->claude') {
      bodyText = JSON.stringify(openAIRequestToClaude(body as Json));
    }

    // Rename the `developer` role to `system` for OpenAI-protocol upstreams. A
    // client sending the newer spelling got a bare 400 from providers that only
    // implement `system`, with nothing it could act on.
    if (proto === 'openai') {
      bodyText = normalizeSystemRole(bodyText);         if (['generativelanguage.googleapis.com','integrate.api.nvidia.com','openrouter.ai'].some((h) => (channelModel.resolveBaseUrl(ch, ChannelBaseURLs) || '').includes(h))) {           try {             const b = JSON.parse(bodyText) as Record<string, unknown>;             delete b.group;             delete b.frequency_penalty;             delete b.presence_penalty;             bodyText = JSON.stringify(b);           } catch { /* non-JSON body */ }         }
    }

    // Ask an OpenAI-protocol upstream to report usage on its stream. Without
    // this it sends none, and the relay has nothing to bill from but its own
    // rough estimate — so a long conversation was charged as a short one and the
    // prompt cache never showed up.
    //
    // Chat Completions ONLY. `stream_options` is not part of the Responses API
    // (which spells the same idea `include`), and a Responses request carrying it
    // is either rejected or silently mishandled by the upstream — which is how
    // /v1/responses stopped streaming and started failing with "stream closed
    // before response.completed".
    const upstreamIsOpenAI = proto === 'openai';
    const clientAskedForUsage = wantsStreamUsage(body);
    const canInjectUsage =
      isStream &&
      upstreamIsOpenAI &&
      // The body reaching the upstream is Chat Completions either because the
      // client spoke it, or because claude->openai produced it.
      (format === 'openai' || conversion === 'claude->openai') &&
      STREAM_USAGE_CHANNELS.has(ch.type);
    // True only when the relay asked for a frame the caller did not: that frame
    // is not part of the stream they requested, so it is filtered on the way out.
    const injectedStreamUsage = canInjectUsage && !clientAskedForUsage;
    if (canInjectUsage) {
      try {
        const withUsage = JSON.parse(bodyText) as Record<string, unknown>;
        withUsage.stream_options = { include_usage: true };
        bodyText = JSON.stringify(withUsage);
      } catch {
        /* non-JSON body: leave it alone */
      }
    }

    const path = pathForRequest(c, format, conversion, ch);
    const { url, headers } = buildUpstream(ch, path, format, proto);
    const ssrf = guardUpstreamUrl(c.env, url);
    if (ssrf) {
      // A misconfigured base_url is not a transient failure; another channel
      // would be a different question than the one the caller asked.
      await userModel.refundUserQuota(c.env, userId, preEstimate);
      return openAIError(c, ssrf, 'new_api_error', 400);
    }

    try {
      let upstream: Response;
      if (contentType.includes('multipart/form-data')) {
        // re-read not possible — for audio, client should use JSON-capable endpoints first
        const form = await c.req.raw.clone().formData();
        // rebuild without Authorization from client
        const fd = new FormData();
        form.forEach((v, k) => fd.append(k, v));
        if (!fd.has('model') && model) fd.append('model', mappedModel);
        const h = { ...headers };
        delete h['Content-Type'];
        upstream = await fetch(url, { method: 'POST', headers: h, body: fd });
      } else {
        upstream = await fetch(url, {
          method: c.req.method,
          headers,
          body: c.req.method === 'GET' ? undefined : bodyText,
        });
      }

      // Upstream errors are not SSE, so let them fall through to the JSON path
      // below where the body is translated and the pre-consumed quota refunded.
      if (isStream && upstream.ok && upstream.body) {
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        const encoder = new TextEncoder();
        let usage: CacheUsage = emptyCacheUsage(rawEstimate, 0);
        let pending = '';
        // Whether any frame might have to be removed from this stream. When false
        // the upstream's bytes are forwarded verbatim, which is the only way to be
        // certain nothing is altered or lost.
        const filtering = injectedStreamUsage;
        // Substitutes for the completion count only if the upstream reports none.
        let streamedChars = 0;
        // Stamped when the first frame carrying actual content arrives, which is
        // what「首字」/ FRT in the log means: how long the caller waited before
        // seeing anything. Left null when nothing ever arrived, so the log shows
        // no FRT rather than a fabricated one.
        let firstByteAt: number | null = null;

        // Converters are stateful across chunks and emit their closing events
        // from end(), so they must outlive a single pull().
        const toClaude = conversion === 'claude->openai' ? new OpenAIToClaudeStream(model) : null;
        const toOpenAI =
          conversion === 'openai->claude'
            ? new ClaudeToOpenAIStream(model, clientAskedForUsage)
            : null;

        /**
         * Read usage out of a passthrough SSE frame, in any of the three shapes
         * the supported protocols use.
         *
         * Anthropic splits usage across frames — `message_start` carries the input
         * and cache counts, `message_delta` carries the output count — so each
         * report is merged into the accumulator rather than replacing it. The
         * Responses API instead nests the whole thing one level down, inside the
         * `response` object of its terminating `response.completed` frame; missing
         * that path meant a /v1/responses stream was always billed from the
         * relay's own estimate.
         */
        const readUsage = (data: string) => {
          try {
            const j = JSON.parse(data) as {
              usage?: RawUsage;
              message?: { usage?: RawUsage };
              response?: { usage?: RawUsage };
            };
            const raw = j.usage ?? j.message?.usage ?? j.response?.usage;
            if (!raw) return;
            usage = mergeCacheUsage(usage, parseCacheUsage(raw));
          } catch {
            /* partial or non-JSON frame */
          }
        };

        // Forwarding is push-based rather than pull-based, and the loop that
        // fills it runs to completion on its own, registered with waitUntil so it
        // outlives the response it is filling. This mirrors the Go port, where a
        // scanner goroutine drains the upstream into a buffered channel
        // independently of the client, and the caller settles unconditionally
        // once that goroutine has joined (StreamScannerHandler → OaiStreamHandler
        // → PostTextConsumeQuota).
        //
        // The old code made this a `ReadableStream.pull`, which the CLIENT
        // drives: an SDK that stops reading once it has seen the terminating
        // frame — the normal behaviour of the OpenAI and Anthropic clients —
        // never triggered the last iteration, so the request that had already run
        // upstream was never billed and never written to the log. It also awaited
        // each write, which never settles once nobody is draining the stream.
        let ctl: ReadableStreamDefaultController<Uint8Array> | null = null;
        let clientGone = false;
        let markGone: () => void = () => {};
        const clientLeft = new Promise<void>((resolve) => {
          markGone = () => {
            clientGone = true;
            resolve();
          };
        });
        // Three ways a departed caller might announce itself, none of which
        // Workers actually delivers for a mid-stream disconnect — all three were
        // measured against the deployment and never fired. They stay wired up
        // because they cost nothing and any of them working is an improvement:
        // the AbortSignal (stays `aborted: false` throughout), the stream's own
        // `cancel()`, and backpressure (the runtime keeps draining the queue
        // after the caller is gone, so `desiredSize` never falls far behind).
        //
        // The consequence is a real and deliberate divergence from the Go port:
        // it watches `c.Request.Context().Done()` and closes the upstream body
        // the moment the client hangs up, so the provider stops generating for a
        // request nobody wants. Here that notice never arrives, so the loop
        // drains the upstream to its end and bills the whole answer. What that
        // costs is bounded by `waitUntil`, which Cloudflare cuts off 30 seconds
        // after the caller disconnects: an answer still generating past that
        // point loses its log row. Nothing cheaper is available on the Free plan
        // (the documented alternative is Queues, which is paid).
        const clientSignal: AbortSignal | undefined = c.req.raw.signal;
        if (clientSignal) {
          if (clientSignal.aborted) markGone();
          else clientSignal.addEventListener('abort', () => markGone(), { once: true });
        }
        const STREAM_HIGH_WATER_BYTES = 64 * 1024;
        // Slack beyond the high-water mark before forwarding is abandoned. Only a
        // memory bound: large enough that a merely slow client is never mistaken
        // for a departed one.
        const STREAM_BACKLOG_LIMIT_BYTES = 512 * 1024;
        const readable = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              ctl = controller;
            },
            cancel() {
              markGone();
            },
          },
          new ByteLengthQueuingStrategy({ highWaterMark: STREAM_HIGH_WATER_BYTES })
        );
        const send = (bytes: Uint8Array) => {
          if (clientGone || !ctl) return;
          try {
            ctl.enqueue(bytes);
            if ((ctl.desiredSize ?? 0) < -STREAM_BACKLOG_LIMIT_BYTES) markGone();
          } catch {
            markGone();
          }
        };

        const readNext = (): Promise<{ done: boolean; value?: Uint8Array }> =>
          Promise.race([
            reader.read(),
            // Only reached if a disconnect actually got reported (see above); the
            // `finally` then closes the upstream body, which is the Go port's
            // client_gone behaviour. The usage frame an upstream sends last is
            // lost in that case, which is what the measured-characters fallback
            // in settleQuota covers: the caller is billed for what did reach them
            // rather than for nothing at all.
            clientLeft.then(() => ({ done: true, value: undefined })),
          ]);

        const pump = async () => {
          try {
            for (;;) {
              const { done, value } = await readNext();
              if (done || !value) break;
              onChunk(value);
            }
            // A stream whose last frame has no trailing newline leaves that
            // frame in the line buffer, so it has to be inspected here or its
            // usage is lost. The Responses API's terminating
            // `response.completed` is exactly that frame, which is why a
            // /v1/responses call was billed from the estimate instead of the
            // real counts.
            if (pending) {
              const line = pending.trim();
              if (line.startsWith('data:')) {
                const data = line.slice(5).trim();
                if (data && data !== '[DONE]' && data.includes('"usage":{')) readUsage(data);
              }
              // Only the filtering path owes these bytes to the caller; the
              // verbatim path already forwarded them.
              if (filtering) send(encoder.encode(pending));
              pending = '';
            }
            const tail = toClaude?.end() ?? toOpenAI?.end() ?? '';
            if (tail) send(encoder.encode(tail));
            const conv = toClaude ?? toOpenAI;
            if (conv) {
              // A converting stream consumes the frames itself, so readUsage
              // never sees them — take every count from the converter, which
              // tracks the cache buckets as it parses.
              usage.prompt = conv.usage.prompt || usage.prompt;
              usage.completion = conv.usage.completion || usage.completion;
              usage.cacheRead = conv.usage.cacheRead || usage.cacheRead;
              usage.cacheWrite = conv.usage.cacheWrite || usage.cacheWrite;
              usage.cacheWrite5m = conv.usage.cacheWrite5m || usage.cacheWrite5m;
              usage.cacheWrite1h = conv.usage.cacheWrite1h || usage.cacheWrite1h;
              if (conv.usage.webSearchRequests) {
                usage.toolCalls = {
                  ...usage.toolCalls,
                  [TOOL_WEB_SEARCH]: conv.usage.webSearchRequests,
                };
              }
            }
          } finally {
            // Closing the upstream body comes first, and unconditionally. The Go
            // port does the same in its cleanup(): on a client disconnect it
            // closes resp.Body so the provider stops generating tokens for a
            // request nobody is listening to. Fire-and-forget because a severed
            // subrequest can leave this pending, and settlement must not wait on
            // it.
            reader.cancel().catch(() => {
              /* upstream already finished */
            });
            // Settling lives in `finally` so it runs on every exit — a stream
            // that completed, an upstream that died mid-answer, or a caller that
            // hung up. Whatever the upstream generated is billed and logged;
            // skipping it is what let a request hold the account's quota and
            // appear nowhere in the log. The Go port likewise settles after its
            // scanner returns, whatever the reason it returned.
            try {
              await settleQuota(c, {
                model,
                channel: ch,
                group,
                usage: {
                  ...usage,
                  // Only substitute when the upstream reported nothing: a
                  // hardcoded number here billed every stream the same
                  // regardless of how much was actually generated. Mirrors the Go
                  // port's ResponseText2Usage fallback for a stream that carried
                  // no usage of its own.
                  completion: usage.completion || estimateTokensFromChars(streamedChars),
                },
                useTimeMs: Date.now() - started,
                firstByteMs: firstByteAt != null ? firstByteAt - started : null,
                isStream: true,
                preConsumed: preEstimate,
              });
            } catch {
              /* ignore billing errors after stream */
            }
            if (!clientGone) {
              try {
                ctl?.close();
              } catch {
                /* caller went away between the check and the close */
              }
            }
          }
        };

        const onChunk = (value: Uint8Array) => {
          const chunk = decoder.decode(value, { stream: true });
          const chars = countStreamedChars(chunk);
          if (chars > 0) {
            streamedChars += chars;
            if (firstByteAt == null) firstByteAt = Date.now();
          }
          if (toClaude || toOpenAI) {
            const out = toClaude ? toClaude.push(chunk) : toOpenAI!.push(chunk);
            if (out) send(encoder.encode(out));
            return;
          }

          // Passthrough. Two things happen per chunk: usage is read out of the
          // completed lines for billing, and the frames go to the caller.
          //
          // `pending` holds the trailing partial line so a frame split across a
          // chunk boundary is still inspected as one piece.
          pending += chunk;
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          let forward = '';
          for (const raw of lines) {
            const line = raw.trim();
            if (line.startsWith('data:')) {
              const data = line.slice(5).trim();
              // `"usage":null` on every frame is normal for some upstreams, so
              // a plain substring test matches constantly. Requiring the object
              // form keeps the parse off the hot path: a reasoning model emits
              // dozens of content frames and only one carries real usage, and
              // parsing all of them twice per frame overran the Free plan's
              // 10ms CPU budget — the runtime then killed the Worker mid-stream
              // and clients saw the stream end without its terminator.
              if (data && data !== '[DONE]' && data.includes('"usage":{')) {
                readUsage(data);
                // The usage-only frame the relay asked for on the caller's
                // behalf is not part of the stream they requested, so it is
                // dropped. OpenAI marks it with an empty choices array; a frame
                // that also carries content is forwarded untouched.
                if (injectedStreamUsage && isUsageOnlyFrame(data)) continue;
              }
            }
            if (filtering) forward += raw + '\n';
          }
          if (filtering) {
            // A frame may have been removed, so the reassembled text is the only
            // correct thing to send. Anything still in `pending` goes out with
            // the next chunk, or from the flush when the stream ends.
            if (forward) send(encoder.encode(forward));
          } else {
            // Nothing can be filtered on this stream, so forward the upstream's
            // own bytes verbatim. Rebuilding them from split lines would be a
            // silent rewrite — and would lose whatever sat in `pending` when the
            // stream ended, which is exactly what truncated a Responses stream's
            // terminating `response.completed` frame.
            send(value);
          }
        };

        // The pump keeps running after the response is returned, so it is handed
        // to the runtime rather than awaited. Without waitUntil the Worker can be
        // torn down the moment the caller disconnects, taking the unsettled
        // request with it. `executionCtx` throws when there is no Workers runtime
        // behind the context (unit tests), where letting it run unregistered is
        // enough.
        const running = pump();
        try {
          c.executionCtx.waitUntil(running);
        } catch {
          void running;
        }

        const converting = conversion !== 'none';
        return new Response(readable, {
          status: upstream.status,
          headers: {
            'Content-Type': converting
              ? 'text/event-stream'
              : upstream.headers.get('Content-Type') || 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Oneapi-Request-Id': c.get('requestId') || '',
            'X-New-Api-Channel-Id': String(ch.id),
          },
        });
      }

      // non-stream
      const respText = await upstream.text();
      let usage: CacheUsage = emptyCacheUsage(rawEstimate, 0);
      let parsed: Json | null = null;
      try {
        const j = JSON.parse(respText) as Json & { usage?: RawUsage };
        parsed = j;
        if (j.usage) {
          // Fall back to the estimate only when the upstream reported no input at
          // all, so a gateway that omits usage is never billed as zero.
          usage = mergeCacheUsage(emptyCacheUsage(rawEstimate, 0), parseCacheUsage(j.usage));
        }
      } catch { /* not json */ }

      if (!upstream.ok) {
        // Auth failures get their own message and may take the channel out of
        // rotation. Everything else (429, 5xx, ...) passes through so clients can
        // back off or fix their request as usual.
        let failure: Response;
        if (upstream.status === 401 || upstream.status === 403) {
          // Passing the upstream's own 401/403 straight through made every client
          // report "your API key is invalid" when the caller's relay key was
          // accepted here and it was the CHANNEL's key that the provider refused —
          // and some upstreams (a Cloudflare challenge, for one) answer with an
          // empty body, so there was nothing to go on.
          //
          // 502 rather than the upstream's status: the caller's credential was
          // fine, so reporting 401 would misattribute which hop failed.
          const detail = respText.trim().slice(0, 300);
          const disabled = await disableChannelOnAuthFailure(c, ch, upstream.status, respText);
          failure = openAIError(
            c,
            `上游渠道「${ch.name}」拒绝了该渠道自己的密钥（HTTP ${upstream.status}）。` +
              `这不是你的中转密钥的问题：请在后台「渠道」里检查渠道 #${ch.id} 的 API Key。` +
              (disabled ? '该渠道已被自动禁用。' : '') +
              (detail ? ` 上游返回：${detail}` : ' 上游未返回任何内容。'),
            'new_api_error',
            502
          );
        } else {
          failure = new Response(respText, {
            status: upstream.status,
            headers: {
              'Content-Type': upstream.headers.get('Content-Type') || 'application/json',
              'X-Oneapi-Request-Id': c.get('requestId') || '',
              'X-New-Api-Channel-Id': String(ch.id),
            },
          });
        }
        lastFailure = failure;
        if (!isLastAttempt && shouldRetryStatus(upstream.status)) continue;
        // Giving up: release the hold taken before the first attempt.
        await userModel.refundUserQuota(c.env, userId, preEstimate);
        return failure;
      }

      await settleQuota(c, {
        model,
        channel: ch,
        group,
        usage: {
          ...usage,
          // A non-streamed reply almost always carries usage; when it does not,
          // measure the text it returned rather than charging a flat 1 token.
          completion: usage.completion || estimateTokensFromChars(countStreamedChars(respText)),
        },
        useTimeMs: Date.now() - started,
        // The dashboard only shows 首字 for streamed rows, and for a single JSON
        // reply the first byte and the last are the same moment anyway.
        isStream: false,
        preConsumed: preEstimate,
      });

      // Translate a successful response back into the client's protocol.
      let outText = respText;
      let outType = upstream.headers.get('Content-Type') || 'application/json';
      if (parsed && conversion !== 'none') {
        outText = JSON.stringify(
          conversion === 'claude->openai'
            ? openAIResponseToClaude(parsed, model)
            : claudeResponseToOpenAI(parsed, model)
        );
        outType = 'application/json';
      }

      return new Response(outText, {
        status: upstream.status,
        headers: {
          'Content-Type': outType,
          'X-Oneapi-Request-Id': c.get('requestId') || '',
          'X-New-Api-Channel-Id': String(ch.id),
          ...(attempted.length > 1 ? { 'X-New-Api-Retried-Channels': attempted.join(',') } : {}),
        },
      });
    } catch (e) {
      // A thrown fetch is a transport failure — DNS, TLS, connection reset —
      // which another channel may well not share.
      lastFailure = openAIError(
        c,
        `Upstream error: ${(e as Error).message}`,
        'new_api_error',
        502
      );
      if (!isLastAttempt) continue;
      await userModel.refundUserQuota(c.env, userId, preEstimate);
      return lastFailure;
    }
  }

  // Unreachable in practice: the last attempt always returns. Kept so the
  // function has no implicit undefined path, and so the hold is released rather
  // than leaked if that ever stops being true.
  await userModel.refundUserQuota(c.env, userId, preEstimate);
  return lastFailure ?? openAIError(c, `无可用渠道 for model ${model}`, 'new_api_error', 503);
}

export async function listModels(c: AppContext, _channelTypeHint?: number) {
  const group = c.get('usingGroup') || c.get('userGroup') || 'default';
  let models = await abilityModel.getGroupEnabledModels(c.env, group);
  if (!models.length) models = await abilityModel.getEnabledModels(c.env);
  return c.json({
    object: 'list',
    data: models.map((id) => ({
      id,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: 'new-api',
    })),
  });
}

export async function retrieveModel(c: AppContext) {
  const model = c.req.param('model');
  return c.json({
    id: model,
    object: 'model',
    created: Math.floor(Date.now() / 1000),
    owned_by: 'new-api',
  });
}

export async function relayNotImplemented(c: AppContext) {
  return openAIError(c, 'API not implemented', 'new_api_error', 501);
}

export async function playground(c: AppContext) {
  // user auth already applied; set using group from user
  return relayRequest(c, 'openai');
}

export async function relayMidjourney(c: AppContext) {
  return relayRequest(c, 'openai');
}

export async function relayTask(c: AppContext) {
  return relayRequest(c, 'openai');
}

export async function relayTaskFetch(c: AppContext) {
  const taskId = c.req.param('task_id') || c.req.param('id') || c.req.param('video_id');
  if (!taskId) return openAIError(c, 'task not found', 'invalid_request_error', 404);
  const userId = c.get('userId');
  // Owner-scoped: prevent IDOR across users' task payloads
  const row = userId
    ? await c.env.DB.prepare('SELECT * FROM tasks WHERE task_id = ? AND user_id = ?')
        .bind(taskId, userId)
        .first()
    : null;
  if (!row) return openAIError(c, 'task not found', 'invalid_request_error', 404);
  return c.json(row);
}

export async function videoProxy(c: AppContext) {
  return openAIError(c, 'video proxy: task content not found', 'invalid_request_error', 404);
}

export async function relayMidjourneyImage(c: AppContext) {
  return openAIError(c, 'image not found', 'invalid_request_error', 404);
}
