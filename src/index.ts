/**
 * New API — Cloudflare Workers entry (Hono)
 * Full backend surface port of QuantumNous/new-api for Workers + D1 + KV + Assets.
 */
import { Hono } from 'hono';
import type { Env, AppVariables } from './types';
import { requestId } from './middleware/request_id';
import { corsMiddleware } from './middleware/cors';
import { apiRouter } from './router/api';
import { relayRouter } from './router/relay';

const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

app.use('*', requestId);
app.use('*', corsMiddleware);

// Health
app.get('/api/healthz', (c) => c.json({ ok: true, runtime: 'cloudflare-workers' }));

// API + Relay
app.route('/api', apiRouter);
app.route('/', relayRouter);

// JSON 404 for API-like paths
app.notFound((c) => {
  const path = new URL(c.req.url).pathname;
  if (
    path.startsWith('/api') ||
    path.startsWith('/v1') ||
    path.startsWith('/v1beta') ||
    path.startsWith('/mj') ||
    path.startsWith('/suno') ||
    path.startsWith('/pg') ||
    path.startsWith('/kling') ||
    path.startsWith('/jimeng') ||
    // Only /dashboard/billing/* is an API surface; /dashboard/* itself is an
    // SPA route, so it must fall through to index.html.
    path.startsWith('/dashboard/billing')
  ) {
    return c.json({ success: false, message: `Not Found: ${path}` }, 404);
  }
  // SPA / assets: wrangler assets not_found_handling should serve index.html.
  // If ASSETS binding is available, try it.
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text('New API JS on Cloudflare Workers. Build frontend into public/', 404);
});

app.onError((err, c) => {
  // Log the real error (visible via `wrangler tail` / Workers Logs) but do not
  // return it. Raw messages here were D1's own text, which leaks table and
  // column names to anyone who can trigger a constraint violation, e.g.
  // "D1_ERROR: UNIQUE constraint failed: users.username".
  console.error('worker error', err);
  const message = 'Internal Server Error';
  return c.json(
    {
      success: false,
      message,
      error: {
        message,
        type: 'new_api_error',
      },
    },
    500
  );
});

export default app;
