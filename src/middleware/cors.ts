import { createMiddleware } from 'hono/factory';
import type { Env, AppVariables } from '../types';
import { isOriginAllowed } from '../common/security';

/**
 * Credentialed CORS with explicit origin allowlist.
 * NEVER reflect arbitrary Origin when Allow-Credentials is true (CSRF / data theft).
 */
export const corsMiddleware = createMiddleware<{
  Bindings: Env;
  Variables: AppVariables;
}>(async (c, next) => {
  const origin = c.req.header('Origin');
  const allowed = isOriginAllowed(c.env, c.req.url, origin);
  const allowOrigin = origin && allowed ? origin : '';

  if (c.req.method === 'OPTIONS') {
    const headers: Record<string, string> = {
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers':
        'Authorization, Content-Type, New-Api-User, Anthropic-Version, x-api-key, x-goog-api-key, OpenAI-Organization, X-Requested-With, Cache-Control',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    if (allowOrigin) {
      headers['Access-Control-Allow-Origin'] = allowOrigin;
      headers['Access-Control-Allow-Credentials'] = 'true';
    }
    return new Response(null, { status: 204, headers });
  }

  await next();

  if (allowOrigin) {
    c.header('Access-Control-Allow-Origin', allowOrigin);
    c.header('Access-Control-Allow-Credentials', 'true');
    c.header('Vary', 'Origin');
  }
  // Security headers (API + HTML)
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // Do not leak internal error stacks via intermediate proxies
  if (!c.res.headers.get('Cache-Control') && c.req.path.startsWith('/api')) {
    c.header('Cache-Control', 'no-store');
  }
});
