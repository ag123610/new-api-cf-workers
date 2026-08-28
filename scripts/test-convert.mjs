/**
 * Unit tests for the pure modules the relay depends on:
 *   src/relay/claude.ts        protocol conversion, both directions
 *   src/common/cache_usage.ts  upstream usage -> billable buckets
 *   src/common/ip.ts           token IP allow-list matching
 *
 * These run in plain Node (no Worker, no D1) because none of them touch state.
 * Run with: npm run test:convert
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, '.test-build');

// Strip the types so Node can import the modules directly. tsc is invoked
// through its JS entry point rather than the npx shim, which Node cannot spawn
// directly on Windows. Everything lands flat in one directory, so intra-src
// imports are rewritten to match (and given the .js extension Node's ESM
// resolver requires); the AppContext import is dropped because it is types-only
// and its module drags in Hono.
mkdirSync(outDir, { recursive: true });
const sources = ['src/relay/claude.ts', 'src/common/cache_usage.ts', 'src/common/ip.ts'];
for (const rel of sources) {
  const src = readFileSync(join(root, rel), 'utf8')
    .replace(/(['"])\.\.\/common\/cache_usage\1/g, "'./cache_usage.js'")
    .replace(/^import type \{ AppContext \} from '\.\/response';$/m, 'type AppContext = any;');
  writeFileSync(join(outDir, rel.split('/').pop()), src);
}
execFileSync(
  process.execPath,
  [
    join(root, 'node_modules/typescript/bin/tsc'),
    ...sources.map((rel) => join(outDir, rel.split('/').pop())),
    '--target',
    'ES2022',
    '--module',
    'ES2022',
    '--moduleResolution',
    'bundler',
    '--outDir',
    outDir,
  ],
  { cwd: root, stdio: 'inherit' }
);

const load = (name) => import(pathToFileURL(join(outDir, name)).href);

const {
  claudeRequestToOpenAI,
  openAIResponseToClaude,
  openAIRequestToClaude,
  claudeResponseToOpenAI,
  OpenAIToClaudeStream,
  ClaudeToOpenAIStream,
  DEFAULT_MAX_TOKENS,
  isClaudeProviderTool,
} = await load('claude.js');

const { parseCacheUsage, mergeCacheUsage, emptyCacheUsage, toolPriceFor, DEFAULT_TOOL_PRICES } =
  await load('cache_usage.js');
const { ipMatches } = await load('ip.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`FAIL  ${name}`);
    console.error(e.message);
    process.exitCode = 1;
  }
}

/** Parse an Anthropic SSE string into [{event, data}]. */
function parseSSE(text) {
  const out = [];
  for (const block of text.split('\n\n')) {
    const lines = block.split('\n');
    let event = null;
    let data = null;
    for (const l of lines) {
      if (l.startsWith('event: ')) event = l.slice(7);
      else if (l.startsWith('data: ')) data = l.slice(6);
    }
    if (data === null) continue;
    out.push({ event, data: data === '[DONE]' ? '[DONE]' : JSON.parse(data) });
  }
  return out;
}

console.log('\nclaude -> openai (request)');

test('system prompt becomes a leading system message', () => {
  const r = claudeRequestToOpenAI({
    model: 'gpt-4o',
    system: 'be terse',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(r.messages[0].role, 'system');
  assert.equal(r.messages[0].content, 'be terse');
  assert.equal(r.messages[1].content, 'hi');
  assert.equal(r.max_tokens, 100);
});

test('block-array system prompt is flattened', () => {
  const r = claudeRequestToOpenAI({
    system: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }],
    messages: [],
  });
  assert.equal(r.messages[0].content, 'ab');
});

test('text-only content is sent as a string, not an array', () => {
  const r = claudeRequestToOpenAI({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  });
  assert.equal(r.messages[0].content, 'hello');
});

test('base64 image becomes a data: image_url', () => {
  const r = claudeRequestToOpenAI({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } },
        ],
      },
    ],
  });
  const parts = r.messages[0].content;
  assert.equal(parts[1].type, 'image_url');
  assert.equal(parts[1].image_url.url, 'data:image/jpeg;base64,QUJD');
});

test('tool_use becomes assistant tool_calls', () => {
  const r = claudeRequestToOpenAI({
    messages: [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'SF' } }],
      },
    ],
  });
  const tc = r.messages[0].tool_calls[0];
  assert.equal(tc.id, 'toolu_1');
  assert.equal(tc.function.name, 'get_weather');
  assert.deepEqual(JSON.parse(tc.function.arguments), { city: 'SF' });
});

test('tool_result becomes a tool-role message', () => {
  const r = claudeRequestToOpenAI({
    messages: [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '18C' }] },
    ],
  });
  assert.equal(r.messages[0].role, 'tool');
  assert.equal(r.messages[0].tool_call_id, 'toolu_1');
  assert.equal(r.messages[0].content, '18C');
});

test('tools input_schema becomes function parameters', () => {
  const r = claudeRequestToOpenAI({
    messages: [],
    tools: [{ name: 'f', description: 'd', input_schema: { type: 'object', properties: { a: {} } } }],
    tool_choice: { type: 'any' },
  });
  assert.equal(r.tools[0].type, 'function');
  assert.equal(r.tools[0].function.name, 'f');
  assert.deepEqual(r.tools[0].function.parameters.properties, { a: {} });
  assert.equal(r.tool_choice, 'required');
});

test('stop_sequences maps to stop, thinking maps to reasoning_effort', () => {
  const r = claudeRequestToOpenAI({
    messages: [],
    stop_sequences: ['END'],
    thinking: { type: 'enabled', budget_tokens: 10000 },
  });
  assert.deepEqual(r.stop, ['END']);
  assert.equal(r.reasoning_effort, 'high');
});

console.log('\nopenai -> claude (response)');

test('choices[0].message.content becomes a text block', () => {
  const r = openAIResponseToClaude(
    {
      id: 'chatcmpl-1',
      model: 'gpt-4o',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    },
    'claude-3-5-sonnet'
  );
  assert.equal(r.type, 'message');
  assert.equal(r.role, 'assistant');
  assert.equal(r.content[0].type, 'text');
  assert.equal(r.content[0].text, 'hello');
  assert.equal(r.stop_reason, 'end_turn');
  assert.equal(r.usage.input_tokens, 7);
  assert.equal(r.usage.output_tokens, 3);
});

test('finish_reason length maps to max_tokens', () => {
  const r = openAIResponseToClaude({ choices: [{ message: { content: 'x' }, finish_reason: 'length' }] }, 'm');
  assert.equal(r.stop_reason, 'max_tokens');
});

test('tool_calls become tool_use blocks and stop_reason tool_use', () => {
  const r = openAIResponseToClaude(
    {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    },
    'm'
  );
  assert.equal(r.content[0].type, 'tool_use');
  assert.equal(r.content[0].name, 'f');
  assert.deepEqual(r.content[0].input, { a: 1 });
  assert.equal(r.stop_reason, 'tool_use');
});

test('empty response still yields one content block', () => {
  const r = openAIResponseToClaude({ choices: [{ message: { content: '' } }] }, 'm');
  assert.equal(r.content.length, 1);
  assert.equal(r.content[0].text, '');
});

console.log('\nopenai -> claude (streaming)');

test('text stream produces a well-formed Anthropic event sequence', () => {
  const s = new OpenAIToClaudeStream('claude-3-5-sonnet');
  let out = '';
  out += s.push('data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{"role":"assistant"}}]}\n\n');
  out += s.push('data: {"choices":[{"delta":{"content":"He"}}]}\n\n');
  out += s.push('data: {"choices":[{"delta":{"content":"llo"}}]}\n\n');
  out += s.push('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n');
  out += s.push('data: [DONE]\n\n');
  out += s.end();

  const events = parseSSE(out);
  const names = events.map((e) => e.event);
  assert.equal(names[0], 'message_start');
  assert.equal(names.at(-1), 'message_stop');
  assert.ok(names.includes('content_block_start'));
  assert.ok(names.includes('content_block_stop'));

  const text = events
    .filter((e) => e.event === 'content_block_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'Hello');

  const md = events.find((e) => e.event === 'message_delta');
  assert.equal(md.data.delta.stop_reason, 'end_turn');
  assert.equal(md.data.usage.output_tokens, 2);
  // message_stop must be emitted exactly once even though both [DONE] and
  // end() try to close the stream.
  assert.equal(names.filter((n) => n === 'message_stop').length, 1);
});

test('chunks split mid-line are reassembled', () => {
  const s = new OpenAIToClaudeStream('m');
  let out = s.push('data: {"choices":[{"delta":{"content":"ab');
  out += s.push('c"}}]}\n\n');
  out += s.end();
  const text = parseSSE(out)
    .filter((e) => e.event === 'content_block_delta')
    .map((e) => e.data.delta.text)
    .join('');
  assert.equal(text, 'abc');
});

test('streamed tool_calls open a tool_use block with json deltas', () => {
  const s = new OpenAIToClaudeStream('m');
  let out = s.push(
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"f","arguments":""}}]}}]}\n\n'
  );
  out += s.push('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"a\\":1}"}}]}}]}\n\n');
  out += s.end();
  const events = parseSSE(out);
  const start = events.find((e) => e.event === 'content_block_start');
  assert.equal(start.data.content_block.type, 'tool_use');
  assert.equal(start.data.content_block.name, 'f');
  const delta = events.find((e) => e.event === 'content_block_delta');
  assert.equal(delta.data.delta.type, 'input_json_delta');
  assert.equal(delta.data.delta.partial_json, '{"a":1}');
  const md = events.find((e) => e.event === 'message_delta');
  assert.equal(md.data.delta.stop_reason, 'tool_use');
});

test('a truncated stream is still closed by end()', () => {
  const s = new OpenAIToClaudeStream('m');
  let out = s.push('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
  out += s.end();
  const names = parseSSE(out).map((e) => e.event);
  assert.equal(names.at(-1), 'message_stop');
  assert.ok(names.includes('content_block_stop'));
});

test('upstream error frame surfaces as an Anthropic error event', () => {
  const s = new OpenAIToClaudeStream('m');
  const out = s.push('data: {"error":{"message":"rate limited"}}\n\n');
  const ev = parseSSE(out).find((e) => e.event === 'error');
  assert.equal(ev.data.error.message, 'rate limited');
});

console.log('\nopenai -> claude (request)');

test('system message is hoisted into system, max_tokens defaulted', () => {
  const r = openAIRequestToClaude({
    model: 'claude-3-5-sonnet',
    messages: [
      { role: 'system', content: 'be terse' },
      { role: 'user', content: 'hi' },
    ],
  });
  assert.equal(r.system, 'be terse');
  assert.equal(r.messages.length, 1);
  assert.equal(r.max_tokens, DEFAULT_MAX_TOKENS);
});

test('tool-role message becomes a user tool_result block', () => {
  const r = openAIRequestToClaude({
    messages: [{ role: 'tool', tool_call_id: 'call_1', content: '18C' }],
  });
  assert.equal(r.messages[0].role, 'user');
  assert.equal(r.messages[0].content[0].type, 'tool_result');
  assert.equal(r.messages[0].content[0].tool_use_id, 'call_1');
});

test('assistant tool_calls become tool_use blocks', () => {
  const r = openAIRequestToClaude({
    messages: [
      {
        role: 'assistant',
        content: 'let me check',
        tool_calls: [{ id: 'call_1', function: { name: 'f', arguments: '{"a":1}' } }],
      },
    ],
  });
  const blocks = r.messages[0].content;
  assert.equal(blocks[0].type, 'text');
  assert.equal(blocks[1].type, 'tool_use');
  assert.deepEqual(blocks[1].input, { a: 1 });
});

test('data: image_url becomes a base64 image source', () => {
  const r = openAIRequestToClaude({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        ],
      },
    ],
  });
  const img = r.messages[0].content[1];
  assert.equal(img.source.type, 'base64');
  assert.equal(img.source.media_type, 'image/png');
  assert.equal(img.source.data, 'QUJD');
});

test('openai tools become anthropic input_schema tools', () => {
  const r = openAIRequestToClaude({
    messages: [],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    tool_choice: 'required',
  });
  assert.equal(r.tools[0].name, 'f');
  assert.deepEqual(r.tools[0].input_schema, { type: 'object' });
  assert.deepEqual(r.tool_choice, { type: 'any' });
});

// -------------------------------------------- provider-executed (server) tools

test('a provider tool is told apart from a custom one', () => {
  // A provider tool has a dated type and no input_schema; a custom tool always
  // has a schema.
  assert.equal(isClaudeProviderTool({ type: 'web_search_20260209', name: 'web_search' }), true);
  assert.equal(isClaudeProviderTool({ type: 'web_fetch_20250910', name: 'web_fetch' }), true);
  assert.equal(isClaudeProviderTool({ type: 'code_execution_20250825' }), true);
  assert.equal(isClaudeProviderTool({ type: 'bash_20250124', name: 'bash' }), true);
  assert.equal(
    isClaudeProviderTool({ name: 'get_weather', input_schema: { type: 'object' } }),
    false
  );
  // A schema means the caller wrote it, whatever the type says.
  assert.equal(
    isClaudeProviderTool({ type: 'web_search_custom', input_schema: { type: 'object' } }),
    false
  );
});

test('a claude web_search tool becomes openai web_search_options', () => {
  const r = claudeRequestToOpenAI({
    model: 'm',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [
      { type: 'web_search_20260209', name: 'web_search', max_uses: 5 },
      { name: 'get_weather', description: 'w', input_schema: { type: 'object' } },
    ],
  });
  // The provider tool must NOT become a function: it has no schema and the model
  // cannot call it client-side.
  assert.equal(r.tools.length, 1);
  assert.equal(r.tools[0].function.name, 'get_weather');
  assert.deepEqual(r.web_search_options, { search_context_size: 'medium' });
});

test('a claude web_search location survives the mapping', () => {
  const r = claudeRequestToOpenAI({
    model: 'm',
    messages: [],
    tools: [
      {
        type: 'web_search_20260209',
        name: 'web_search',
        max_uses: 10,
        user_location: { type: 'approximate', country: 'CN', city: 'Beijing' },
      },
    ],
  });
  assert.equal(r.web_search_options.search_context_size, 'high');
  assert.deepEqual(r.web_search_options.user_location, {
    type: 'approximate',
    approximate: { country: 'CN', city: 'Beijing' },
  });
  // No custom tools at all means no empty tools array.
  assert.equal(r.tools, undefined);
});

test('provider tools with no openai equivalent are dropped, not mangled', () => {
  const r = claudeRequestToOpenAI({
    model: 'm',
    messages: [],
    tools: [
      { type: 'code_execution_20250825', name: 'code_execution' },
      { type: 'text_editor_20250728', name: 'str_replace_based_edit_tool' },
    ],
  });
  // Forwarding these as functions with an empty schema made upstreams reject the
  // request or the model hang waiting for a client-side result.
  assert.equal(r.tools, undefined);
  assert.equal(r.web_search_options, undefined);
});

test('openai web_search_options becomes the anthropic server tool', () => {
  const r = openAIRequestToClaude({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    web_search_options: {
      search_context_size: 'low',
      user_location: { type: 'approximate', approximate: { country: 'US', timezone: 'UTC' } },
    },
  });
  const search = r.tools.find((t) => t.name === 'web_search');
  assert.ok(search, 'the built-in search was lost on the way to a Claude channel');
  assert.equal(search.type, 'web_search_20250305');
  assert.equal(search.max_uses, 1);
  assert.deepEqual(search.user_location, {
    type: 'approximate',
    country: 'US',
    timezone: 'UTC',
  });
});

test('web_search_options sits alongside the caller\'s own tools', () => {
  const r = openAIRequestToClaude({
    model: 'm',
    messages: [],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    web_search_options: {},
  });
  assert.equal(r.tools.length, 2);
  assert.equal(r.tools[0].name, 'f');
  assert.equal(r.tools[1].name, 'web_search');
});

console.log('\nclaude -> openai (response)');

test('content blocks become choices[0].message.content', () => {
  const r = claudeResponseToOpenAI(
    {
      id: 'msg_1',
      model: 'claude-3-5-sonnet',
      content: [{ type: 'text', text: 'hello' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 7, output_tokens: 3 },
    },
    'gpt-4o'
  );
  assert.equal(r.object, 'chat.completion');
  assert.equal(r.choices[0].message.content, 'hello');
  assert.equal(r.choices[0].finish_reason, 'stop');
  assert.equal(r.usage.total_tokens, 10);
});

test('tool_use blocks become tool_calls with finish_reason tool_calls', () => {
  const r = claudeResponseToOpenAI(
    {
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'f', input: { a: 1 } }],
      stop_reason: 'tool_use',
    },
    'm'
  );
  assert.equal(r.choices[0].finish_reason, 'tool_calls');
  assert.equal(r.choices[0].message.tool_calls[0].function.name, 'f');
  assert.equal(r.choices[0].message.tool_calls[0].function.arguments, '{"a":1}');
});

console.log('\nclaude -> openai (streaming)');

test('anthropic events become openai chunks ending in [DONE]', () => {
  const s = new ClaudeToOpenAIStream('gpt-4o');
  let out = '';
  out += s.push('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-3-5-sonnet","usage":{"input_tokens":5}}}\n\n');
  out += s.push('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
  out += s.push('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"He"}}\n\n');
  out += s.push('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"llo"}}\n\n');
  out += s.push('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n');
  out += s.push('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  out += s.end();

  const frames = parseSSE(out);
  assert.equal(frames.at(-1).data, '[DONE]');
  const text = frames
    .filter((f) => f.data !== '[DONE]' && f.data.choices?.[0]?.delta?.content)
    .map((f) => f.data.choices[0].delta.content)
    .join('');
  assert.equal(text, 'Hello');
  const last = frames.filter((f) => f.data !== '[DONE]').at(-1);
  assert.equal(last.data.choices[0].finish_reason, 'stop');
  assert.equal(frames.filter((f) => f.data === '[DONE]').length, 1);
  assert.equal(s.usage.prompt, 5);
  assert.equal(s.usage.completion, 2);
});

test('anthropic tool_use stream becomes openai tool_calls deltas', () => {
  const s = new ClaudeToOpenAIStream('m');
  let out = s.push('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"f"}}\n\n');
  out += s.push('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"a\\":1}"}}\n\n');
  out += s.push('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n');
  out += s.end();
  const frames = parseSSE(out).filter((f) => f.data !== '[DONE]');
  const start = frames.find((f) => f.data.choices[0].delta.tool_calls?.[0]?.id);
  assert.equal(start.data.choices[0].delta.tool_calls[0].function.name, 'f');
  const args = frames
    .filter((f) => f.data.choices[0].delta.tool_calls?.[0]?.function?.arguments)
    .map((f) => f.data.choices[0].delta.tool_calls[0].function.arguments)
    .join('');
  assert.equal(args, '{"a":1}');
  assert.equal(frames.at(-1).data.choices[0].finish_reason, 'tool_calls');
});

test('thinking deltas surface as reasoning_content', () => {
  const s = new ClaudeToOpenAIStream('m');
  const out = s.push('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n');
  const f = parseSSE(out).find((x) => x.data.choices?.[0]?.delta?.reasoning_content);
  assert.equal(f.data.choices[0].delta.reasoning_content, 'hmm');
});

test('a round trip through both converters preserves the text', () => {
  const claudeReq = {
    model: 'gpt-4o',
    system: 'be brief',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'ping' }],
  };
  const oaReq = claudeRequestToOpenAI(claudeReq);
  const backToClaude = openAIRequestToClaude(oaReq);
  assert.equal(backToClaude.system, 'be brief');
  assert.equal(backToClaude.messages[0].content, 'ping');
  assert.equal(backToClaude.max_tokens, 64);
});

// ------------------------------------------------------- cache usage buckets

test('anthropic usage keeps input separate from the cache buckets', () => {
  const u = parseCacheUsage({
    input_tokens: 100,
    output_tokens: 20,
    cache_read_input_tokens: 900,
    cache_creation_input_tokens: 50,
  });
  // input_tokens already excludes cache, so it must not be reduced.
  assert.equal(u.prompt, 100);
  assert.equal(u.completion, 20);
  assert.equal(u.cacheRead, 900);
  assert.equal(u.cacheWrite, 50);
});

test('openai usage subtracts cached tokens out of prompt_tokens', () => {
  const u = parseCacheUsage({
    prompt_tokens: 1000,
    completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 900 },
  });
  // prompt_tokens is the total, so the uncached remainder is 100.
  assert.equal(u.prompt, 100);
  assert.equal(u.cacheRead, 900);
  assert.equal(u.completion, 20);
});

test('anthropic cache_creation TTL slices sum into cacheWrite', () => {
  const u = parseCacheUsage({
    input_tokens: 10,
    output_tokens: 1,
    cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 70 },
  });
  assert.equal(u.cacheWrite, 100);
  assert.equal(u.cacheWrite5m, 30);
  assert.equal(u.cacheWrite1h, 70);
});

test('a flat cache-write total is attributed to the 5m slice', () => {
  const u = parseCacheUsage({
    input_tokens: 10,
    output_tokens: 1,
    cache_creation_input_tokens: 100,
  });
  // Nothing said 1h, so the whole write is charged at the 5m/flat rate rather
  // than silently costing 1.6x.
  assert.equal(u.cacheWrite, 100);
  assert.equal(u.cacheWrite5m, 100);
  assert.equal(u.cacheWrite1h, 0);
});

test('a flat total above the TTL slices puts the remainder in the 5m slice', () => {
  const u = parseCacheUsage({
    input_tokens: 10,
    cache_creation_input_tokens: 100,
    cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 },
  });
  assert.equal(u.cacheWrite, 100, 'the flat field stays authoritative');
  assert.equal(u.cacheWrite5m, 70, '100 - 30 at 1h leaves 70 at the 5m rate');
  assert.equal(u.cacheWrite1h, 30);
});

test('openai cache-write tokens come out of prompt_tokens', () => {
  const u = parseCacheUsage({
    prompt_tokens: 1000,
    completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 700, cache_write_tokens: 200 },
  });
  // prompt_tokens_details breaks prompt_tokens down, so the uncached remainder
  // is 100 — billing the write at 1.25x AND inside prompt charged it twice.
  assert.equal(u.prompt, 100);
  assert.equal(u.cacheRead, 700);
  assert.equal(u.cacheWrite, 200);
});

test('both openai cache-write spellings count once, largest wins', () => {
  const u = parseCacheUsage({
    prompt_tokens: 500,
    prompt_tokens_details: { cache_write_tokens: 40, cached_creation_tokens: 40 },
  });
  assert.equal(u.cacheWrite, 40, 'the same tokens must not be added twice');
  assert.equal(u.prompt, 460);
});

test('cache counts exceeding prompt_tokens clamp the remainder at zero', () => {
  const u = parseCacheUsage({
    prompt_tokens: 100,
    prompt_tokens_details: { cached_tokens: 90, cache_write_tokens: 90 },
  });
  // These are unadjusted prefix counts and can overlap; a negative remainder
  // would credit the caller for input it really sent.
  assert.equal(u.prompt, 0);
  assert.equal(u.cacheRead, 90);
  assert.equal(u.cacheWrite, 90);
});

test('responses-style input_tokens_details is read like prompt_tokens_details', () => {
  const u = parseCacheUsage({
    prompt_tokens: 300,
    input_tokens_details: { cached_tokens: 200 },
  });
  assert.equal(u.cacheRead, 200);
  assert.equal(u.prompt, 100);
});

test("deepseek's prompt_cache_hit_tokens counts as a cache read", () => {
  // DeepSeek speaks the OpenAI protocol but names its cache hit differently and
  // leaves prompt_tokens_details empty. hit + miss = prompt_tokens.
  const u = parseCacheUsage({
    prompt_tokens: 549,
    completion_tokens: 3,
    prompt_cache_hit_tokens: 500,
    prompt_cache_miss_tokens: 49,
  });
  assert.equal(u.cacheRead, 500);
  assert.equal(u.prompt, 49, 'the miss count is what gets billed at full rate');
  assert.equal(u.completion, 3);
});

test('a bare usage.cached_tokens is recognised too', () => {
  const u = parseCacheUsage({ prompt_tokens: 100, cached_tokens: 60 });
  assert.equal(u.cacheRead, 60);
  assert.equal(u.prompt, 40);
});

test('the standard field wins over a vendor alias', () => {
  // An upstream sending both must not have the same tokens counted twice.
  const u = parseCacheUsage({
    prompt_tokens: 500,
    prompt_tokens_details: { cached_tokens: 300 },
    prompt_cache_hit_tokens: 300,
  });
  assert.equal(u.cacheRead, 300);
  assert.equal(u.prompt, 200);
});

test('missing usage reports nothing rather than guessing', () => {
  const u = parseCacheUsage(undefined);
  assert.equal(u.prompt, 0);
  assert.equal(u.cacheRead, 0);
});

test('streamed usage frames merge instead of overwriting', () => {
  // Anthropic sends input+cache in message_start and output in message_delta.
  let u = emptyCacheUsage(50, 0);
  u = mergeCacheUsage(u, parseCacheUsage({ input_tokens: 10, cache_read_input_tokens: 500 }));
  u = mergeCacheUsage(u, parseCacheUsage({ output_tokens: 7 }));
  assert.equal(u.prompt, 10, 'the reported input must replace the estimate');
  assert.equal(u.cacheRead, 500, 'cache count from the first frame must survive');
  assert.equal(u.completion, 7);
});

test('claude -> openai response reports cache in prompt_tokens_details', () => {
  const oa = claudeResponseToOpenAI(
    {
      id: 'msg_1',
      model: 'm',
      content: [{ type: 'text', text: 'hi' }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 100,
        output_tokens: 5,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 40,
      },
    },
    'm'
  );
  // prompt_tokens is the total input and prompt_tokens_details breaks it down,
  // so both cache buckets are inside it: 100 uncached + 900 read + 40 written.
  assert.equal(oa.usage.prompt_tokens, 1040);
  assert.equal(oa.usage.prompt_tokens_details.cached_tokens, 900);
  assert.equal(oa.usage.prompt_tokens_details.cache_creation_tokens, 40);
  // OpenAI's own spelling goes out alongside the Go port's legacy one.
  assert.equal(oa.usage.prompt_tokens_details.cache_write_tokens, 40);
  assert.equal(oa.usage.total_tokens, 1045);
});

test('openai -> claude response reports cache in the anthropic fields', () => {
  const cl = openAIResponseToClaude(
    {
      id: 'chatcmpl-1',
      model: 'm',
      choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 900 },
      },
    },
    'm'
  );
  // Anthropic's input_tokens excludes the cached part.
  assert.equal(cl.usage.input_tokens, 100);
  assert.equal(cl.usage.cache_read_input_tokens, 900);
  assert.equal(cl.usage.output_tokens, 5);
});

test('a claude response carries the TTL split back out to an openai client', () => {
  const oa = claudeResponseToOpenAI(
    {
      id: 'msg_1',
      model: 'm',
      content: [{ type: 'text', text: 'hi' }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 },
      },
    },
    'm'
  );
  assert.equal(oa.usage.prompt_tokens, 60, '10 uncached + 50 written');
  assert.equal(oa.usage.prompt_tokens_details.cache_write_tokens, 50);
  // Round-tripping must not lose which slice was the expensive one.
  const back = parseCacheUsage(oa.usage);
  assert.equal(back.cacheWrite, 50);
});

test('openai -> claude keeps the cache_creation TTL breakdown', () => {
  const cl = openAIResponseToClaude(
    {
      id: 'chatcmpl-1',
      model: 'm',
      choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 150 },
      },
    },
    'm'
  );
  assert.equal(cl.usage.input_tokens, 50, 'both cache buckets leave prompt_tokens');
  assert.equal(cl.usage.cache_read_input_tokens, 800);
  assert.equal(cl.usage.cache_creation_input_tokens, 150);
  // No TTL was named upstream, so the whole write is reported as 5m — the rate
  // it was actually billed at.
  assert.deepEqual(cl.usage.cache_creation, {
    ephemeral_5m_input_tokens: 150,
    ephemeral_1h_input_tokens: 0,
  });
});

test('a converted stream carries the cache buckets to the billing layer', () => {
  const s = new ClaudeToOpenAIStream('m');
  s.push(
    `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: {
        id: 'msg_1',
        model: 'm',
        usage: {
          input_tokens: 11,
          output_tokens: 0,
          cache_read_input_tokens: 400,
          cache_creation_input_tokens: 90,
          cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 70 },
        },
      },
    })}\n\n`
  );
  s.push(
    `event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 4 },
    })}\n\n`
  );
  s.end();
  assert.equal(s.usage.prompt, 11);
  assert.equal(s.usage.completion, 4);
  assert.equal(s.usage.cacheRead, 400);
  assert.equal(s.usage.cacheWrite, 90);
  assert.equal(s.usage.cacheWrite5m, 20);
  assert.equal(s.usage.cacheWrite1h, 70, 'the 1h slice is what gets charged extra');
});

test('an openai stream reports its cache buckets as anthropic message_start', () => {
  const s = new OpenAIToClaudeStream('m');
  const out =
    s.push(
      `data: ${JSON.stringify({
        id: 'chatcmpl-1',
        model: 'm',
        choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 3,
          prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 },
        },
      })}\n\n`
    ) + s.end();
  const start = JSON.parse(out.slice(out.indexOf('data:') + 5, out.indexOf('\n\n')));
  assert.equal(start.message.usage.input_tokens, 300, '1000 - 600 read - 100 written');
  assert.equal(start.message.usage.cache_read_input_tokens, 600);
  assert.equal(start.message.usage.cache_creation_input_tokens, 100);
  assert.equal(s.usage.cacheRead, 600);
  assert.equal(s.usage.cacheWrite, 100);
});

test('cache counts arriving in the last openai chunk still reach the client', () => {
  // OpenAI reports usage in its FINAL chunk, by which point message_start has
  // already been flushed with zeros — so message_delta has to carry the real
  // figures or the whole stream looks uncached to an Anthropic client.
  const s = new OpenAIToClaudeStream('m');
  let out = s.push('data: {"id":"c1","model":"m","choices":[{"delta":{"content":"hi"}}]}\n\n');
  out += s.push(
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 900,
        completion_tokens: 4,
        prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 50 },
      },
    })}\n\n`
  );
  out += s.end();

  const events = parseSSE(out);
  const start = events.find((e) => e.event === 'message_start');
  assert.equal(start.data.message.usage.cache_read_input_tokens, undefined, 'nothing known yet');
  const md = events.find((e) => e.event === 'message_delta');
  assert.equal(md.data.usage.input_tokens, 50, '900 - 800 read - 50 written');
  assert.equal(md.data.usage.output_tokens, 4);
  assert.equal(md.data.usage.cache_read_input_tokens, 800);
  assert.equal(md.data.usage.cache_creation_input_tokens, 50);
});

test('include_usage adds openai\'s usage-only trailing chunk', () => {
  const s = new ClaudeToOpenAIStream('m', true);
  let out = s.push(
    `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: {
        id: 'msg_1',
        model: 'm',
        usage: { input_tokens: 7, cache_read_input_tokens: 300, cache_creation_input_tokens: 20 },
      },
    })}\n\n`
  );
  out += s.push(
    `event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 5 },
    })}\n\n`
  );
  out += s.end();

  const frames = out
    .split('\n\n')
    .filter((f) => f.startsWith('data:'))
    .map((f) => f.slice(5).trim())
    .filter((f) => f && f !== '[DONE]')
    .map((f) => JSON.parse(f));
  const usageFrame = frames.find((f) => f.usage);
  assert.ok(usageFrame, 'no usage chunk emitted');
  assert.deepEqual(usageFrame.choices, [], 'the usage chunk carries no choices');
  assert.equal(usageFrame.usage.prompt_tokens, 327, '7 uncached + 300 read + 20 written');
  assert.equal(usageFrame.usage.completion_tokens, 5);
  assert.equal(usageFrame.usage.prompt_tokens_details.cached_tokens, 300);
  assert.equal(usageFrame.usage.prompt_tokens_details.cache_write_tokens, 20);
  assert.ok(out.trimEnd().endsWith('data: [DONE]'), '[DONE] must stay last');
});

test('without include_usage the stream stays byte-compatible with openai', () => {
  const s = new ClaudeToOpenAIStream('m');
  let out = s.push(
    `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: { id: 'msg_1', model: 'm', usage: { input_tokens: 7 } },
    })}\n\n`
  );
  out += s.end();
  assert.ok(!out.includes('"usage"'), 'usage leaked into a stream that did not ask for it');
});

// ------------------------------------------------- token IP allow-list (CIDR)

test('a plain address matches only itself', () => {
  assert.equal(ipMatches('1.2.3.4', '1.2.3.4'), true);
  assert.equal(ipMatches('1.2.3.5', '1.2.3.4'), false);
});

test('a CIDR block matches every address inside it', () => {
  // The dashboard labels this field "IP Whitelist (supports CIDR)". Exact
  // string matching made an operator who followed that label lock the token out
  // of the whole range they meant to permit.
  assert.equal(ipMatches('10.1.2.3', '10.0.0.0/8'), true);
  assert.equal(ipMatches('10.255.255.255', '10.0.0.0/8'), true);
  assert.equal(ipMatches('11.1.2.3', '10.0.0.0/8'), false);
  assert.equal(ipMatches('203.0.113.9', '203.0.113.0/24'), true);
  assert.equal(ipMatches('203.0.114.9', '203.0.113.0/24'), false);
});

test('/32 is exact and /0 is everything', () => {
  assert.equal(ipMatches('1.2.3.4', '1.2.3.4/32'), true);
  assert.equal(ipMatches('1.2.3.5', '1.2.3.4/32'), false);
  assert.equal(ipMatches('198.51.100.7', '0.0.0.0/0'), true);
});

test('an unparseable entry denies rather than admits', () => {
  // A typo must not turn into "allow everyone".
  for (const bad of ['', 'garbage', '1.2.3.4.5', '1.2.3.0/33', '1.2.3.0/abc', '010.2.3.4']) {
    assert.equal(ipMatches('1.2.3.4', bad), false, `entry ${JSON.stringify(bad)} should not match`);
  }
});

test('a malformed client address never matches', () => {
  assert.equal(ipMatches('1.2.3.256', '1.2.3.0/24'), false);
  assert.equal(ipMatches('', '0.0.0.0/0'), false);
});

test('ipv6 addresses and blocks match', () => {
  assert.equal(ipMatches('2001:db8::1', '2001:db8::1'), true);
  assert.equal(ipMatches('2001:db8::1', '2001:db8::/32'), true);
  assert.equal(ipMatches('2001:db9::1', '2001:db8::/32'), false);
  assert.equal(ipMatches('2001:db8::1', '2001:db8::/129'), false);
});

test('the two spellings of an ipv4 address agree', () => {
  // Cloudflare sends a dotted quad; a rule may have been written either way,
  // and net.IP.Equal treats them as the same address.
  assert.equal(ipMatches('1.2.3.4', '::ffff:1.2.3.4'), true);
  assert.equal(ipMatches('::ffff:1.2.3.4', '1.2.3.4'), true);
  assert.equal(ipMatches('1.2.3.4', '::ffff:1.2.3.5'), false);
});

test('an ipv4 client is not matched by an ipv6 rule', () => {
  assert.equal(ipMatches('1.2.3.4', '::1'), false);
  assert.equal(ipMatches('1.2.3.4', '2001:db8::/32'), false);
  assert.equal(ipMatches('2001:db8::1', '10.0.0.0/8'), false);
});

// ---------------------------------------- provider tool usage and its pricing

test('anthropic server_tool_use reaches the billing buckets', () => {
  const u = parseCacheUsage({
    input_tokens: 100,
    output_tokens: 20,
    server_tool_use: { web_search_requests: 3 },
  });
  assert.equal(u.toolCalls.web_search, 3);
  assert.equal(u.prompt, 100);
});

test('a stream reporting searches twice keeps the higher count', () => {
  // Anthropic reports a running total, not a delta, so the last figure wins —
  // summing them would bill the same searches repeatedly.
  let u = emptyCacheUsage(50, 0);
  u = mergeCacheUsage(u, parseCacheUsage({ input_tokens: 10, server_tool_use: { web_search_requests: 1 } }));
  u = mergeCacheUsage(u, parseCacheUsage({ output_tokens: 7, server_tool_use: { web_search_requests: 3 } }));
  assert.equal(u.toolCalls.web_search, 3);
  assert.equal(u.completion, 7);
});

test('usage with no tool activity reports no tool calls', () => {
  const u = parseCacheUsage({ input_tokens: 5, output_tokens: 1 });
  assert.deepEqual(u.toolCalls, {});
});

test('a cited web-search answer keeps its sources as openai annotations', () => {
  // A web-search reply is only useful with its citations; OpenAI carries them as
  // message.annotations, so dropping the Anthropic ones lost the sources.
  const oa = claudeResponseToOpenAI(
    {
      id: 'msg_1',
      model: 'm',
      content: [
        {
          type: 'text',
          text: 'Mars has two moons.',
          citations: [
            { type: 'web_search_result_location', url: 'https://nasa.gov/mars', title: 'Mars', cited_text: 'two moons' },
          ],
        },
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 2, server_tool_use: { web_search_requests: 1 } },
    },
    'm'
  );
  assert.equal(oa.choices[0].message.content, 'Mars has two moons.');
  const ann = oa.choices[0].message.annotations;
  assert.ok(Array.isArray(ann) && ann.length === 1, 'citations were dropped');
  assert.equal(ann[0].type, 'url_citation');
  assert.equal(ann[0].url_citation.url, 'https://nasa.gov/mars');
  assert.equal(ann[0].url_citation.title, 'Mars');
});

test('a thinking block becomes reasoning_content on a non-streamed reply', () => {
  // The streaming converter already emits reasoning_content; a non-streamed reply
  // dropped the thinking entirely, so the same request looked different depending
  // on whether it was streamed.
  const oa = claudeResponseToOpenAI(
    {
      id: 'msg_1',
      model: 'm',
      content: [
        { type: 'thinking', thinking: 'let me count' },
        { type: 'text', text: 'two' },
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 5, output_tokens: 2 },
    },
    'm'
  );
  assert.equal(oa.choices[0].message.reasoning_content, 'let me count');
  assert.equal(oa.choices[0].message.content, 'two');
});

test('provider narration blocks do not become client tool calls', () => {
  // server_tool_use / web_search_tool_result describe work the provider already
  // did. Turning them into tool_calls made clients wait for a result that the
  // caller has no way to produce.
  const oa = claudeResponseToOpenAI(
    {
      id: 'msg_1',
      model: 'm',
      content: [
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'mars' } },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
        { type: 'text', text: 'done' },
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 5, output_tokens: 1 },
    },
    'm'
  );
  assert.equal(oa.choices[0].message.tool_calls, undefined);
  assert.equal(oa.choices[0].message.content, 'done');
  assert.equal(oa.choices[0].finish_reason, 'stop');
});

test('a converted claude stream reports its search count for billing', () => {
  const s = new ClaudeToOpenAIStream('m');
  s.push(
    `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: { id: 'm1', model: 'm', usage: { input_tokens: 11, server_tool_use: { web_search_requests: 1 } } },
    })}\n\n`
  );
  s.push(
    `event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 4, server_tool_use: { web_search_requests: 4 } },
    })}\n\n`
  );
  s.end();
  // message_start was sent before the model searched, so the final count only
  // appears in message_delta.
  assert.equal(s.usage.webSearchRequests, 4);
});

test('an openai stream passes a search count on as anthropic usage', () => {
  const s = new OpenAIToClaudeStream('m');
  const out =
    s.push(
      `data: ${JSON.stringify({
        id: 'c1',
        model: 'm',
        choices: [{ index: 0, delta: { content: 'hi' } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, server_tool_use: { web_search_requests: 2 } },
      })}\n\n`
    ) + s.end();
  assert.ok(
    out.includes('"web_search_requests":2'),
    `the search count never reached the client:\n${out}`
  );
});

test('tool prices fall back to the built-in defaults', () => {
  assert.equal(toolPriceFor(DEFAULT_TOOL_PRICES, 'web_search', 'claude-opus-5'), 10);
  assert.equal(toolPriceFor(DEFAULT_TOOL_PRICES, 'file_search', 'anything'), 2.5);
  assert.equal(toolPriceFor(DEFAULT_TOOL_PRICES, 'unknown_tool', 'm'), 0);
});

test('a model-prefixed tool price beats the flat one', () => {
  assert.equal(toolPriceFor(DEFAULT_TOOL_PRICES, 'web_search_preview', 'gpt-4o-mini-x'), 25);
  assert.equal(toolPriceFor(DEFAULT_TOOL_PRICES, 'web_search_preview', 'claude-opus-5'), 10);
});

test('the longest matching prefix wins', () => {
  const prices = { web_search: 10, 'web_search:gpt-4*': 20, 'web_search:gpt-4o*': 30 };
  assert.equal(toolPriceFor(prices, 'web_search', 'gpt-4o-mini'), 30);
  assert.equal(toolPriceFor(prices, 'web_search', 'gpt-4.1'), 20);
  assert.equal(toolPriceFor(prices, 'web_search', 'o3'), 10);
});

test('an operator override replaces the default', () => {
  const prices = { ...DEFAULT_TOOL_PRICES, web_search: 0 };
  // Zero is a valid "free" price and must not fall through to the default.
  assert.equal(toolPriceFor(prices, 'web_search', 'm'), 0);
});

rmSync(outDir, { recursive: true, force: true });console.log(`\n${passed} passed${process.exitCode ? ' (with failures)' : ''}\n`);
