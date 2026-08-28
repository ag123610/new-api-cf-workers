/**
 * Cross-protocol body conversion between the Anthropic Messages API and the
 * OpenAI Chat Completions API.
 *
 * The Go new-api converts request/response bodies so any channel can serve any
 * client protocol. This port forwarded bodies verbatim, so POST /v1/messages
 * against an OpenAI channel was sent to https://api.openai.com/v1/messages and
 * came back as an empty 404. Both directions are implemented here, for plain
 * JSON and for SSE:
 *
 *   claudeRequestToOpenAI / openAIResponseToClaude
 *     client speaks Anthropic, upstream channel speaks OpenAI
 *   openAIRequestToClaude / claudeResponseToOpenAI
 *     client speaks OpenAI, upstream channel speaks Anthropic
 *
 * Nothing here touches D1, KV or the request context — it is pure data mapping
 * so it can be exercised by scripts/test-convert.mjs without a Worker. The one
 * import is the usage normaliser, which is equally pure and is shared so the
 * upstream field names are spelled in exactly one place.
 */

import { parseCacheUsage, TOOL_WEB_SEARCH, type RawUsage } from '../common/cache_usage';

export type Json = Record<string, unknown>;

export interface TokenUsage {
  prompt: number;
  completion: number;
  /** Input served from the prompt cache; billed at its own ratio. */
  cacheRead?: number;
  /** Input written into the prompt cache; billed at its own ratio. */
  cacheWrite?: number;
  /** 5-minute TTL slice of cacheWrite, when the upstream breaks it out. */
  cacheWrite5m?: number;
  /** 1-hour TTL slice of cacheWrite, which Anthropic prices higher. */
  cacheWrite1h?: number;
  /** Provider-run web searches, billed per call on top of tokens. */
  webSearchRequests?: number;
}

/** Anthropic requires max_tokens; OpenAI does not. Used when converting up. */
export const DEFAULT_MAX_TOKENS = 4096;

function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function shortId(prefix: string): string {
  return `${prefix}${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

/** Flatten an Anthropic content value (string | block[]) down to plain text. */
export function claudeContentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  return asArray(content)
    .map((b) => (isObj(b) && b.type === 'text' ? String(b.text ?? '') : ''))
    .join('');
}

/**
 * Anthropic server-side tools: the provider runs them and returns the results
 * inline, so there is nothing for a client to execute.
 *
 * Their `type` carries a dated version (`web_search_20260209`,
 * `web_fetch_20250910`, `code_execution_20250825`, …) and they have no
 * `input_schema` — the provider already knows the shape. That makes them
 * structurally different from a custom tool, and treating them as one produces a
 * `function` with an empty parameter schema, which an upstream either rejects or
 * silently turns into a tool the model tries to call on the client side.
 *
 * Also here: the Anthropic-schema CLIENT tools (bash, text_editor, computer,
 * browser). Those do run in the caller's application, but the provider supplies
 * the schema, so they carry no `input_schema` either and cannot survive being
 * flattened into an OpenAI function.
 */
const CLAUDE_PROVIDER_TOOL_PREFIXES = [
  'web_search',
  'web_fetch',
  'code_execution',
  'bash',
  'text_editor',
  'computer',
  'browser',
  'memory',
  'tool_search',
  'advisor',
];

/**
 * Is this a provider-defined tool rather than one the caller wrote?
 *
 * Keyed off `type` having no `input_schema` alongside it: a custom tool always
 * carries a schema, and a provider tool never does. The name list narrows it
 * further so an unknown `type` with a schema is still passed through as a
 * function.
 */
export function isClaudeProviderTool(t: Json): boolean {
  const type = String(t.type ?? '');
  if (!type) return false;
  if (t.input_schema != null) return false;
  return CLAUDE_PROVIDER_TOOL_PREFIXES.some((p) => type.startsWith(p));
}

/**
 * The Anthropic-shaped cache fields for a usage object, omitting whatever the
 * upstream did not report.
 *
 * When there is a write at all, `cache_creation` goes out with it: Anthropic
 * prices a 1h write above a 5m one, so a client (or a downstream gateway) that
 * re-bills from this payload needs the split. An upstream that reported only a
 * flat total has already had it attributed to the 5m slice by
 * normalizeCacheWriteSplit — the same slice this gateway charged it at — so the
 * breakdown always agrees with the bill.
 */
function claudeCacheFields(u: TokenUsage): Json {
  const out: Json = {};
  if (u.cacheRead) out.cache_read_input_tokens = u.cacheRead;
  if (u.cacheWrite) {
    out.cache_creation_input_tokens = u.cacheWrite;
    out.cache_creation = {
      ephemeral_5m_input_tokens: u.cacheWrite5m ?? 0,
      ephemeral_1h_input_tokens: u.cacheWrite1h ?? 0,
    };
  }
  // How many searches the provider ran on its own. Anthropic bills these per
  // call on top of tokens, so the count has to survive both directions or the
  // surcharge is invisible.
  if (u.webSearchRequests) {
    out.server_tool_use = { web_search_requests: u.webSearchRequests };
  }
  return out;
}

/**
 * The OpenAI-shaped cache fields for a usage object.
 *
 * Both spellings of the cache-write count go out: `cache_write_tokens` is what
 * OpenAI itself reports, `cache_creation_tokens` is what the Go new-api emits,
 * and a client reading either gets the same number. parseCacheUsage takes the
 * larger of the two on the way back in, so echoing both cannot double-count.
 */
function openAICacheDetails(cacheRead: number, cacheWrite: number): Json {
  if (!cacheRead && !cacheWrite) return {};
  const details: Json = {};
  if (cacheRead) details.cached_tokens = cacheRead;
  if (cacheWrite) {
    details.cache_write_tokens = cacheWrite;
    details.cache_creation_tokens = cacheWrite;
  }
  return { prompt_tokens_details: details };
}

/* ------------------------------------------------------------------ *
 * Anthropic  ->  OpenAI   (client speaks Claude, channel speaks OpenAI)
 * ------------------------------------------------------------------ */

/** Map one Anthropic content block array to OpenAI message content. */
function claudeBlocksToOpenAIContent(content: unknown): unknown {
  if (typeof content === 'string') return content;
  const parts: Json[] = [];
  let sawNonText = false;
  for (const block of asArray(content)) {
    if (!isObj(block)) continue;
    if (block.type === 'text') {
      parts.push({ type: 'text', text: String(block.text ?? '') });
    } else if (block.type === 'image' && isObj(block.source)) {
      sawNonText = true;
      const src = block.source;
      if (src.type === 'base64') {
        const mt = String(src.media_type || 'image/png');
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${mt};base64,${String(src.data ?? '')}` },
        });
      } else if (src.type === 'url') {
        parts.push({ type: 'image_url', image_url: { url: String(src.url ?? '') } });
      }
    }
  }
  // Text-only content is sent as a plain string: some OpenAI-compatible
  // upstreams reject the array form.
  if (!sawNonText) return parts.map((p) => String(p.text ?? '')).join('');
  return parts;
}

/** Convert an Anthropic Messages request body into an OpenAI chat request. */
export function claudeRequestToOpenAI(body: Json): Json {
  const out: Json = {
    model: body.model,
    messages: [] as Json[],
  };
  const messages: Json[] = [];

  // system: string | block[]  ->  a leading system message
  if (body.system != null) {
    const sys = claudeContentToText(body.system);
    if (sys) messages.push({ role: 'system', content: sys });
  }

  for (const m of asArray(body.messages)) {
    if (!isObj(m)) continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const blocks = asArray(m.content);

    // tool_result blocks become OpenAI tool messages, one per result.
    const toolResults = blocks.filter((b) => isObj(b) && b.type === 'tool_result');
    if (toolResults.length) {
      for (const tr of toolResults) {
        if (!isObj(tr)) continue;
        messages.push({
          role: 'tool',
          tool_call_id: String(tr.tool_use_id ?? ''),
          content: claudeContentToText(tr.content),
        });
      }
      const rest = blocks.filter((b) => !(isObj(b) && b.type === 'tool_result'));
      if (rest.length) {
        messages.push({ role, content: claudeBlocksToOpenAIContent(rest) });
      }
      continue;
    }

    // tool_use blocks become assistant tool_calls.
    const toolUses = blocks.filter((b) => isObj(b) && b.type === 'tool_use');
    if (toolUses.length) {
      const text = claudeContentToText(blocks);
      const msg: Json = { role: 'assistant', content: text || null };
      msg.tool_calls = toolUses.map((tu) => {
        const t = tu as Json;
        return {
          id: String(t.id ?? shortId('call_')),
          type: 'function',
          function: {
            name: String(t.name ?? ''),
            arguments: JSON.stringify(t.input ?? {}),
          },
        };
      });
      messages.push(msg);
      continue;
    }

    messages.push({ role, content: claudeBlocksToOpenAIContent(m.content) });
  }

  out.messages = messages;

  if (body.max_tokens != null) out.max_tokens = body.max_tokens;
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (body.stream != null) out.stream = body.stream;
  if (body.stop_sequences != null) out.stop = body.stop_sequences;
  if (body.metadata != null && isObj(body.metadata) && body.metadata.user_id != null) {
    out.user = String(body.metadata.user_id);
  }

  // tools: Anthropic input_schema -> OpenAI parameters.
  //
  // A provider-executed tool (web_search, web_fetch, code_execution, …) has no
  // input_schema and is run by the provider, so flattening it into an OpenAI
  // function produced a callable with an empty parameter schema — the upstream
  // either rejected it or the model tried to call it client-side and hung.
  // OpenAI's Chat Completions has one equivalent, `web_search_options`, so a
  // web_search request is mapped onto that and the rest are dropped: the model
  // then answers without the tool instead of failing.
  const tools = asArray(body.tools).filter(isObj);
  if (tools.length) {
    const custom = tools.filter((t) => !isClaudeProviderTool(t));
    if (custom.length) {
      out.tools = custom.map((t) => ({
        type: 'function',
        function: {
          name: String(t.name ?? ''),
          description: String(t.description ?? ''),
          parameters: t.input_schema ?? { type: 'object', properties: {} },
        },
      }));
    }
    const search = tools.find(
      (t) => isClaudeProviderTool(t) && String(t.type ?? '').startsWith('web_search')
    );
    if (search) {
      // max_uses is Anthropic's cap on searches per turn; OpenAI expresses the
      // same intent as a coarse context size. Thresholds mirror the reverse
      // mapping in openAIRequestToClaude so a round trip is stable.
      const maxUses = num(search.max_uses, 0);
      const opts: Json = {};
      if (maxUses > 0) {
        opts.search_context_size = maxUses <= 1 ? 'low' : maxUses <= 5 ? 'medium' : 'high';
      }
      if (isObj(search.user_location)) {
        const loc = search.user_location;
        const approximate: Json = {};
        for (const k of ['country', 'region', 'city', 'timezone']) {
          if (loc[k] != null && String(loc[k])) approximate[k] = String(loc[k]);
        }
        if (Object.keys(approximate).length) {
          opts.user_location = { type: 'approximate', approximate };
        }
      }
      out.web_search_options = opts;
    }
  }
  if (isObj(body.tool_choice)) {
    const tc = body.tool_choice;
    if (tc.type === 'auto') out.tool_choice = 'auto';
    else if (tc.type === 'any') out.tool_choice = 'required';
    else if (tc.type === 'tool' && tc.name) {
      out.tool_choice = { type: 'function', function: { name: String(tc.name) } };
    } else if (tc.type === 'none') out.tool_choice = 'none';
  }

  // Anthropic extended thinking -> OpenAI reasoning_effort (best effort).
  if (isObj(body.thinking) && body.thinking.type === 'enabled') {
    const budget = num(body.thinking.budget_tokens, 0);
    out.reasoning_effort = budget >= 8192 ? 'high' : budget >= 2048 ? 'medium' : 'low';
  }

  return out;
}

/* ------------------------------------------------------------------ *
 * Anthropic <- OpenAI, streaming
 * ------------------------------------------------------------------ */

function sse(event: string, data: Json): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Rewrites an OpenAI chat-completions SSE stream into Anthropic Messages SSE.
 *
 * Anthropic's event sequence is stateful — message_start, then a
 * content_block_start / content_block_delta / content_block_stop group per
 * block, then message_delta and message_stop — so this keeps the open-block
 * bookkeeping and emits the matching close events on end().
 */
export class OpenAIToClaudeStream {
  private buf = '';
  private started = false;
  private textOpen = false;
  /** Anthropic thinking block, open while reasoning deltas are arriving. */
  private thinkingOpen = false;
  private thinkingIndex = 0;
  /** OpenAI tool_call index -> Anthropic content block index. */
  private toolBlocks = new Map<number, number>();
  private nextIndex = 0;
  private finish: unknown = null;
  private id = shortId('msg_');
  private model: string;
  private closed = false;
  usage: TokenUsage = { prompt: 0, completion: 0 };

  constructor(requestedModel: string) {
    this.model = requestedModel;
  }

  /** Feed a decoded chunk of upstream SSE; returns Anthropic SSE to forward. */
  push(chunk: string): string {
    this.buf += chunk;
    let out = '';
    // Keep the trailing partial line in the buffer.
    const lines = this.buf.split('\n');
    this.buf = lines.pop() ?? '';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || !line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      if (payload === '[DONE]') {
        out += this.finishStream();
        continue;
      }
      let frame: Json;
      try {
        frame = JSON.parse(payload) as Json;
      } catch {
        continue;
      }
      out += this.handleFrame(frame);
    }
    return out;
  }

  /** Flush any buffered line and close whatever blocks are still open. */
  end(): string {
    let out = '';
    const tail = this.buf.trim();
    this.buf = '';
    if (tail.startsWith('data:')) {
      const payload = tail.slice(5).trim();
      if (payload && payload !== '[DONE]') {
        try {
          out += this.handleFrame(JSON.parse(payload) as Json);
        } catch {
          /* partial JSON at EOF — nothing to salvage */
        }
      }
    }
    out += this.finishStream();
    return out;
  }

  private handleFrame(frame: Json): string {
    let out = '';
    if (isObj(frame.usage)) {
      // parseCacheUsage already splits OpenAI's prompt_tokens total into the
      // uncached remainder plus the cache buckets, which is exactly what
      // Anthropic's input_tokens and our billing want.
      const u = parseCacheUsage(frame.usage as RawUsage);
      if (u.prompt > 0) this.usage.prompt = u.prompt;
      if (u.cacheRead > 0) this.usage.cacheRead = u.cacheRead;
      if (u.cacheWrite > 0) {
        this.usage.cacheWrite = u.cacheWrite;
        this.usage.cacheWrite5m = u.cacheWrite5m;
        this.usage.cacheWrite1h = u.cacheWrite1h;
      }
      if (u.completion > 0) this.usage.completion = u.completion;
      const searches = u.toolCalls[TOOL_WEB_SEARCH];
      if (searches && searches > (this.usage.webSearchRequests ?? 0)) {
        this.usage.webSearchRequests = searches;
      }
    }
    // Upstream error frames are surfaced as an Anthropic error event.
    if (frame.error && !frame.choices) {
      const err = isObj(frame.error) ? frame.error : { message: String(frame.error) };
      return sse('error', {
        type: 'error',
        error: { type: 'api_error', message: String(err.message ?? 'upstream error') },
      });
    }
    if (frame.model) this.model = String(frame.model);
    if (frame.id) this.id = String(frame.id);

    out += this.ensureStarted();

    const choice = asArray(frame.choices).find(isObj) as Json | undefined;
    if (!choice) return out;
    if (choice.finish_reason) this.finish = choice.finish_reason;
    const delta = isObj(choice.delta) ? choice.delta : {};

    // A reasoning model streams its thinking before any answer text — DeepSeek's
    // reasoning models send dozens of reasoning_content frames first. Dropping
    // them lost the thinking entirely AND left the relay producing no bytes for
    // seconds on end, which the Workers runtime treats as a hung Worker and
    // kills; the client then reports the stream ending before message_stop.
    // Anthropic's equivalent is a thinking block, which must be opened and closed
    // like any other.
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === 'string' && reasoning) {
      if (!this.thinkingOpen) {
        this.thinkingOpen = true;
        this.thinkingIndex = this.nextIndex++;
        out += sse('content_block_start', {
          type: 'content_block_start',
          index: this.thinkingIndex,
          content_block: { type: 'thinking', thinking: '' },
        });
      }
      out += sse('content_block_delta', {
        type: 'content_block_delta',
        index: this.thinkingIndex,
        delta: { type: 'thinking_delta', thinking: reasoning },
      });
    }

    const text = delta.content;
    if (typeof text === 'string' && text) {
      // Anthropic requires a block to be closed before the next one opens.
      if (this.thinkingOpen) {
        this.thinkingOpen = false;
        out += sse('content_block_stop', {
          type: 'content_block_stop',
          index: this.thinkingIndex,
        });
      }
      if (!this.textOpen) {
        this.textOpen = true;
        out += sse('content_block_start', {
          type: 'content_block_start',
          index: this.nextIndex,
          content_block: { type: 'text', text: '' },
        });
        this.textIndex = this.nextIndex;
        this.nextIndex++;
      }
      out += sse('content_block_delta', {
        type: 'content_block_delta',
        index: this.textIndex,
        delta: { type: 'text_delta', text },
      });
    }

    for (const tc of asArray(delta.tool_calls)) {
      if (!isObj(tc)) continue;
      const oaIndex = num(tc.index, 0);
      const fn = isObj(tc.function) ? tc.function : {};
      let blockIndex = this.toolBlocks.get(oaIndex);
      if (blockIndex === undefined) {
        blockIndex = this.nextIndex++;
        this.toolBlocks.set(oaIndex, blockIndex);
        out += sse('content_block_start', {
          type: 'content_block_start',
          index: blockIndex,
          content_block: {
            type: 'tool_use',
            id: String(tc.id ?? shortId('toolu_')),
            name: String(fn.name ?? ''),
            input: {},
          },
        });
      }
      const args = fn.arguments;
      if (typeof args === 'string' && args) {
        out += sse('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'input_json_delta', partial_json: args },
        });
      }
    }

    return out;
  }

  private textIndex = 0;

  private ensureStarted(): string {
    if (this.started) return '';
    this.started = true;
    return sse('message_start', {
      type: 'message_start',
      message: {
        id: this.id,
        type: 'message',
        role: 'assistant',
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: this.usage.prompt,
          output_tokens: 0,
          // Anthropic clients read the cache counts off message_start, so pass
          // through whatever the OpenAI upstream reported.
          ...claudeCacheFields(this.usage),
        },
      },
    });
  }

  private finishStream(): string {
    if (this.closed) return '';
    this.closed = true;
    let out = this.ensureStarted();
    // A reply that was pure reasoning with no answer text leaves the thinking
    // block open; Anthropic clients reject a message with an unclosed block.
    if (this.thinkingOpen) {
      this.thinkingOpen = false;
      out += sse('content_block_stop', { type: 'content_block_stop', index: this.thinkingIndex });
    }
    if (this.textOpen) {
      out += sse('content_block_stop', { type: 'content_block_stop', index: this.textIndex });
    }
    for (const blockIndex of [...this.toolBlocks.values()].sort((a, b) => a - b)) {
      out += sse('content_block_stop', { type: 'content_block_stop', index: blockIndex });
    }
    const stop = this.toolBlocks.size
      ? 'tool_use'
      : openAIFinishToClaudeStop(this.finish);
    out += sse('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stop, stop_sequence: null },
      // The cache counts are repeated here, not just in message_start, because
      // OpenAI reports usage in its LAST chunk — by which point message_start
      // has long been flushed with zeros. Anthropic's own message_delta carries
      // the final cumulative usage, so a client reading either frame sees the
      // real numbers instead of a stream that looks entirely uncached.
      usage: {
        input_tokens: this.usage.prompt,
        output_tokens: this.usage.completion,
        ...claudeCacheFields(this.usage),
      },
    });
    out += sse('message_stop', { type: 'message_stop' });
    return out;
  }
}

/* ------------------------------------------------------------------ *
 * OpenAI  ->  Anthropic   (client speaks OpenAI, channel speaks Claude)
 * ------------------------------------------------------------------ */

/** Convert an OpenAI chat request into an Anthropic Messages request. */
export function openAIRequestToClaude(body: Json): Json {
  const out: Json = { model: body.model };
  const systemParts: string[] = [];
  const messages: Json[] = [];

  for (const m of asArray(body.messages)) {
    if (!isObj(m)) continue;
    const role = String(m.role ?? 'user');

    if (role === 'system' || role === 'developer') {
      const t = typeof m.content === 'string' ? m.content : claudeContentToText(m.content);
      if (t) systemParts.push(t);
      continue;
    }

    if (role === 'tool') {
      // OpenAI tool results are their own message; Anthropic nests them in a user turn.
      messages.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: String(m.tool_call_id ?? ''),
            content: typeof m.content === 'string' ? m.content : claudeContentToText(m.content),
          },
        ],
      });
      continue;
    }

    const toolCalls = asArray(m.tool_calls);
    if (role === 'assistant' && toolCalls.length) {
      const blocks: Json[] = [];
      const t = typeof m.content === 'string' ? m.content : '';
      if (t) blocks.push({ type: 'text', text: t });
      for (const tc of toolCalls) {
        if (!isObj(tc)) continue;
        const fn = isObj(tc.function) ? tc.function : {};
        let input: unknown = {};
        try {
          input = JSON.parse(String(fn.arguments ?? '{}'));
        } catch {
          input = {};
        }
        blocks.push({
          type: 'tool_use',
          id: String(tc.id ?? shortId('toolu_')),
          name: String(fn.name ?? ''),
          input,
        });
      }
      messages.push({ role: 'assistant', content: blocks });
      continue;
    }

    // Multimodal OpenAI content parts -> Anthropic blocks.
    if (Array.isArray(m.content)) {
      const blocks: Json[] = [];
      for (const part of m.content) {
        if (!isObj(part)) continue;
        if (part.type === 'text') {
          blocks.push({ type: 'text', text: String(part.text ?? '') });
        } else if (part.type === 'image_url' && isObj(part.image_url)) {
          const url = String(part.image_url.url ?? '');
          const dataUrl = url.match(/^data:([^;]+);base64,(.*)$/);
          if (dataUrl) {
            blocks.push({
              type: 'image',
              source: { type: 'base64', media_type: dataUrl[1], data: dataUrl[2] },
            });
          } else if (url) {
            blocks.push({ type: 'image', source: { type: 'url', url } });
          }
        }
      }
      messages.push({ role: role === 'assistant' ? 'assistant' : 'user', content: blocks });
      continue;
    }

    messages.push({
      role: role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content ?? ''),
    });
  }

  out.messages = messages;
  if (systemParts.length) out.system = systemParts.join('\n\n');
  // Anthropic rejects a request without max_tokens.
  out.max_tokens = num(body.max_tokens ?? body.max_completion_tokens, DEFAULT_MAX_TOKENS);
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (body.stream != null) out.stream = body.stream;
  if (body.stop != null) {
    out.stop_sequences = Array.isArray(body.stop) ? body.stop : [String(body.stop)];
  }

  const tools = asArray(body.tools);
  if (tools.length) {
    out.tools = tools.filter(isObj).map((t) => {
      const fn = isObj(t.function) ? t.function : {};
      return {
        name: String(fn.name ?? ''),
        description: String(fn.description ?? ''),
        input_schema: fn.parameters ?? { type: 'object', properties: {} },
      };
    });
  }

  // OpenAI's built-in web search has no `tools` entry — it is its own top-level
  // parameter — so it has to be turned into the Anthropic server tool explicitly
  // or the capability is silently lost on the way to a Claude channel. Same
  // mapping as the Go port's OpenAIChatRequestToClaudeMessages.
  if (isObj(body.web_search_options)) {
    const wso = body.web_search_options;
    const searchTool: Json = { type: 'web_search_20250305', name: 'web_search' };
    const size = String(wso.search_context_size ?? '');
    if (size === 'low') searchTool.max_uses = 1;
    else if (size === 'medium') searchTool.max_uses = 5;
    else if (size === 'high') searchTool.max_uses = 10;
    if (isObj(wso.user_location) && isObj(wso.user_location.approximate)) {
      const a = wso.user_location.approximate;
      const loc: Json = { type: 'approximate' };
      for (const k of ['timezone', 'country', 'region', 'city']) {
        if (a[k] != null && String(a[k])) loc[k] = String(a[k]);
      }
      searchTool.user_location = loc;
    }
    out.tools = [...asArray(out.tools), searchTool];
  }
  const tc = body.tool_choice;
  if (tc === 'auto') out.tool_choice = { type: 'auto' };
  else if (tc === 'required') out.tool_choice = { type: 'any' };
  else if (tc === 'none') out.tool_choice = { type: 'none' };
  else if (isObj(tc) && isObj(tc.function)) {
    out.tool_choice = { type: 'tool', name: String(tc.function.name ?? '') };
  }

  return out;
}

/** Map an Anthropic stop_reason onto an OpenAI finish_reason. */
export function claudeStopToOpenAIFinish(reason: unknown): string {
  switch (reason) {
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      return 'content_filter';
    default:
      return 'stop';
  }
}

/** Convert a non-streaming Anthropic message into an OpenAI chat response. */
export function claudeResponseToOpenAI(resp: Json, requestedModel: string): Json {
  let text = '';
  let thinking = '';
  const toolCalls: Json[] = [];
  const citations: Json[] = [];
  for (const block of asArray(resp.content)) {
    if (!isObj(block)) continue;
    if (block.type === 'text') {
      text += String(block.text ?? '');
      // A cited answer carries its sources on the text block. OpenAI reports the
      // same thing as message.annotations, so they are mapped rather than
      // dropped — otherwise a web-search answer arrives with no way to see where
      // it came from.
      for (const c of asArray(block.citations)) {
        if (!isObj(c) || !c.url) continue;
        citations.push({
          type: 'url_citation',
          url_citation: {
            url: String(c.url),
            title: String(c.title ?? ''),
            ...(c.cited_text != null ? { content: String(c.cited_text) } : {}),
          },
        });
      }
    } else if (block.type === 'thinking') {
      thinking += String(block.thinking ?? '');
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: String(block.id ?? shortId('call_')),
        type: 'function',
        function: {
          name: String(block.name ?? ''),
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
    // server_tool_use / web_search_tool_result blocks are the provider narrating
    // its own work. They are not tool calls the client must answer, and OpenAI
    // has no equivalent block, so they are left out of the message — their cost
    // still reaches the log via usage.server_tool_use.
  }

  const message: Json = { role: 'assistant', content: text || null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  // The de-facto OpenAI extension for a model's own reasoning, which is also
  // what the streaming converter emits — so a thinking response looks the same
  // whether or not it was streamed.
  if (thinking) message.reasoning_content = thinking;
  if (citations.length) message.annotations = citations;

  const usage = isObj(resp.usage) ? resp.usage : {};
  const u = parseCacheUsage(usage as RawUsage);
  // OpenAI's prompt_tokens is the TOTAL input and prompt_tokens_details is a
  // breakdown of it, whereas Anthropic's input_tokens excludes both cache
  // buckets — so both are added back in here. Dropping them made a cache-heavy
  // request look nearly free to an OpenAI-shaped client, and leaving the write
  // out of the total made the details not add up.
  const totalInput = u.prompt + u.cacheRead + u.cacheWrite;
  return {
    id: String(resp.id ?? shortId('chatcmpl-')),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: String(resp.model || requestedModel),
    choices: [
      {
        index: 0,
        message,
        logprobs: null,
        finish_reason: claudeStopToOpenAIFinish(resp.stop_reason),
      },
    ],
    usage: {
      prompt_tokens: totalInput,
      completion_tokens: u.completion,
      total_tokens: totalInput + u.completion,
      ...openAICacheDetails(u.cacheRead, u.cacheWrite),
    },
  };
}


export function openAIFinishToClaudeStop(reason: unknown): string {
  switch (reason) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'stop':
      return 'end_turn';
    case 'content_filter':
      return 'refusal';
    default:
      return 'end_turn';
  }
}

/** Convert a non-streaming OpenAI chat response into an Anthropic message. */
export function openAIResponseToClaude(resp: Json, requestedModel: string): Json {
  const choice = asArray(resp.choices).find(isObj) as Json | undefined;
  const message = choice && isObj(choice.message) ? choice.message : {};
  const content: Json[] = [];

  const text = message.content;
  if (typeof text === 'string' && text) {
    content.push({ type: 'text', text });
  } else if (Array.isArray(text)) {
    const joined = text
      .filter(isObj)
      .map((p) => String(p.text ?? ''))
      .join('');
    if (joined) content.push({ type: 'text', text: joined });
  }

  for (const tc of asArray(message.tool_calls)) {
    if (!isObj(tc)) continue;
    const fn = isObj(tc.function) ? tc.function : {};
    let input: unknown = {};
    try {
      input = JSON.parse(String(fn.arguments ?? '{}'));
    } catch {
      input = { _raw: String(fn.arguments ?? '') };
    }
    content.push({
      type: 'tool_use',
      id: String(tc.id ?? shortId('toolu_')),
      name: String(fn.name ?? ''),
      input,
    });
  }

  // Anthropic clients expect at least one block.
  if (!content.length) content.push({ type: 'text', text: '' });

  const usage = isObj(resp.usage) ? resp.usage : {};
  const u = parseCacheUsage(usage as RawUsage);
  return {
    id: String(resp.id ?? shortId('msg_')),
    type: 'message',
    role: 'assistant',
    model: String(resp.model || requestedModel),
    content,
    stop_reason: openAIFinishToClaudeStop(choice?.finish_reason),
    stop_sequence: null,
    usage: {
      // Anthropic's input_tokens excludes both cache buckets, OpenAI's
      // prompt_tokens includes them — parseCacheUsage has already taken them
      // out, so what is left is the uncached remainder. The buckets themselves
      // go out under the names Anthropic clients read.
      input_tokens: u.prompt,
      output_tokens: u.completion,
      ...claudeCacheFields(u),
    },
  };
}


/* ------------------------------------------------------------------ *
 * OpenAI <- Anthropic, streaming
 * ------------------------------------------------------------------ */

/**
 * Rewrites an Anthropic Messages SSE stream into OpenAI chat-completion chunks.
 *
 * Anthropic sends `event:` + `data:` pairs; OpenAI clients only read `data:`
 * lines and expect a terminating `[DONE]`. Tool-call arguments arrive as
 * input_json_delta fragments, which map onto OpenAI's tool_calls delta shape
 * keyed by index.
 */
export class ClaudeToOpenAIStream {
  private buf = '';
  private id = shortId('chatcmpl-');
  private created = Math.floor(Date.now() / 1000);
  private model: string;
  private roleSent = false;
  private finish = 'stop';
  private doneSent = false;
  /** Anthropic block index -> OpenAI tool_calls index. */
  private toolIndex = new Map<number, number>();
  private nextToolIndex = 0;
  private includeUsage: boolean;
  usage: TokenUsage = { prompt: 0, completion: 0 };

  /**
   * @param requestedModel model name to echo back in every chunk
   * @param includeUsage   the client asked for usage via
   *   `stream_options.include_usage`, so emit OpenAI's usage-only final chunk.
   *   Off by default: a client that did not ask should get byte-for-byte what it
   *   would from OpenAI.
   */
  constructor(requestedModel: string, includeUsage = false) {
    this.model = requestedModel;
    this.includeUsage = includeUsage;
  }

  private chunk(delta: Json, finishReason: string | null = null): string {
    const payload: Json = {
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
    };
    return `data: ${JSON.stringify(payload)}\n\n`;
  }

  private ensureRole(): string {
    if (this.roleSent) return '';
    this.roleSent = true;
    return this.chunk({ role: 'assistant', content: '' });
  }

  /** Feed a decoded chunk of Anthropic SSE; returns OpenAI SSE to forward. */
  push(chunk: string): string {
    this.buf += chunk;
    let out = '';
    const lines = this.buf.split('\n');
    this.buf = lines.pop() ?? '';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        out += this.handleFrame(JSON.parse(payload) as Json);
      } catch {
        /* skip malformed frame */
      }
    }
    return out;
  }

  /** Flush the buffered line and emit the terminating [DONE]. */
  end(): string {
    let out = '';
    const tail = this.buf.trim();
    this.buf = '';
    if (tail.startsWith('data:')) {
      const payload = tail.slice(5).trim();
      if (payload && payload !== '[DONE]') {
        try {
          out += this.handleFrame(JSON.parse(payload) as Json);
        } catch {
          /* partial JSON at EOF */
        }
      }
    }
    out += this.finishStream();
    return out;
  }

  private handleFrame(frame: Json): string {
    let out = '';
    const type = String(frame.type ?? '');

    if (type === 'error') {
      const err = isObj(frame.error) ? frame.error : {};
      return `data: ${JSON.stringify({
        error: { message: String(err.message ?? 'upstream error'), type: 'api_error' },
      })}\n\n`;
    }

    if (type === 'message_start' && isObj(frame.message)) {
      const msg = frame.message;
      if (msg.id) this.id = String(msg.id);
      if (msg.model) this.model = String(msg.model);
      if (isObj(msg.usage)) {
        // Anthropic reports the input and cache counts only in message_start, so
        // they have to be captured here or the request is billed as if nothing
        // was cached. The TTL slices come along because a 1h write is priced
        // above a 5m one.
        const u = parseCacheUsage(msg.usage as RawUsage);
        if (u.prompt > 0) this.usage.prompt = u.prompt;
        if (u.cacheRead > 0) this.usage.cacheRead = u.cacheRead;
        if (u.cacheWrite > 0) {
          this.usage.cacheWrite = u.cacheWrite;
          this.usage.cacheWrite5m = u.cacheWrite5m;
          this.usage.cacheWrite1h = u.cacheWrite1h;
        }
        const searches = u.toolCalls[TOOL_WEB_SEARCH];
        if (searches) this.usage.webSearchRequests = searches;
      }
      return this.ensureRole();
    }

    if (type === 'content_block_start' && isObj(frame.content_block)) {
      const block = frame.content_block;
      if (block.type === 'tool_use') {
        const blockIdx = num(frame.index, 0);
        const oaIdx = this.nextToolIndex++;
        this.toolIndex.set(blockIdx, oaIdx);
        out += this.ensureRole();
        out += this.chunk({
          tool_calls: [
            {
              index: oaIdx,
              id: String(block.id ?? shortId('call_')),
              type: 'function',
              function: { name: String(block.name ?? ''), arguments: '' },
            },
          ],
        });
      }
      return out;
    }

    if (type === 'content_block_delta' && isObj(frame.delta)) {
      const delta = frame.delta;
      out += this.ensureRole();
      if (delta.type === 'text_delta') {
        out += this.chunk({ content: String(delta.text ?? '') });
      } else if (delta.type === 'thinking_delta') {
        // Surfaced as reasoning_content, matching the de-facto OpenAI extension.
        out += this.chunk({ reasoning_content: String(delta.thinking ?? '') });
      } else if (delta.type === 'input_json_delta') {
        const oaIdx = this.toolIndex.get(num(frame.index, 0)) ?? 0;
        out += this.chunk({
          tool_calls: [
            { index: oaIdx, function: { arguments: String(delta.partial_json ?? '') } },
          ],
        });
      }
      return out;
    }

    if (type === 'message_delta') {
      if (isObj(frame.delta) && frame.delta.stop_reason) {
        this.finish = claudeStopToOpenAIFinish(frame.delta.stop_reason);
      }
      if (isObj(frame.usage)) {
        this.usage.completion = num(frame.usage.output_tokens, this.usage.completion);
        // Anthropic reports its running search count in message_delta too, and on
        // a search-heavy turn the final figure is only here — message_start was
        // sent before the model had searched anything.
        const searches = num(
          (isObj(frame.usage.server_tool_use) ? frame.usage.server_tool_use : {})
            .web_search_requests,
          0
        );
        if (searches > (this.usage.webSearchRequests ?? 0)) {
          this.usage.webSearchRequests = searches;
        }
      }
      return out;
    }

    if (type === 'message_stop') {
      return this.finishStream();
    }

    return out;
  }

  private finishStream(): string {
    if (this.doneSent) return '';
    this.doneSent = true;
    let out = this.ensureRole();
    out += this.chunk({}, this.finish);
    if (this.includeUsage) {
      // OpenAI's include_usage contract: one extra chunk with an empty choices
      // array carrying the totals. Anthropic never sends anything like it, so
      // without this a client that asked for usage on a converted stream got
      // none and had to guess at what the call cost.
      const totalInput = this.usage.prompt + (this.usage.cacheRead ?? 0) + (this.usage.cacheWrite ?? 0);
      out += `data: ${JSON.stringify({
        id: this.id,
        object: 'chat.completion.chunk',
        created: this.created,
        model: this.model,
        choices: [],
        usage: {
          prompt_tokens: totalInput,
          completion_tokens: this.usage.completion,
          total_tokens: totalInput + this.usage.completion,
          ...openAICacheDetails(this.usage.cacheRead ?? 0, this.usage.cacheWrite ?? 0),
        },
      })}\n\n`;
    }
    out += 'data: [DONE]\n\n';
    return out;
  }
}
