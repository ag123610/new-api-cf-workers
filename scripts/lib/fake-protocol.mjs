/**
 * Protocol logic for the fake upstream, shared by the Node server
 * (scripts/fake-upstream.mjs) and the Worker build
 * (scripts/fake-upstream.worker.mjs) so both behave identically.
 *
 * Speaks OpenAI Chat Completions and Anthropic Messages. Behaviour is driven by
 * the text of the incoming request:
 *
 *   "fail-please"   -> 429 error, to check errors are surfaced and quota refunded
 *   "use-tool"      -> a tool call, to check tool round-tripping
 *   "cache-please"  -> usage reporting prompt-cache reads and writes
 *   "cache-1h-please" -> the same, with the write split across TTL buckets, so
 *                      the 1-hour slice's higher price can be asserted
 *   "deepseek-cache-please" -> DeepSeek's own cache field names, which sit at the
 *                      top level of usage instead of in prompt_tokens_details
 *   "search-please" -> the provider reports that IT ran web searches
 *                      (usage.server_tool_use), which are billed per call on top
 *                      of tokens; the non-streamed reply also carries the
 *                      server_tool_use / web_search_tool_result blocks and
 *                      citations that a real cited answer has
 *   "no-usage-please" -> a long streamed reply that reports NO usage at all, so
 *                      the relay's own measurement of what was generated can be
 *                      checked against a flat fallback
 *   "slow-stream-please" -> the frames are handed back one at a time with a delay
 *                      between them instead of in a single write, which is the
 *                      only way a client disconnect can land mid-stream. Sending
 *                      everything at once let the relay finish reading before any
 *                      abort could arrive, so nothing about disconnect handling
 *                      was actually being exercised
 *   "echo-request"  -> the received path/headers/body, encoded *in the reply
 *                      text* so it survives protocol conversion and can be
 *                      asserted on without any server-side state
 *   anything else    -> "pong-openai" / "pong-claude"
 *
 * An OpenAI-protocol stream reports usage only when the request asked for it via
 * stream_options.include_usage, and reports it in a final frame whose `choices`
 * array is empty — both are real upstream behaviour the relay has to handle.
 *
 * Two paths fail regardless of the body, for testing retry across channels
 * (which is a property of the channel, not of one request):
 *
 *   /broken-503/*   -> 503, a retryable upstream outage
 *   /broken-400/*   -> 400, which must NOT be retried
 */

export const OA_USAGE = { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 };

/**
 * Split an SSE body back into individual `data:` frames.
 *
 * Used by the slow-stream path so each frame can be written separately. Keeps
 * the blank-line terminator on every frame, because a client parses on it.
 */
export function splitFrames(sse) {
  return sse
    .split('\n\n')
    .filter((f) => f.trim())
    .map((f) => `${f}\n\n`);
}

/** Headers worth asserting on; the rest are runtime noise. */
const KEEP_HEADERS = ['authorization', 'x-api-key', 'anthropic-version', 'content-type'];

/** Flatten every text fragment of a request into one lowercase string. */
export function intent(body) {
  const parts = [];
  if (typeof body?.system === 'string') parts.push(body.system);
  else if (Array.isArray(body?.system)) for (const b of body.system) parts.push(b?.text ?? '');
  if (typeof body?.instructions === 'string') parts.push(body.instructions);
  // `messages` is Chat Completions / Anthropic; `input` is the Responses API,
  // which carries the same roles under a different name. Reading only the first
  // meant a Responses request could never trigger any behaviour flag, so those
  // paths silently fell through to the default reply.
  for (const m of body?.messages ?? body?.input ?? []) {
    if (typeof m === 'string') {
      parts.push(m);
      continue;
    }
    if (typeof m?.content === 'string') parts.push(m.content);
    else if (Array.isArray(m?.content))
      for (const b of m.content) parts.push(b?.text ?? b?.content ?? '');
  }
  if (typeof body?.input === 'string') parts.push(body.input);
  return parts.join(' ').toLowerCase();
}

/** Compact, assertable description of what the upstream actually received. */
export function receipt(path, headers, body) {
  const h = {};
  for (const k of KEEP_HEADERS) if (headers[k] != null) h[k] = headers[k];
  return JSON.stringify({ path, headers: h, body });
}

const chunk = (delta, finish = null, usage = undefined, model = 'gpt-4o-test') =>
  `data: ${JSON.stringify({
    id: 'chatcmpl-fake',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;

const oaMessage = (content, model, usage = OA_USAGE) => ({
  id: 'chatcmpl-fake',
  object: 'chat.completion',
  created: 1,
  model: model ?? 'gpt-4o-test',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage,
});

/**
 * OpenAI-shaped usage reporting prompt-cache activity.
 *
 * prompt_tokens is the TOTAL input and prompt_tokens_details breaks it down, so
 * 549 = 9 uncached + 500 read from cache + 40 written to it. Getting that
 * relationship wrong is exactly what the relay's billing has to survive.
 */
export const OA_CACHE_USAGE = {
  prompt_tokens: 549,
  completion_tokens: 3,
  total_tokens: 552,
  prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 40 },
};

/**
 * DeepSeek-shaped usage: it speaks the OpenAI protocol but reports its cache hit
 * as `prompt_cache_hit_tokens` at the top level of usage, leaving
 * prompt_tokens_details empty. hit + miss add up to prompt_tokens.
 */
export const DS_CACHE_USAGE = {
  prompt_tokens: 549,
  completion_tokens: 3,
  total_tokens: 552,
  prompt_cache_hit_tokens: 500,
  prompt_cache_miss_tokens: 49,
};

/**
 * Handle an OpenAI-protocol request.
 * @returns {{status:number, json?:object, sse?:string}}
 */
export function handleOpenAI({ path, headers, body }) {
  const want = intent(body);

  if (want.includes('fail-please')) {
    return { status: 429, json: { error: { message: 'slow down', type: 'rate_limit_error' } } };
  }

  if (want.includes('use-tool')) {
    return {
      status: 200,
      json: {
        id: 'chatcmpl-fake',
        object: 'chat.completion',
        created: 1,
        model: body?.model ?? 'gpt-4o-test',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_fake_1',
                  type: 'function',
                  function: { name: 'get_weather', arguments: '{"city":"SF"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: OA_USAGE,
      },
    };
  }

  if (want.includes('echo-request')) {
    return { status: 200, json: oaMessage(receipt(path, headers, body), body?.model) };
  }

  const usage = want.includes('deepseek-cache-please')
    ? DS_CACHE_USAGE
    : want.includes('cache-please')
      ? OA_CACHE_USAGE
      : OA_USAGE;

  if (body?.stream) {
    // A real OpenAI-protocol upstream reports usage on a stream ONLY when the
    // request carried stream_options.include_usage, and reports it in a final
    // frame whose choices array is empty. Both details matter to the relay: the
    // first is why it has to inject the flag, the second is why it has to know
    // that frame is not content.
    const askedForUsage = body?.stream_options?.include_usage === true;
    // "no-usage-please" streams a long reply and reports nothing, which is what
    // an upstream that ignores include_usage looks like.
    const silent = want.includes('no-usage-please');
    const text = silent ? 'x'.repeat(400) : 'pong-openai';
    let sse = '';
    sse += chunk({ role: 'assistant', content: '' }, null, undefined, body?.model);
    // Split into a few deltas so the relay sees a multi-frame stream.
    for (let i = 0; i < text.length; i += 100) {
      sse += chunk({ content: text.slice(i, i + 100) }, null, undefined, body?.model);
    }
    sse += chunk({}, 'stop', undefined, body?.model);
    if (askedForUsage && !silent) {
      sse += `data: ${JSON.stringify({
        id: 'chatcmpl-fake',
        object: 'chat.completion.chunk',
        created: 1,
        model: body?.model ?? 'gpt-4o-test',
        choices: [],
        usage,
      })}\n\n`;
    }
    sse += 'data: [DONE]\n\n';
    // A drip-fed stream keeps the connection open long enough for a client to
    // hang up in the middle of it. Returned as frames plus a delay rather than
    // one blob so both hosts (Node server and Worker) can pace it themselves.
    if (want.includes('slow-stream-please')) {
      return { status: 200, sseFrames: splitFrames(sse), frameDelayMs: 120 };
    }
    return { status: 200, sse };
  }

  return { status: 200, json: oaMessage('pong-openai', body?.model, usage) };
}

/**
 * Handle an Anthropic-protocol request.
 * @returns {{status:number, json?:object, sse?:string}}
 */
export function handleAnthropic({ path, headers, body }) {
  const want = intent(body);

  if (want.includes('fail-please')) {
    return {
      status: 429,
      json: { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } },
    };
  }

  // "cache-please" makes the reply report prompt-cache activity, so the relay's
  // cache billing can be exercised without a real provider. "cache-1h-please"
  // additionally splits the write across TTL buckets, which Anthropic prices
  // differently (a 1h write costs 1.6x a 5m one).
  const cacheUsage = want.includes('cache-1h-please')
    ? {
        cache_read_input_tokens: 500,
        cache_creation_input_tokens: 40,
        cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 30 },
      }
    : want.includes('cache-please')
      ? { cache_read_input_tokens: 500, cache_creation_input_tokens: 40 }
      : {};

  // "search-please" makes the provider report that IT ran searches, which is
  // billed per call on top of tokens.
  const searchUsage = want.includes('search-please')
    ? { server_tool_use: { web_search_requests: 3 } }
    : {};

  const text = want.includes('echo-request') ? receipt(path, headers, body) : 'pong-claude';

  if (body?.stream) {
    const ev = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    let sse = '';
    sse += ev('message_start', {
      type: 'message_start',
      message: {
        id: 'msg_fake',
        type: 'message',
        role: 'assistant',
        model: body?.model ?? 'claude-test',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 9, output_tokens: 0, ...cacheUsage },
      },
    });
    sse += ev('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    });
    // Split across two deltas so the test proves reassembly.
    const half = Math.ceil(text.length / 2);
    for (const part of [text.slice(0, half), text.slice(half)]) {
      sse += ev('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: part },
      });
    }
    sse += ev('content_block_stop', { type: 'content_block_stop', index: 0 });
    sse += ev('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      // A real provider reports the search count here, once it has searched —
      // message_start went out before that happened.
      usage: { output_tokens: 3, ...searchUsage },
    });
    sse += ev('message_stop', { type: 'message_stop' });
    return { status: 200, sse };
  }

  return {
    status: 200,
    json: {
      id: 'msg_fake',
      type: 'message',
      role: 'assistant',
      model: body?.model ?? 'claude-test',
      content: searchUsage.server_tool_use
        ? [
            // What a cited web-search answer actually looks like: the provider
            // narrates its own call, then answers with citations attached.
            { type: 'server_tool_use', id: 'srvtoolu_fake', name: 'web_search', input: { query: 'q' } },
            { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_fake', content: [] },
            {
              type: 'text',
              text,
              citations: [
                { type: 'web_search_result_location', url: 'https://example.com/a', title: 'A' },
              ],
            },
          ]
        : [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 9, output_tokens: 3, ...cacheUsage, ...searchUsage },
    },
  };
}

/**
 * Handle a Responses-API request (/v1/responses).
 *
 * Two behaviours here exist specifically to catch relay bugs:
 *
 *  - `stream_options` is REJECTED. It belongs to Chat Completions, not to this
 *    API, so a relay that injects it everywhere breaks Responses traffic.
 *  - the streamed reply's final frame does NOT end with a newline. A relay that
 *    reassembles the stream from split lines and forgets to flush its buffer
 *    silently drops that frame, which clients report as "stream closed before
 *    response.completed".
 *
 * @returns {{status:number, json?:object, sse?:string}}
 */
export function handleResponses({ path, headers, body }) {
  if (body?.stream_options !== undefined) {
    return {
      status: 400,
      json: {
        error: {
          message: 'Unknown parameter: stream_options.',
          type: 'invalid_request_error',
          param: 'stream_options',
        },
      },
    };
  }

  const want = intent(body);
  const text = want.includes('echo-request') ? receipt(path, headers, body) : 'pong-responses';
  const usage = { input_tokens: 9, output_tokens: 3, total_tokens: 12 };

  if (body?.stream) {
    const ev = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    let sse = '';
    sse += ev('response.created', { type: 'response.created', response: { id: 'resp_fake' } });
    const half = Math.ceil(text.length / 2);
    for (const part of [text.slice(0, half), text.slice(half)]) {
      sse += ev('response.output_text.delta', {
        type: 'response.output_text.delta',
        delta: part,
      });
    }
    // Deliberately no trailing newline on the terminating frame.
    sse += `event: response.completed\ndata: ${JSON.stringify({
      type: 'response.completed',
      response: { id: 'resp_fake', status: 'completed', usage },
    })}`;
    return { status: 200, sse };
  }

  return {
    status: 200,
    json: {
      id: 'resp_fake',
      object: 'response',
      status: 'completed',
      model: body?.model ?? 'gpt-4o-test',
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
      ],
      usage,
    },
  };
}

/** Model list, harmless to support on both protocols. */
export const MODEL_LIST = {
  object: 'list',
  data: [
    { id: 'gpt-4o-test', object: 'model' },
    { id: 'claude-test', object: 'model' },
  ],
};

/** Route a request to the right protocol handler. */
export function handle({ path, headers, body }) {
  // A whole upstream that is down, as opposed to the body-driven "fail-please".
  // Retry across channels is a property of the CHANNEL, not of the request, so
  // testing it needs a base_url that always fails while another one works.
  if (path.includes('/broken-503')) {
    return {
      status: 503,
      json: { error: { message: 'fake upstream: permanently unavailable', type: 'server_error' } },
    };
  }
  if (path.includes('/broken-400')) {
    // 400 is the caller's own bad request: retrying it on another channel just
    // burns a second upstream call for the same answer.
    return {
      status: 400,
      json: { error: { message: 'fake upstream: bad request', type: 'invalid_request_error' } },
    };
  }
  if (path.endsWith('/v1/models')) return { status: 200, json: MODEL_LIST };
  // A provider's own Anthropic-compatible sub-path, the way DeepSeek and Moonshot
  // host one. Matching on the path proves the relay targeted it rather than
  // translating the body to Chat Completions.
  const proto = path.includes('/anthropic') ? 'anthropic' : 'openai';
  if (proto === 'anthropic') return handleAnthropic({ path, headers, body: body ?? {} });
  if (path.endsWith('/v1/responses')) return handleResponses({ path, headers, body: body ?? {} });
  if (path.endsWith('/v1/chat/completions'))
    return handleOpenAI({ path, headers, body: body ?? {} });
  return { status: 404, json: { error: { message: `fake upstream: no route for ${path}` } } };
}
