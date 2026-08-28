# New API on Cloudflare Workers

A TypeScript port of [QuantumNous/new-api](https://github.com/QuantumNous/new-api)
that runs entirely on Cloudflare's free tier: Workers for the API, D1 for storage,
KV for rate limiting, and Workers Assets for the dashboard. No server, no Docker,
no database to host.

It relays OpenAI, Anthropic and Responses-format requests to any upstream that
speaks one of them, translating between protocols when the client and the upstream
disagree, and bills each call against per-user and per-token quotas.

> The upstream project is the reference implementation and is far more complete.
> This port exists because Workers' free tier cannot run the Go version — see
> [Differences from the Go project](#differences-from-the-go-project) for what is
> and is not implemented.

## What works

- **Three client protocols**: `/v1/chat/completions`, `/v1/messages` (Anthropic),
  `/v1/responses`. Streaming and non-streaming.
- **Cross-protocol translation** between Chat Completions and Anthropic Messages,
  in both directions, including tool calls, images, reasoning/thinking content and
  the built-in web-search tool.
- **Native passthrough** for providers that host their own Anthropic-compatible
  endpoint (DeepSeek, Moonshot): the body is forwarded untouched so server-side
  tools keep working.
- **Prompt-cache billing** with separate rates for cache reads, cache writes and
  the 1-hour TTL slice, normalised across the three ways providers report it.
- **Per-call tool surcharges** for provider-run web search, file search and image
  generation.
- **Quotas** per user and per token, ratio-based or flat per-request pricing, with
  a consume log the dashboard renders.
- **Usage dashboard**: per-model and per-user charts plus the group→model→channel
  flow view, aggregated from the consume log on demand.
- **Channels** with priority/weight routing, model mapping, per-group ratios,
  automatic disable of a channel whose key the provider rejects, and fallback to
  the next channel on failure.
- **Auth**: password login with session JWTs, token IP whitelists (CIDR
  supported), model and group restrictions per token.

## Deploy

You need a Cloudflare account (the free plan is enough) and Node 20+.

```bash
git clone https://github.com/whw19761006/new-api-cf-workers.git
cd new-api-cf-workers
npm install
npx wrangler login
```

**1. Create your config and the two resources.** Each create command prints an id.

```bash
cp wrangler.example.jsonc wrangler.jsonc
npx wrangler d1 create new-api-db
npx wrangler kv namespace create KV
```

`wrangler.jsonc` is gitignored, so your account's resource ids stay out of the
repo if you fork this.

**2. Put those ids in `wrangler.jsonc`**, replacing
`REPLACE_WITH_YOUR_D1_DATABASE_ID` and `REPLACE_WITH_YOUR_KV_NAMESPACE_ID`. While
you are there, set `SYSTEM_NAME` to whatever you want the dashboard to be called.

**3. Create the tables.**

```bash
npm run db:migrate:remote
```

**4. Set the two secrets.** Both must be random and at least 16 characters; the
Worker refuses to issue a login token without `SESSION_SECRET`.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npx wrangler secret put SESSION_SECRET

node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npx wrangler secret put CRYPTO_SECRET
```

`CRYPTO_SECRET` encrypts upstream API keys at rest. Changing it later makes every
stored channel key unreadable, so set it once and keep a copy.

**5. Deploy.**

```bash
npm run deploy
```

**6. Open the URL wrangler printed** and create the admin account on the setup
page. Then add a channel (an upstream base URL plus its API key), create a token,
and point your client at `https://your-worker.workers.dev/v1` with that token as
the API key.

### Choosing a channel type

The channel type decides which upstream endpoint each client protocol reaches:

| Channel type | `/v1/chat/completions` | `/v1/messages` | `/v1/responses` |
| --- | --- | --- | --- |
| OpenAI (and OpenAI-compatible) | passthrough | translated to chat | passthrough¹ |
| Anthropic | translated to messages | passthrough | not supported² |
| DeepSeek, Moonshot | passthrough | passthrough to `/anthropic/v1/messages` | passthrough¹ |

¹ Forwarded to the channel's own `/v1/responses`. An upstream that does not
implement that endpoint answers 404 — there is no fallback conversion.
² Anthropic has no Responses endpoint, so the request is forwarded and 404s. Use a
chat or messages client against an Anthropic channel.

Pick the type that matches what your upstream actually speaks. Translating away
from a provider's native protocol loses capabilities that have no equivalent on the
other side — server-side tools most of all.

## Local development

```bash
cp .dev.vars.example .dev.vars   # then fill in the two secrets
npm run db:migrate:local
npm run dev
```

Tests:

```bash
npm run check          # typecheck + verify every dashboard call has a route
npm run test:convert   # protocol conversion and billing maths, no Worker needed
npm run fake:upstream  # in one terminal: a fake provider on :8899
npm run test:e2e       # in another: the full relay against it
```

`test:e2e` also runs against a deployed Worker, which needs the fake upstream
deployed as a Pages project (a Worker cannot subrequest another Worker on the same
`workers.dev` zone — Cloudflare error 1042):

```bash
node scripts/build-fake-pages.mjs
npx wrangler pages deploy .fake-pages --project-name my-fake-upstream
E2E_USERNAME=admin E2E_PASSWORD=... node scripts/test-e2e.mjs \
  https://your-worker.workers.dev https://my-fake-upstream.pages.dev
```

A remote run leaves test channels, tokens and consume-log rows in D1. Delete them
afterwards, and add the test rows' quota back to the admin user, or the balance is
off by however much the run spent.

## Rebranding

The dashboard name comes from the `SystemName` option at runtime, so setting it in
Settings is enough for everything the app renders. Two strings are baked into the
prebuilt bundle in `public/` instead — the pre-hydration `<title>` and the homepage
hero — and `scripts/patch-public.mjs` is what rewrites them:

```bash
SITE_NAME="My Gateway" HERO_HEADLINE="..." npm run patch:web
```

Run it after `npm run fetch:web`, which replaces `public/` wholesale. The patches
are idempotent and fail loudly if upstream changed the bundle.

If you customise those two files and do not want the edits in your own commits:

```bash
git update-index --skip-worktree public/index.html \
  public/static/js/async/6357.1e7c28168f.js
```

## Free-tier limits

The binding constraint is **D1 rows written: 100,000 per day**. One relay call
writes about 11 rows, seven of them from the single consume-log INSERT and its five
indexes. That works out to roughly **9,000 API calls per day**.

Everything else has room to spare: about 38 rows read per call against a 5,000,000
daily budget, one Worker request per call against 100,000, and the relay path never
touches KV (only login, registration and SMS rate limiting do).

Two other Workers limits shape the code:

- **10 ms CPU per request.** Enough for a login at 10,000 PBKDF2 rounds (~20 ms
  peak, which the runtime tolerates) but not for per-frame JSON parsing on a long
  stream. If you add logic to the streaming path, budget it per frame.
- **50 subrequests per invocation.** A relay call uses about 5 (one upstream fetch
  plus D1 statements).

To trade dashboard filter speed for capacity, drop some of the `logs` table
indexes: removing the `type`, `model_name` and `channel` indexes takes writes from
11 to 8 rows, or about 12,500 calls per day.

## Differences from the Go project

Implemented differently on purpose:

- **`developer` role is rewritten to `system`** for OpenAI-protocol upstreams. The
  Go project picks the role name from a model-name table, which answers "what does
  OpenAI itself want" — the wrong question for a relay pointed at arbitrary
  providers, many of which only accept `system`.
- **No Redis or long-lived process cache.** Options are cached in-memory for three
  seconds per isolate; everything else reads D1. Copying the Go project's caching
  would exhaust the free tier's write budget.
- **Dashboard charts are computed from `logs` on demand.** The Go project folds
  every settled request into an in-memory map and has a background goroutine flush
  it to a second `quota_data` table. Workers has no process to run that flusher, so
  the fold would have to be written per request — one more indexed row on top of
  the eleven a relay call already writes, costing about a fifth of the daily
  ceiling. Reads are the plentiful resource here (5,000,000/day), so the same
  aggregates are grouped out of the consume log when someone opens the page.
  `token_id` and `node_name` are the only columns that cannot come from the log;
  the dashboard's own fallbacks cover both.
- **A disconnected stream is billed for the whole answer.** The Go project watches
  the request context and closes the upstream body the moment a client hangs up, so
  the provider stops generating. Workers delivers no such notice — neither
  `request.signal` nor the response stream's `cancel()` fires, both measured
  against a live deployment — so the relay drains the upstream to the end and
  charges what it produced. `waitUntil` caps how long that can take: an answer
  still generating 30 seconds after the caller left loses its log row.

Not implemented:

- **Gemini protocol conversion.** A Gemini channel only serves clients that speak
  Gemini natively.
- **Responses protocol conversion.** A Responses client needs an upstream that
  implements `/v1/responses`.
- **Reasoning-effort model suffixes** (`-thinking`, `-high`) are passed through to
  the upstream rather than parsed into parameters.
- **o-series / gpt-5 parameter adaptation** (`max_tokens` → `max_completion_tokens`,
  clearing `temperature`).
- **Vendor-specific request fields** are preserved on passthrough but dropped when
  a body is translated between protocols.
- Multi-key channels, tiered billing expressions, channel affinity, MCP connector,
  midjourney/suno/video task relays, and payment gateways.

## Credits and licence

This is a port of [QuantumNous/new-api](https://github.com/QuantumNous/new-api),
which is itself derived from [songquanpeng/one-api](https://github.com/songquanpeng/one-api).
The dashboard in `public/` is the upstream project's compiled frontend.

Licensed under the **GNU Affero General Public License v3.0** — the same licence as
the upstream project. See [LICENSE](LICENSE). If you run a modified version of this
software as a network service, the AGPL requires you to offer its source to your
users.
