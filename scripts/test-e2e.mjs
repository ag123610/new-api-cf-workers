/**
 * End-to-end test for the relay, runnable against either a local
 * `wrangler dev` or the deployed Worker.
 *
 * Covers the full admin path (setup -> login -> channel -> token) and the four
 * relay combinations that matter:
 *
 *   client OpenAI  -> OpenAI channel     passthrough
 *   client Claude  -> OpenAI channel     claude->openai conversion
 *   client OpenAI  -> Anthropic channel  openai->claude conversion
 *   client Claude  -> Anthropic channel  passthrough
 *
 * What the upstream received is asserted by having the fake upstream echo the
 * request back *inside its reply text* (the "echo-request" trigger), so no
 * server-side state is needed and the same assertions work against a fake
 * upstream deployed as its own Worker.
 *
 * Usage:
 *   node scripts/fake-upstream.mjs                       # local only
 *   node scripts/test-e2e.mjs                            # local defaults
 *   E2E_PASSWORD=... node scripts/test-e2e.mjs <workerUrl> <upstreamUrl>
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const WORKER = (process.argv[2] || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const UPSTREAM = (process.argv[3] || process.env.FAKE_UPSTREAM || 'http://127.0.0.1:8899').replace(
  /\/+$/,
  ''
);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const IS_LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost)/.test(WORKER);

/**
 * The admin account the suite logs in as.
 *
 * The defaults are for a throwaway LOCAL database — the suite creates this
 * account on first run via /api/setup. Against a deployed Worker, pass real
 * credentials through the environment; never put them here.
 */
const ADMIN = {
  username: process.env.E2E_USERNAME || 'root',
  password: process.env.E2E_PASSWORD || 'local-e2e-only-not-a-real-password',
};

let accessToken = '';
let apiKey = '';
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL  ${name}\n      ${e.message.split('\n').slice(0, 6).join('\n      ')}`);
  }
}

const j = async (res) => {
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text), raw: text, headers: res.headers };
  } catch {
    return { status: res.status, body: null, raw: text, headers: res.headers };
  }
};

const auth = () => ({ Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' });
const relay = () => ({ Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' });

/**
 * Login is rate limited to 10 attempts / 15 min per account and this suite
 * spends several. Clear the counters so repeated runs don't lock the account
 * out. Uses --local or --remote to match the target being tested.
 */
function clearLoginRateLimits() {
  const wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js');
  const scope = IS_LOCAL ? '--local' : '--remote';
  const run = (args) =>
    execFileSync(process.execPath, [wrangler, ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  try {
    const raw = run(['kv', 'key', 'list', '--binding', 'KV', scope]);
    const keys = JSON.parse(raw.slice(raw.indexOf('[')));
    for (const { name } of keys) {
      if (name.startsWith('rl:login:')) {
        run(['kv', 'key', 'delete', '--binding', 'KV', scope, name]);
      }
    }
  } catch {
    /* best effort: a locked-out account just shows up as a login failure */
  }
}

/**
 * Pull the receipt the fake upstream embedded in its reply text. Works through
 * either protocol because both carry it as assistant text.
 */
function receiptFrom(body) {
  const text =
    body?.choices?.[0]?.message?.content ??
    body?.content?.find?.((b) => b.type === 'text')?.text ??
    '';
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`reply was not a receipt: ${String(text).slice(0, 200)}`);
  }
}

/**
 * The consume log row for one specific relay call.
 *
 * Matched on the request id the relay echoes in X-Oneapi-Request-Id rather than
 * "the newest row", so the cache assertions cannot accidentally read another
 * test's charge. The row is written after the response is sent, so a short
 * retry covers the gap.
 */
async function consumeLogFor(requestId, { attempts = 8 } = {}) {
  assert.ok(requestId, 'relay response carried no X-Oneapi-Request-Id');
  for (let i = 0; i < attempts; i++) {
    const r = await j(
      await fetch(`${WORKER}/api/log/?p=1&page_size=5&request_id=${encodeURIComponent(requestId)}`, {
        headers: auth(),
      })
    );
    const row = (r.body?.data?.items ?? r.body?.data ?? [])[0];
    if (row) return { row, other: JSON.parse(row.other || '{}') };
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error(`no consume log for request ${requestId}`);
}

console.log(`\nworker:   ${WORKER}\nupstream: ${UPSTREAM}\nmode:     ${IS_LOCAL ? 'local' : 'remote'}\n`);

clearLoginRateLimits();

// ---------------------------------------------------------------- admin path

await test('healthz responds', async () => {
  const r = await j(await fetch(`${WORKER}/api/healthz`));
  assert.equal(r.status, 200);
  assert.equal(r.body?.ok, true);
});

await test('the fake upstream is reachable from here', async () => {
  const r = await j(await fetch(`${UPSTREAM}/health`));
  assert.equal(r.status, 200, `fake upstream not up at ${UPSTREAM}`);
});

await test('setup created the root account', async () => {
  const r = await j(
    await fetch(`${WORKER}/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: ADMIN.username,
        password: ADMIN.password,
        confirmPassword: ADMIN.password,
        SelfUseModeEnabled: false,
        DemoSiteEnabled: false,
      }),
    })
  );
  // Already-initialised is the expected state on any run after the first.
  assert.ok(
    r.body?.success || /初始化/.test(r.body?.message ?? ''),
    r.raw.slice(0, 200)
  );
});

await test('login returns an access token', async () => {
  const r = await j(
    await fetch(`${WORKER}/api/user/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ADMIN),
    })
  );
  assert.ok(r.body?.success, r.raw.slice(0, 300));
  accessToken = r.body.data.access_token;
  assert.ok(accessToken, 'no access_token in login response');
});

await test('login is repeatable (the rehash path does not corrupt the hash)', async () => {
  // At 10k PBKDF2 iterations login fits the Free plan's 10ms CPU budget; the
  // first login may also rewrite the hash, so the second must still work.
  for (let i = 0; i < 2; i++) {
    const r = await j(
      await fetch(`${WORKER}/api/user/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ADMIN),
      })
    );
    assert.ok(r.body?.success, `login #${i + 1} failed: ${r.raw.slice(0, 200)}`);
  }
});

await test('wrong password is rejected', async () => {
  const r = await j(
    await fetch(`${WORKER}/api/user/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: ADMIN.username, password: 'definitely-wrong-password' }),
    })
  );
  assert.equal(r.body?.success, false);
});

await test('self profile is readable with the bearer token', async () => {
  const r = await j(await fetch(`${WORKER}/api/user/self`, { headers: auth() }));
  assert.ok(r.body?.success, r.raw.slice(0, 200));
  assert.equal(r.body.data.username, ADMIN.username);
});

// ------------------------------------------------------------------ channels

const OPENAI_MODEL = 'gpt-4o-test';
const CLAUDE_MODEL = 'claude-test';

/** Create a channel, or reuse the existing one with the same name. */
async function ensureChannel(spec) {
  const list = await j(
    await fetch(`${WORKER}/api/channel/?p=1&page_size=100`, { headers: auth() })
  );
  const items = list.body?.data?.items ?? list.body?.data ?? [];
  const existing = items.find((ch) => ch.name === spec.name);
  if (existing) {
    // Keep the upstream URL current: it changes between local and deployed runs.
    const r = await j(
      await fetch(`${WORKER}/api/channel/`, {
        method: 'PUT',
        headers: auth(),
        body: JSON.stringify({ ...spec, id: existing.id }),
      })
    );
    assert.ok(r.body?.success, `channel update failed: ${r.raw.slice(0, 300)}`);
    return existing.id;
  }
  const r = await j(
    await fetch(`${WORKER}/api/channel/`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify(spec),
    })
  );
  assert.ok(r.body?.success, `channel create failed: ${r.raw.slice(0, 300)}`);
  const after = await j(
    await fetch(`${WORKER}/api/channel/?p=1&page_size=100`, { headers: auth() })
  );
  const rows = after.body?.data?.items ?? after.body?.data ?? [];
  const made = rows.find((ch) => ch.name === spec.name);
  assert.ok(made, 'channel not found after create');
  return made.id;
}

let openaiChannelId = 0;
let claudeChannelId = 0;

await test('an OpenAI-type channel points at the fake upstream', async () => {
  openaiChannelId = await ensureChannel({
    name: 'e2e-fake-openai',
    type: 1,
    key: 'sk-fake-openai',
    base_url: `${UPSTREAM}/openai`,
    models: OPENAI_MODEL,
    group: 'default',
    status: 1,
  });
});

await test('an Anthropic-type channel points at the fake upstream', async () => {
  claudeChannelId = await ensureChannel({
    name: 'e2e-fake-claude',
    type: 14,
    key: 'sk-fake-claude',
    base_url: `${UPSTREAM}/anthropic`,
    models: CLAUDE_MODEL,
    group: 'default',
    status: 1,
  });
});

await test('a relay token is created and its key revealed once', async () => {
  const r = await j(
    await fetch(`${WORKER}/api/token/`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({
        name: `e2e-${Date.now()}`,
        expired_time: -1,
        unlimited_quota: true,
        remain_quota: 500000,
        model_limits_enabled: false,
        group: 'default',
      }),
    })
  );
  assert.ok(r.body?.success, r.raw.slice(0, 300));
  // Only the create response carries the full key; list responses mask it.
  const key = r.body.data?.key;
  assert.ok(key && !key.includes('*'), `create did not reveal the key: ${key}`);
  apiKey = key.startsWith('sk-') ? key : `sk-${key}`;
});

// --------------------------------------------------------------------- relay

await test('GET /v1/models lists both models', async () => {
  const r = await j(await fetch(`${WORKER}/v1/models`, { headers: relay() }));
  assert.equal(r.status, 200, r.raw.slice(0, 200));
  const ids = r.body.data.map((m) => m.id);
  assert.ok(ids.includes(OPENAI_MODEL), `missing ${OPENAI_MODEL} in ${ids}`);
  assert.ok(ids.includes(CLAUDE_MODEL), `missing ${CLAUDE_MODEL} in ${ids}`);
});

await test('relay without a token is rejected', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: OPENAI_MODEL, messages: [{ role: 'user', content: 'hi' }] }),
    })
  );
  assert.equal(r.status, 401);
});

await test('an unknown model returns 503 no-available-channel', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/chat/completions`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({ model: 'does-not-exist', messages: [{ role: 'user', content: 'hi' }] }),
    })
  );
  assert.equal(r.status, 503);
});

await test('OpenAI client -> OpenAI channel (passthrough)', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/chat/completions`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({ model: OPENAI_MODEL, messages: [{ role: 'user', content: 'ping' }] }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  assert.equal(r.body.object, 'chat.completion');
  assert.equal(r.body.choices[0].message.content, 'pong-openai');
});

// ------------------------------------------- conversion: Claude -> OpenAI ch
// This is the combination that used to return an empty 404: a Claude-format
// request was POSTed to the OpenAI channel's /v1/messages, which does not exist.

await test('Claude client -> OpenAI channel returns an Anthropic message', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/messages`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: OPENAI_MODEL,
        max_tokens: 64,
        system: 'be brief',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    })
  );
  assert.equal(r.status, 200, `status ${r.status}: ${r.raw.slice(0, 300)}`);
  assert.equal(r.body.type, 'message');
  assert.equal(r.body.role, 'assistant');
  assert.equal(r.body.content[0].type, 'text');
  assert.equal(r.body.content[0].text, 'pong-openai');
  assert.equal(r.body.stop_reason, 'end_turn');
  assert.ok(r.body.usage.input_tokens > 0, 'input_tokens not reported');
});

await test('the OpenAI channel received a translated chat request', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/messages`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: OPENAI_MODEL,
        max_tokens: 64,
        system: 'be brief',
        messages: [{ role: 'user', content: 'echo-request' }],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  const got = receiptFrom(r.body);
  assert.equal(got.path, '/openai/v1/chat/completions');
  // system must have been hoisted into a leading system-role message
  assert.equal(got.body.messages[0].role, 'system');
  assert.equal(got.body.messages[0].content, 'be brief');
  assert.equal(got.body.messages[1].content, 'echo-request');
  assert.equal(got.headers.authorization, 'Bearer sk-fake-openai');
});

await test('Claude client -> OpenAI channel, streaming', async () => {
  const res = await fetch(`${WORKER}/v1/messages`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: OPENAI_MODEL,
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'ping' }],
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  for (const ev of ['message_start', 'content_block_start', 'content_block_stop', 'message_stop']) {
    assert.ok(text.includes(`event: ${ev}`), `no ${ev} in stream`);
  }
  const streamed = [...text.matchAll(/"text_delta","text":"([^"]*)"/g)].map((m) => m[1]).join('');
  assert.equal(streamed, 'pong-openai');
});

// ------------------------------------------- conversion: OpenAI -> Claude ch

await test('OpenAI client -> Anthropic channel returns a chat.completion', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/chat/completions`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        messages: [
          { role: 'system', content: 'be brief' },
          { role: 'user', content: 'ping' },
        ],
      }),
    })
  );
  assert.equal(r.status, 200, `status ${r.status}: ${r.raw.slice(0, 300)}`);
  assert.equal(r.body.object, 'chat.completion');
  assert.equal(r.body.choices[0].message.content, 'pong-claude');
  assert.equal(r.body.choices[0].finish_reason, 'stop');
  assert.ok(r.body.usage.total_tokens > 0);
});

await test('the Anthropic channel received a translated messages request', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/chat/completions`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        messages: [
          { role: 'system', content: 'be brief' },
          { role: 'user', content: 'echo-request' },
        ],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  const got = receiptFrom(r.body);
  assert.equal(got.path, '/anthropic/v1/messages');
  assert.equal(got.body.system, 'be brief');
  assert.ok(got.body.max_tokens > 0, 'max_tokens missing (Anthropic requires it)');
  assert.equal(got.headers['x-api-key'], 'sk-fake-claude');
  assert.equal(got.headers['anthropic-version'], '2023-06-01');
});

await test('OpenAI client -> Anthropic channel, streaming', async () => {
  const res = await fetch(`${WORKER}/v1/chat/completions`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      stream: true,
      messages: [{ role: 'user', content: 'ping' }],
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes('data: [DONE]'), 'stream did not terminate with [DONE]');
  assert.ok(!text.includes('event: message_start'), 'anthropic events leaked through');
  const streamed = [...text.matchAll(/"content":"([^"]*)"/g)].map((m) => m[1]).join('');
  assert.ok(streamed.includes('pong-claude'), `got ${JSON.stringify(streamed)}`);
});

// --------------------------------------------------- passthrough: Anthropic

await test('Claude client -> Anthropic channel (passthrough)', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/messages`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  assert.equal(r.body.type, 'message');
  assert.equal(r.body.content[0].text, 'pong-claude');
});

await test('x-api-key auth works on /v1/messages (the Anthropic SDK style)', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  assert.equal(r.body.content[0].text, 'pong-claude');
});

// ------------------------------------------------------------- error + tools

await test('an upstream error is surfaced, not swallowed', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/messages`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: OPENAI_MODEL,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'fail-please' }],
      }),
    })
  );
  assert.equal(r.status, 429);
  assert.ok(r.body?.error, `no error object in ${r.raw.slice(0, 200)}`);
});

await test('tool calls survive Claude -> OpenAI -> Claude', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/messages`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: OPENAI_MODEL,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'use-tool' }],
        tools: [
          {
            name: 'get_weather',
            description: 'weather',
            input_schema: { type: 'object', properties: { city: { type: 'string' } } },
          },
        ],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  const toolUse = r.body.content.find((b) => b.type === 'tool_use');
  assert.ok(toolUse, `no tool_use block in ${JSON.stringify(r.body.content)}`);
  assert.equal(toolUse.name, 'get_weather');
  assert.deepEqual(toolUse.input, { city: 'SF' });
  assert.equal(r.body.stop_reason, 'tool_use');
});

await test('anthropic tools reach the OpenAI channel as function tools', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/messages`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: OPENAI_MODEL,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'echo-request' }],
        tools: [
          {
            name: 'get_weather',
            description: 'weather',
            input_schema: { type: 'object', properties: { city: { type: 'string' } } },
          },
        ],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  const got = receiptFrom(r.body);
  assert.equal(got.body.tools[0].type, 'function');
  assert.equal(got.body.tools[0].function.name, 'get_weather');
  assert.deepEqual(got.body.tools[0].function.parameters.properties, {
    city: { type: 'string' },
  });
});

await test('consumption was logged', async () => {
  const r = await j(await fetch(`${WORKER}/api/log/?p=1&page_size=20`, { headers: auth() }));
  assert.ok(r.body?.success, r.raw.slice(0, 200));
  const items = r.body.data.items ?? r.body.data;
  assert.ok(items.length > 0, 'no log rows');
});

await test('prompt-cache tokens reach the client and the consume log', async () => {
  // The fake upstream reports cache activity when the prompt says "cache-please".
  const r = await j(
    await fetch(`${WORKER}/v1/messages`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'cache-please' }],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 200));
  // Passthrough must not drop the cache counts on the way back.
  assert.equal(r.body.usage.cache_read_input_tokens, 500, r.raw.slice(0, 300));
  assert.equal(r.body.usage.cache_creation_input_tokens, 40);

  const { row, other } = await consumeLogFor(r.headers.get('x-oneapi-request-id'));
  assert.equal(other.cache_tokens, 500);
  assert.equal(other.cache_creation_tokens, 40);
  assert.ok(other.cache_ratio > 0, 'cache_ratio missing from the log');
  assert.equal(row.prompt_tokens, 9, 'the uncached input must be billed on its own');
  // The cached part must be billed cheaper than plain input: 9 uncached + 500
  // cached at 0.1x + 40 written at 1.25x is far below 549 at full rate.
  assert.ok(
    row.quota < 549 * 2,
    `cache does not look discounted: quota=${row.quota} for 9+500+40 tokens`
  );
});

await test('a 1-hour cache write costs more than a 5-minute one', async () => {
  const call = (prompt) =>
    fetch(`${WORKER}/v1/messages`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 64,
        messages: [{ role: 'user', content: prompt }],
      }),
    }).then(j);

  const flat = await call('cache-please');
  const split = await call('cache-1h-please');
  assert.equal(split.status, 200, split.raw.slice(0, 200));
  // Same 40 written tokens either way — only the TTL differs.
  assert.equal(split.body.usage.cache_creation_input_tokens, 40);

  const flatLog = await consumeLogFor(flat.headers.get('x-oneapi-request-id'));
  const splitLog = await consumeLogFor(split.headers.get('x-oneapi-request-id'));
  assert.equal(splitLog.other.cache_creation_tokens_5m, 10);
  assert.equal(splitLog.other.cache_creation_tokens_1h, 30);
  assert.ok(
    splitLog.other.cache_creation_ratio_1h > splitLog.other.cache_creation_ratio,
    'the 1h ratio must exceed the flat one'
  );
  assert.ok(
    splitLog.row.quota > flatLog.row.quota,
    `30 of 40 written tokens at the 1h rate should cost more: ${splitLog.row.quota} vs ${flatLog.row.quota}`
  );
});

await test('an OpenAI upstream cache write is not billed twice', async () => {
  // The OpenAI channel reports prompt_tokens=549 with 500 read + 40 written
  // INSIDE it. Billing the write at its own ratio and leaving it in prompt would
  // charge those 40 tokens twice, so only 9 tokens may reach prompt_tokens.
  const r = await j(
    await fetch(`${WORKER}/v1/chat/completions`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: OPENAI_MODEL,
        messages: [{ role: 'user', content: 'cache-please' }],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 200));
  const { row, other } = await consumeLogFor(r.headers.get('x-oneapi-request-id'));
  assert.equal(other.cache_tokens, 500);
  assert.equal(other.cache_creation_tokens, 40);
  assert.equal(row.prompt_tokens, 9, `549 total - 500 read - 40 written = 9, got ${row.prompt_tokens}`);
});

await test('a /v1/responses stream is forwarded byte-for-byte', async () => {
  // The Responses API has no stream_options — the fake upstream 400s if it sees
  // one — and its terminating frame does not end with a newline. A relay that
  // injects the Chat Completions flag everywhere, or that reassembles the stream
  // from split lines without flushing, breaks this: clients report "stream closed
  // before response.completed".
  const res = await fetch(`${WORKER}/v1/responses`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: OPENAI_MODEL,
      stream: true,
      input: [{ role: 'user', content: 'ping' }],
    }),
  });
  const requestId = res.headers.get('x-oneapi-request-id');
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 300));
  assert.ok(
    text.includes('event: response.completed'),
    `the terminating event never arrived:\n${text}`
  );
  assert.ok(
    text.includes('"status":"completed"'),
    `the final frame's payload was truncated:\n${text}`
  );
  // Streaming means several delta frames, not one blob at the end.
  const deltas = text.split('event: response.output_text.delta').length - 1;
  assert.ok(deltas >= 2, `expected incremental deltas, got ${deltas}`);

  const { row } = await consumeLogFor(requestId);
  assert.equal(row.prompt_tokens, 9, 'usage from the response.completed frame');
  assert.equal(row.completion_tokens, 3);
});

await test('a non-streamed /v1/responses call works too', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/responses`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: OPENAI_MODEL,
        input: [{ role: 'user', content: 'ping' }],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  assert.equal(r.body.output[0].content[0].text, 'pong-responses');
});

await test('a developer-role message is accepted by a system-only upstream', async () => {
  // Codex and several IDE agents send role "developer" for gpt-5-ish model names.
  // Most OpenAI-compatible upstreams only implement "system" and reject the other
  // with a 400 the caller cannot act on, so the relay renames it.
  const r = await j(
    await fetch(`${WORKER}/v1/chat/completions`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: OPENAI_MODEL,
        messages: [
          { role: 'developer', content: 'be brief' },
          { role: 'user', content: 'echo-request' },
        ],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  const got = receiptFrom(r.body);
  assert.equal(got.body.messages[0].role, 'system', 'developer was not renamed');
  assert.equal(got.body.messages[0].content, 'be brief');
  assert.equal(got.body.messages[1].role, 'user', 'other roles must be left alone');
});

await test('an OpenAI-protocol stream is billed from real usage, not an estimate', async () => {
  // An OpenAI upstream sends no usage on a stream unless asked, so the relay has
  // to inject stream_options.include_usage. Without it there was nothing to bill
  // from and every stream was logged with a hardcoded completion count.
  const res = await fetch(`${WORKER}/v1/chat/completions`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: OPENAI_MODEL,
      stream: true,
      messages: [{ role: 'user', content: 'cache-please' }],
    }),
  });
  assert.equal(res.status, 200);
  const requestId = res.headers.get('x-oneapi-request-id');
  const text = await res.text();

  // The caller did not ask for usage, so the frame the relay asked for on its
  // behalf must not reach them.
  assert.ok(!text.includes('"usage"'), `injected usage frame leaked to the client:\n${text}`);
  assert.ok(text.includes('data: [DONE]'), 'stream did not terminate properly');
  assert.ok(text.includes('pong-openai'), 'content was lost');

  const { row, other } = await consumeLogFor(requestId);
  assert.equal(row.prompt_tokens, 9, `billed from the upstream report, got ${row.prompt_tokens}`);
  assert.equal(row.completion_tokens, 3, 'the real completion count, not a flat fallback');
  assert.equal(other.cache_tokens, 500, 'the cache read must survive an injected usage frame');
});

await test('a client that asks for usage still gets its frame', async () => {
  const res = await fetch(`${WORKER}/v1/chat/completions`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: OPENAI_MODEL,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'ping' }],
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  const usage = text
    .split('\n\n')
    .filter((f) => f.startsWith('data:'))
    .map((f) => f.slice(5).trim())
    .filter((f) => f && f !== '[DONE]')
    .map((f) => JSON.parse(f))
    .find((f) => f.usage)?.usage;
  assert.ok(usage, `the caller asked for usage and got none:\n${text}`);
  assert.equal(usage.prompt_tokens, 9);
});

await test("DeepSeek's own cache field name is read and billed", async () => {
  // DeepSeek speaks the OpenAI protocol but reports its cache hit as
  // usage.prompt_cache_hit_tokens, leaving prompt_tokens_details empty. Reading
  // only the standard name billed cached tokens at the full input rate.
  const r = await j(
    await fetch(`${WORKER}/v1/chat/completions`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: OPENAI_MODEL,
        messages: [{ role: 'user', content: 'deepseek-cache-please' }],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 200));
  const { row, other } = await consumeLogFor(r.headers.get('x-oneapi-request-id'));
  assert.equal(other.cache_tokens, 500, `cache hit not recognised: ${row.other}`);
  assert.equal(row.prompt_tokens, 49, '549 total - 500 cached = 49 uncached');
  // 49 at 1x + 500 at 0.1x + 3 output is far below 549 at full rate.
  assert.ok(row.quota < 200, `cache not discounted: quota=${row.quota}`);
});

await test('a stream with no upstream usage is measured, not guessed flat', async () => {
  // 400 characters of content: a flat fallback would bill the same as a one-word
  // reply, which is what made every stream cost 16 completion tokens.
  const res = await fetch(`${WORKER}/v1/chat/completions`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: OPENAI_MODEL,
      stream: true,
      messages: [{ role: 'user', content: 'no-usage-please' }],
    }),
  });
  assert.equal(res.status, 200);
  const requestId = res.headers.get('x-oneapi-request-id');
  await res.text();
  const { row } = await consumeLogFor(requestId);
  assert.ok(
    row.completion_tokens >= 80,
    `400 chars should be ~100 tokens, got ${row.completion_tokens}`
  );
});

await test('the consume log carries a first-token time for streams', async () => {
  const res = await fetch(`${WORKER}/v1/messages`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'ping' }],
    }),
  });
  assert.equal(res.status, 200);
  const requestId = res.headers.get('x-oneapi-request-id');
  await res.text();
  const { row, other } = await consumeLogFor(requestId);
  // frt is what the dashboard renders as 首字; absent, it showed N/A on every row.
  assert.equal(typeof other.frt, 'number', `no frt in the log: ${row.other}`);
  assert.ok(other.frt >= 0 && other.frt < 120_000, `implausible frt: ${other.frt}`);
});

await test('a Claude client reaches a native Anthropic path without conversion', async () => {
  // A provider that hosts its own Anthropic-compatible surface (DeepSeek serves
  // /anthropic/v1/messages) must be spoken to in the protocol the caller already
  // used. Translating to Chat Completions instead dropped server-side tools —
  // web_search has no Chat Completions equivalent — so search silently did
  // nothing, and the reasoning stream had to survive a lossy round trip.
  const chId = await ensureChannel({
    name: 'e2e-fake-native-claude',
    // DeepSeek's type, pointed at the fake upstream's anthropic surface.
    type: 43,
    key: 'sk-fake-native',
    base_url: `${UPSTREAM}/native`,
    models: 'native-test',
    group: 'default',
    status: 1,
  });
  try {
    const r = await j(
      await fetch(`${WORKER}/v1/messages`, {
        method: 'POST',
        headers: relay(),
        body: JSON.stringify({
          model: 'native-test',
          max_tokens: 64,
          tools: [{ type: 'web_search_20260209', name: 'web_search' }],
          messages: [{ role: 'user', content: 'echo-request' }],
        }),
      })
    );
    assert.equal(r.status, 200, r.raw.slice(0, 300));
    const got = receiptFrom(r.body);
    // The channel's own anthropic sub-path, not /v1/messages and not chat.
    assert.equal(got.path, '/native/anthropic/v1/messages', `wrong upstream path: ${got.path}`);
    // The body must arrive untranslated, with the provider tool intact.
    assert.ok(Array.isArray(got.body.messages), 'body was translated to Chat Completions');
    assert.equal(got.body.tools[0].type, 'web_search_20260209', 'the server tool was stripped');
    assert.equal(got.headers['x-api-key'], 'sk-fake-native', 'anthropic auth header missing');
  } finally {
    await fetch(`${WORKER}/api/channel/${chId}`, { method: 'DELETE', headers: auth() });
  }
});

await test('a provider-run web search is billed per call and logged', async () => {
  // Anthropic bills a search it ran itself on top of tokens. The count arrives in
  // usage.server_tool_use, which the relay used to drop with the rest of the
  // usage object — so the surcharge was invisible and uncharged.
  const r = await j(
    await fetch(`${WORKER}/v1/messages`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'search-please' }],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  // Passthrough must not strip the count on the way back.
  assert.equal(r.body.usage.server_tool_use.web_search_requests, 3, r.raw.slice(0, 400));

  const { row, other } = await consumeLogFor(r.headers.get('x-oneapi-request-id'));
  assert.equal(other.web_search, true, `no web_search flag in the log: ${row.other}`);
  assert.equal(other.web_search_call_count, 3);
  assert.ok(other.web_search_price > 0, 'the per-call price is missing');
  // 3 searches at $10/1K calls = $0.03, which at 500000 units/USD dwarfs the
  // dozen tokens the request itself used.
  assert.ok(
    row.quota > 1000,
    `the search surcharge was not charged: quota=${row.quota} for 3 searches`
  );
});

await test('a search-free request is charged no surcharge', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/messages`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    })
  );
  assert.equal(r.status, 200);
  const { row, other } = await consumeLogFor(r.headers.get('x-oneapi-request-id'));
  assert.equal(other.web_search, undefined, `a tool flag appeared with no tool use: ${row.other}`);
  assert.ok(row.quota < 100, `unexpected surcharge: quota=${row.quota}`);
});

await test('a claude web_search tool reaches an OpenAI channel as web_search_options', async () => {
  // A provider tool has no input_schema, so forwarding it as an OpenAI function
  // produced a callable with an empty schema — rejected by the upstream, or worse,
  // the model tried to call it client-side and the turn hung.
  const r = await j(
    await fetch(`${WORKER}/v1/messages`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: OPENAI_MODEL,
        max_tokens: 64,
        tools: [
          { type: 'web_search_20260209', name: 'web_search', max_uses: 5 },
          { name: 'get_weather', description: 'w', input_schema: { type: 'object' } },
        ],
        messages: [{ role: 'user', content: 'echo-request' }],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  const got = receiptFrom(r.body);
  assert.deepEqual(got.body.web_search_options, { search_context_size: 'medium' });
  assert.equal(got.body.tools.length, 1, 'the provider tool must not become a function');
  assert.equal(got.body.tools[0].function.name, 'get_weather');
});

await test('OpenAI web_search_options reaches an Anthropic channel as a server tool', async () => {
  const r = await j(
    await fetch(`${WORKER}/v1/chat/completions`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        web_search_options: { search_context_size: 'high' },
        messages: [{ role: 'user', content: 'echo-request' }],
      }),
    })
  );
  assert.equal(r.status, 200, r.raw.slice(0, 300));
  const got = receiptFrom(r.body);
  const search = (got.body.tools || []).find((t) => t.name === 'web_search');
  assert.ok(search, `the built-in search was lost: ${JSON.stringify(got.body.tools)}`);
  assert.equal(search.type, 'web_search_20250305');
  assert.equal(search.max_uses, 10);
});

await test('a streamed provider search is billed too', async () => {
  const res = await fetch(`${WORKER}/v1/messages`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'search-please' }],
    }),
  });
  assert.equal(res.status, 200);
  const requestId = res.headers.get('x-oneapi-request-id');
  const text = await res.text();
  assert.ok(text.includes('web_search_requests'), 'the count was stripped from the stream');

  const { row, other } = await consumeLogFor(requestId);
  assert.equal(other.web_search_call_count, 3, `streamed search count lost: ${row.other}`);
  assert.ok(row.quota > 1000, `streamed search surcharge missing: quota=${row.quota}`);
});

await test('a streamed passthrough bills the cache buckets it saw', async () => {
  // Anthropic splits usage across frames — input and cache in message_start,
  // output in message_delta — so the accumulator has to merge them rather than
  // let the later frame blank out the cache counts.
  const res = await fetch(`${WORKER}/v1/messages`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'cache-1h-please' }],
    }),
  });
  assert.equal(res.status, 200);
  const requestId = res.headers.get('x-oneapi-request-id');
  const text = await res.text();
  assert.ok(text.includes('cache_creation_input_tokens'), 'cache counts stripped from the stream');

  const { row, other } = await consumeLogFor(requestId);
  assert.equal(other.cache_tokens, 500);
  assert.equal(other.cache_creation_tokens_1h, 30, `1h slice lost in the stream: ${row.other}`);
  assert.equal(row.prompt_tokens, 9);
  assert.equal(row.is_stream, 1);
});

await test('a converted stream carries the cache buckets to billing', async () => {
  // The converting path never reaches readUsage — the converter eats the frames
  // — so the counts have to come off the converter at end(). This is the case
  // that silently billed cache-heavy streams as if nothing was cached.
  const res = await fetch(`${WORKER}/v1/chat/completions`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      stream: true,
      messages: [{ role: 'user', content: 'cache-1h-please' }],
    }),
  });
  assert.equal(res.status, 200);
  const requestId = res.headers.get('x-oneapi-request-id');
  await res.text();

  const { row, other } = await consumeLogFor(requestId);
  assert.equal(other.cache_tokens, 500, `converted stream lost the cache read: ${row.other}`);
  assert.equal(other.cache_creation_tokens, 40);
  assert.equal(other.cache_creation_tokens_1h, 30, 'the TTL split did not survive conversion');
  assert.equal(row.prompt_tokens, 9);
});

await test('stream_options.include_usage reports usage on a converted stream', async () => {
  // Anthropic streams always carry usage; OpenAI only sends it when asked. On
  // the converting path the trailing usage chunk has to be synthesised, or a
  // client that asked for usage got none.
  const res = await fetch(`${WORKER}/v1/chat/completions`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'cache-please' }],
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  const frames = text
    .split('\n\n')
    .filter((f) => f.startsWith('data:'))
    .map((f) => f.slice(5).trim())
    .filter((f) => f && f !== '[DONE]')
    .map((f) => JSON.parse(f));
  const usage = frames.find((f) => f.usage)?.usage;
  assert.ok(usage, `no usage chunk in the stream: ${text.slice(0, 300)}`);
  assert.equal(usage.prompt_tokens, 549, '9 uncached + 500 read + 40 written');
  assert.equal(usage.prompt_tokens_details.cached_tokens, 500);
  assert.equal(usage.prompt_tokens_details.cache_write_tokens, 40);
});

/** Set one admin option. */
async function setOption(key, value) {
  const r = await j(
    await fetch(`${WORKER}/api/option/`, {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ key, value }),
    })
  );
  assert.ok(r.body?.success, `setting ${key} failed: ${r.raw.slice(0, 200)}`);
  // Options are cached in memory for 3s per isolate, and the isolate that
  // handled this PUT is not necessarily the one that serves the next request —
  // so a write is only reliably visible once that TTL has elapsed everywhere.
  await new Promise((res) => setTimeout(res, 3500));
}

await test('a dead channel falls back to a working one', async () => {
  // RetryTimes defaults to 1, so falling back past a dead channel is the
  // out-of-the-box behaviour. It is set explicitly here rather than relied on,
  // because a deployment that has ever saved this setting has a stored value
  // that overrides the default — the point of the test is the relay's behaviour
  // at a known setting, and that 0 genuinely disables it.
  const brokenId = await ensureChannel({
    name: 'e2e-fake-broken',
    type: 1,
    key: 'sk-fake-broken',
    // Always 503, regardless of the request body.
    base_url: `${UPSTREAM}/broken-503/openai`,
    models: OPENAI_MODEL,
    group: 'default',
    // Highest priority, so the weighted pick lands here first and the fallback
    // is what has to save the request.
    priority: 100,
    status: 1,
  });
  const call = () =>
    fetch(`${WORKER}/v1/chat/completions`, {
      method: 'POST',
      headers: relay(),
      body: JSON.stringify({
        model: OPENAI_MODEL,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    }).then(j);
  try {
    await setOption('RetryTimes', '1');
    const ops = await j(await fetch(`${WORKER}/api/channel/ops`, { headers: auth() }));
    assert.equal(ops.body?.data?.retry_times, 1, 'the dashboard must report the real budget');

    const r = await call();
    assert.equal(r.status, 200, `no fallback happened: ${r.raw.slice(0, 300)}`);
    assert.equal(r.body.choices[0].message.content, 'pong-openai');
    const retried = r.headers.get('x-new-api-retried-channels') || '';
    assert.ok(
      retried.split(',').includes(String(brokenId)),
      `the broken channel should appear in the retry trail, got ${JSON.stringify(retried)}`
    );

    // Setting it to 0 must genuinely stop the fallback, otherwise the option is
    // decorative and the per-request upstream count is not controllable.
    await setOption('RetryTimes', '0');
    const noRetry = await call();
    assert.equal(noRetry.status, 503, 'with retry off the broken channel must surface its error');
    assert.equal(noRetry.headers.get('x-new-api-retried-channels'), null);
  } finally {
    await setOption('RetryTimes', '1');
    await fetch(`${WORKER}/api/channel/${brokenId}`, { method: 'DELETE', headers: auth() });
  }
});

await test('a CIDR IP whitelist admits addresses in the range', async () => {
  // The dashboard labels this field "IP Whitelist (supports CIDR)". Exact string
  // matching meant an operator who entered a range locked the token out of every
  // address in it.
  //
  // The client address cannot be chosen from here: Cloudflare's edge rejects a
  // request that arrives carrying its own CF-Connecting-IP (error 1000), and
  // `wrangler dev` sets no such header at all. So the rules are ones that
  // classify ANY address the same way — 0.0.0.0/0 covers every IPv4 address,
  // 240.0.0.0/4 is reserved so no real client falls inside it — and locally,
  // where the header is absent, the empty string parses as neither.
  const mk = async (allow_ips) => {
    const r = await j(
      await fetch(`${WORKER}/api/token/`, {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({
          name: `e2e-ip-${Date.now()}`,
          expired_time: -1,
          unlimited_quota: true,
          model_limits_enabled: false,
          group: 'default',
          allow_ips,
        }),
      })
    );
    assert.ok(r.body?.success, `token create failed: ${r.raw.slice(0, 200)}`);
    const key = r.body.data.key;
    return { id: r.body.data.id, key: key.startsWith('sk-') ? key : `sk-${key}` };
  };
  const call = (key) =>
    fetch(`${WORKER}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: OPENAI_MODEL, messages: [{ role: 'user', content: 'ping' }] }),
    }).then(j);

  const open = await mk('0.0.0.0/0');
  const closed = await mk('240.0.0.0/4');
  try {
    const denied = await call(closed.key);
    assert.equal(denied.status, 403, 'an out-of-range client must be refused');
    assert.match(denied.raw, /IP/i);

    const allowed = await call(open.key);
    if (IS_LOCAL) {
      // No CF-Connecting-IP locally, so there is no address to admit; what
      // matters is that /0 is not treated as a match for "unknown" either.
      assert.equal(allowed.status, 403, `local runs have no client IP to match`);
    } else {
      assert.equal(allowed.status, 200, `a /0 whitelist must admit: ${allowed.raw.slice(0, 200)}`);
    }
  } finally {
    for (const t of [open, closed]) {
      await fetch(`${WORKER}/api/token/${t.id}`, { method: 'DELETE', headers: auth() });
    }
  }
});

await test('a stream is billed even when the client stops reading', async () => {
  // The bug this covers: the copy loop used to be a ReadableStream `pull`, which
  // the CLIENT drives. An SDK that stops reading at the terminating frame — the
  // normal behaviour of the OpenAI and Anthropic clients — never triggered the
  // final iteration, so the request that had already run upstream was never
  // billed and never written to the log. The user saw a successful reply with no
  // log row and no quota deducted.
  const res = await fetch(`${WORKER}/v1/chat/completions`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: OPENAI_MODEL,
      stream: true,
      messages: [{ role: 'user', content: 'stop reading me' }],
    }),
  });
  assert.equal(res.status, 200);
  const requestId = res.headers.get('x-oneapi-request-id');

  // Read one chunk, then hang up without draining — exactly what an SDK does
  // once it has seen everything it cares about.
  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel();

  const { row } = await consumeLogFor(requestId, { attempts: 16 });
  assert.equal(row.is_stream, 1);
  assert.ok(row.quota > 0, `an abandoned stream was billed nothing: quota=${row.quota}`);
});

await test('a stream abandoned mid-answer is still billed and logged', async () => {
  // Stricter than the test above: here the upstream is still sending when the
  // caller disconnects. `writer.write()` on a readable nobody drains never
  // settles and never rejects, so awaiting it hung the pump — the runtime
  // reported "your Worker's code had hung" and the request again vanished from
  // the log. The fix races every write against the request's AbortSignal.
  const res = await fetch(`${WORKER}/v1/chat/completions`, {
    method: 'POST',
    headers: relay(),
    body: JSON.stringify({
      model: OPENAI_MODEL,
      stream: true,
      // Paces the upstream so the disconnect below genuinely lands mid-stream.
      messages: [{ role: 'user', content: 'slow-stream-please no-usage-please' }],
    }),
  });
  assert.equal(res.status, 200);
  const requestId = res.headers.get('x-oneapi-request-id');

  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel();

  const { row } = await consumeLogFor(requestId, { attempts: 24 });
  assert.equal(row.is_stream, 1);
  assert.ok(
    row.quota > 0,
    `a stream cut off mid-answer was billed nothing: quota=${row.quota}`
  );
  // What the upstream produced before the disconnect is what gets billed, and
  // it must not fall back to the flat 1-token placeholder.
  assert.ok(
    row.completion_tokens > 1,
    `nothing was measured for the part that did stream: completion=${row.completion_tokens}`
  );
});

await test('the data dashboard reports the traffic the logs recorded', async () => {
  // These five endpoints used to be stubs returning [], so every chart on the
  // dashboard was empty however much traffic had gone through. They are now
  // aggregated from `logs`; this pins that a request just made shows up in them.
  const now = Math.floor(Date.now() / 1000);
  const start = now - 86400;
  const range = `start_timestamp=${start}&end_timestamp=${now}`;
  const get = async (path) => {
    const r = await j(await fetch(`${WORKER}${path}?${range}`, { headers: auth() }));
    assert.ok(r.body?.success, `${path}: ${r.raw.slice(0, 200)}`);
    assert.ok(Array.isArray(r.body.data), `${path} did not return an array`);
    return r.body.data;
  };

  const byModel = await get('/api/data');
  assert.ok(byModel.length > 0, 'no per-model rows for a window with traffic in it');
  const sample = byModel[0];
  // The hour bucket the Go writer applies at insert time is applied in the
  // GROUP BY here, so every created_at must land exactly on an hour.
  assert.equal(sample.created_at % 3600, 0, `not an hour bucket: ${sample.created_at}`);
  assert.ok(sample.count > 0 && sample.quota > 0, `empty totals: ${JSON.stringify(sample)}`);
  assert.ok(sample.token_used > 0, `token_used missing: ${JSON.stringify(sample)}`);

  const byUser = await get('/api/data/users');
  assert.ok(byUser.length > 0, 'no per-user rows');
  assert.ok(byUser[0].username, 'per-user row carries no username');

  const self = await get('/api/data/self');
  assert.ok(self.length > 0, 'no rows for the caller');

  const flow = await get('/api/data/flow');
  assert.ok(flow.length > 0, 'no flow rows');
  assert.ok(flow[0].use_group, 'flow row has no group, which the chart keys on');
  assert.ok(flow[0].channel_name, 'flow row was not given a channel label');

  const flowSelf = await get('/api/data/flow/self');
  assert.ok(flowSelf.length > 0, 'no flow rows for the caller');
  // The self view is deliberately the common-user view, whoever asks for it.
  assert.equal(
    flowSelf[0].channel_id,
    undefined,
    'the self flow view must not expose which channel served the request'
  );
});

await test('a flow query with no time range is refused', async () => {
  // Unbounded, it would scan the whole logs table. The Go controller rejects it
  // for the same reason.
  const r = await j(await fetch(`${WORKER}/api/data/flow`, { headers: auth() }));
  assert.equal(r.body?.success, false, `an unbounded flow query was accepted: ${r.raw.slice(0, 200)}`);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
