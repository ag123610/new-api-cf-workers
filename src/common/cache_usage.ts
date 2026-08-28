/**
 * Cache token accounting shared by the streaming and non-streaming relay paths.
 *
 * Both protocols report prompt-cache activity, under different names, and both
 * count it SEPARATELY from the plain prompt tokens in some shapes and INSIDE
 * them in others. Getting that wrong either double-charges the cached part or
 * bills it at the full input rate, which is the whole point of a cache.
 *
 * Anthropic (/v1/messages):
 *   usage.input_tokens               — uncached input ONLY
 *   usage.cache_read_input_tokens    — served from cache (cheap)
 *   usage.cache_creation_input_tokens — written to cache (surcharged)
 *   usage.cache_creation: { ephemeral_5m_input_tokens, ephemeral_1h_input_tokens }
 *
 * OpenAI (/v1/chat/completions, /v1/responses):
 *   usage.prompt_tokens                              — TOTAL input, cache included
 *   usage.prompt_tokens_details.cached_tokens        — the read-from-cache part
 *   usage.prompt_tokens_details.cache_write_tokens   — the written-to-cache part
 *   usage.prompt_tokens_details.cached_creation_tokens — same, older name
 *
 * `prompt_tokens_details` is a breakdown OF prompt_tokens, so for OpenAI BOTH
 * cache counts must be subtracted out of prompt_tokens before billing; for
 * Anthropic neither may be. The counts are unadjusted prefix counts, so their
 * sum can exceed prompt_tokens — the remainder is clamped at zero rather than
 * allowed to go negative and credit the caller.
 *
 * DeepSeek speaks the OpenAI protocol but reports its cache hit in a field of
 * its own — `usage.prompt_cache_hit_tokens`, alongside `prompt_cache_miss_tokens`
 * — and leaves `prompt_tokens_details` empty. Reading only the standard name
 * billed every cached DeepSeek token at the full input rate and showed no cache
 * activity in the log at all.
 *
 * The Responses API (/v1/responses) is the awkward one: it names its counts
 * `input_tokens` / `output_tokens` like Anthropic, but means them like OpenAI —
 * `input_tokens` is the TOTAL and `input_tokens_details.cached_tokens` is the
 * cached part of it. So the field NAME cannot decide whether to subtract; what
 * decides is which family of cache fields came with it.
 */

export interface CacheUsage {
  /** Input tokens billed at the normal prompt rate (cache excluded). */
  prompt: number;
  completion: number;
  /** Read back from cache — billed at cacheRatio. */
  cacheRead: number;
  /** Written into cache — billed at cacheCreationRatio. */
  cacheWrite: number;
  /** 5-minute TTL slice of cacheWrite, when the upstream breaks it out. */
  cacheWrite5m: number;
  /** 1-hour TTL slice of cacheWrite, when the upstream breaks it out. */
  cacheWrite1h: number;
  /**
   * Searches the PROVIDER ran itself, per built-in tool name. Charged per call
   * on top of tokens, so they are counted separately from everything above.
   */
  toolCalls: Record<string, number>;
}

export function emptyCacheUsage(prompt = 0, completion = 0): CacheUsage {
  return {
    prompt,
    completion,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    toolCalls: {},
  };
}

/**
 * Default cache multipliers, applied on top of a model's own modelRatio.
 *
 * Anthropic's published pricing, which most upstreams mirror: a cache read
 * costs 0.1x a normal input token and writing to the cache costs 1.25x. A
 * 1-hour TTL write is 2x base against the 5-minute write's 1.25x, so it is
 * derived from whatever CreateCacheRatio is set to rather than configured
 * separately — same as the Go port, where one hand-edited value drives both.
 *
 * These live here, next to the parsing, because the relay's biller and the
 * price-facing endpoints (/api/pricing, /api/ratio_config) all have to agree:
 * a plaza that showed 0 for an unset cache ratio told users cached input was
 * free while the relay was charging 0.1x for it.
 */
export const DEFAULT_CACHE_RATIO = 0.1;
export const DEFAULT_CACHE_CREATION_RATIO = 1.25;
export const CACHE_CREATION_1H_MULTIPLIER = 6 / 3.75;

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Any usage object either protocol might produce. */
export interface RawUsage {
  // OpenAI
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    /** Legacy name, emitted by Claude->OpenAI conversions. */
    cache_creation_tokens?: number;
    /** Same as above, the name the Go port uses. */
    cached_creation_tokens?: number;
    /** OpenAI's own cache-write field. */
    cache_write_tokens?: number;
  };
  /** /v1/responses names the same breakdown input_tokens_details. */
  input_tokens_details?: {
    cached_tokens?: number;
    cache_creation_tokens?: number;
    cached_creation_tokens?: number;
    cache_write_tokens?: number;
  };
  /**
   * DeepSeek's own cache fields, at the top level of `usage`. hit + miss add up
   * to prompt_tokens, so the hit count is the cached part of that total and is
   * treated exactly like cached_tokens.
   */
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  /** Some OpenAI-compatible upstreams put the hit count straight on usage. */
  cached_tokens?: number;
  // Anthropic
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
  /**
   * Anthropic's count of searches it ran server-side. Billed per call on top of
   * tokens, which is why it has to reach the biller rather than being dropped
   * with the rest of the usage object.
   */
  server_tool_use?: { web_search_requests?: number };
}

/** Built-in tool names, matching the Go port's constants and the log UI. */
export const TOOL_WEB_SEARCH = 'web_search';
export const TOOL_WEB_SEARCH_PREVIEW = 'web_search_preview';
export const TOOL_FILE_SEARCH = 'file_search';
export const TOOL_GOOGLE_SEARCH = 'google_search';
export const TOOL_IMAGE_GENERATION = 'image_generation';

/**
 * Default price per 1000 calls, in the same USD unit as ModelPrice.
 *
 * These are provider surcharges that exist regardless of token count — a web
 * search costs the same whether the answer is short or long — so they cannot be
 * folded into a token ratio. Values match the Go port's
 * setting/operation_setting/tools.go, and an operator can override any of them
 * through the 「工具价格」 settings page (option key
 * `tool_price_setting.prices`), including per-model with a `tool:model*` key.
 */
export const DEFAULT_TOOL_PRICES: Record<string, number> = {
  [TOOL_WEB_SEARCH]: 10.0,
  [TOOL_WEB_SEARCH_PREVIEW]: 10.0,
  [TOOL_FILE_SEARCH]: 2.5,
  [TOOL_GOOGLE_SEARCH]: 14.0,
  [TOOL_IMAGE_GENERATION]: 150.0,
  'web_search_preview:gpt-4o*': 25.0,
  'web_search_preview:gpt-4.1*': 25.0,
  'web_search_preview:gpt-4o-mini*': 25.0,
  'web_search_preview:gpt-4.1-mini*': 25.0,
};

/**
 * Price per 1000 calls for one built-in tool on one model.
 *
 * A `tool:prefix*` key wins over the bare tool name, longest prefix first, so a
 * model-specific price overrides the general one. Mirrors GetToolPriceForModel
 * in the Go port.
 */
export function toolPriceFor(
  prices: Record<string, number>,
  tool: string,
  model: string
): number {
  let best: { len: number; price: number } | null = null;
  for (const [key, price] of Object.entries(prices)) {
    const sep = key.indexOf(':');
    if (sep < 0 || key.slice(0, sep) !== tool) continue;
    const pattern = key.slice(sep + 1);
    const isPrefix = pattern.endsWith('*');
    const prefix = isPrefix ? pattern.slice(0, -1) : pattern;
    const matches = isPrefix ? model.startsWith(prefix) : model === prefix;
    if (matches && (!best || prefix.length > best.len)) {
      best = { len: prefix.length, price: Number(price) };
    }
  }
  if (best) return Number.isFinite(best.price) && best.price > 0 ? best.price : 0;
  const flat = Number(prices[tool]);
  return Number.isFinite(flat) && flat > 0 ? flat : 0;
}

/**
 * Split a cache-write total into its 5m and 1h TTL slices.
 *
 * Whatever the flat total does not attribute to the 1h slice is charged at the
 * 5m rate, which is also the flat `cacheCreationRatio` — so an upstream that
 * reports only a total keeps costing exactly what it did before the TTL split
 * existed. The returned pair sums to `max(total, write5m + write1h)`: when the
 * two disagree, neither source's count is silently discounted. Mirrors
 * NormalizeCacheCreationSplit in the Go port.
 */
export function normalizeCacheWriteSplit(
  total: number,
  write5m: number,
  write1h: number
): { write5m: number; write1h: number } {
  const remainder = Math.max(0, total - write5m - write1h);
  return { write5m: write5m + remainder, write1h };
}

/**
 * Normalise an upstream usage object into billable buckets.
 *
 * A field the upstream did not report comes back as 0, which means "not
 * reported" — never a guess. That matters for streams: Anthropic sends the input
 * and cache counts in `message_start` and the output count in `message_delta`, so
 * a later frame that mentions no input must not overwrite the real figure from an
 * earlier one (see mergeCacheUsage). Callers substitute their own estimate when
 * the whole exchange reported no input at all.
 */
export function parseCacheUsage(u: RawUsage | undefined | null): CacheUsage {
  if (!u) return emptyCacheUsage();

  const details = u.prompt_tokens_details ?? u.input_tokens_details ?? {};
  // Cache reads, in order of how standard the field name is. DeepSeek's
  // prompt_cache_hit_tokens and a bare usage.cached_tokens are the same quantity
  // under vendor-specific names, so they are read as a last resort rather than
  // left to bill at the full input rate.
  const cacheRead =
    num(u.cache_read_input_tokens) ||
    num(details.cached_tokens) ||
    num(u.cached_tokens) ||
    num(u.prompt_cache_hit_tokens);
  const write5m = num(u.cache_creation?.ephemeral_5m_input_tokens);
  const write1h = num(u.cache_creation?.ephemeral_1h_input_tokens);
  // The flat field is authoritative when present; otherwise sum the TTL slices.
  // Between the two OpenAI-side spellings the larger wins, so an upstream that
  // sends both never has the same tokens counted twice.
  const cacheWrite =
    num(u.cache_creation_input_tokens) ||
    Math.max(
      num(details.cache_creation_tokens),
      num(details.cached_creation_tokens),
      num(details.cache_write_tokens)
    ) ||
    write5m + write1h;

  const completion = num(u.completion_tokens) || num(u.output_tokens);
  const split = normalizeCacheWriteSplit(cacheWrite, write5m, write1h);
  const toolCalls: Record<string, number> = {};
  const searches = num(u.server_tool_use?.web_search_requests);
  if (searches > 0) toolCalls[TOOL_WEB_SEARCH] = searches;

  // Which family of cache fields the upstream used decides whether the cache
  // counts are INSIDE the input total or beside it. Anthropic's own names mean
  // beside; everything else means inside. The input field's NAME cannot decide
  // this, because the Responses API borrows Anthropic's `input_tokens` while
  // keeping OpenAI's meaning for it.
  const anthropicSemantics =
    u.cache_read_input_tokens != null ||
    u.cache_creation_input_tokens != null ||
    u.cache_creation != null;

  // Anthropic: input_tokens already excludes both cache buckets.
  if (u.input_tokens != null && anthropicSemantics) {
    return {
      prompt: num(u.input_tokens),
      completion,
      cacheRead,
      cacheWrite,
      cacheWrite5m: split.write5m,
      cacheWrite1h: split.write1h,
      toolCalls,
    };
  }

  // OpenAI-style: the input total is a sum that the cache counts are part of, so
  // they come back out of it. They are unadjusted prefix counts and can add up to
  // more than the total, so the floor is zero — a negative remainder would
  // otherwise pay the caller back for the cached part twice.
  // `input_tokens` is the Responses API's name for the same total.
  const total = num(u.prompt_tokens) || num(u.input_tokens);
  return {
    prompt: total > 0 ? Math.max(0, total - cacheRead - cacheWrite) : 0,
    completion,
    cacheRead,
    cacheWrite,
    cacheWrite5m: split.write5m,
    cacheWrite1h: split.write1h,
    toolCalls,
  };
}

/** Merge a later usage report into an accumulator (streams report incrementally). */
export function mergeCacheUsage(into: CacheUsage, next: CacheUsage): CacheUsage {
  return {
    prompt: next.prompt || into.prompt,
    completion: next.completion || into.completion,
    cacheRead: next.cacheRead || into.cacheRead,
    cacheWrite: next.cacheWrite || into.cacheWrite,
    cacheWrite5m: next.cacheWrite5m || into.cacheWrite5m,
    cacheWrite1h: next.cacheWrite1h || into.cacheWrite1h,
    // Tool counts are cumulative per name: a stream can report searches in more
    // than one frame, and the highest figure is the true total (Anthropic reports
    // a running count, not a delta).
    toolCalls: mergeToolCalls(into.toolCalls, next.toolCalls),
  };
}

function mergeToolCalls(
  into: Record<string, number>,
  next: Record<string, number>
): Record<string, number> {
  if (!next || Object.keys(next).length === 0) return into ?? {};
  const out = { ...(into ?? {}) };
  for (const [name, count] of Object.entries(next)) {
    out[name] = Math.max(out[name] ?? 0, count);
  }
  return out;
}
