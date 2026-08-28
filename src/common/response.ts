import type { Context } from 'hono';
import type { AppVariables, Env } from '../types';

export type AppEnv = { Bindings: Env; Variables: AppVariables };
export type AppContext = Context<AppEnv>;

export function ok<T>(c: AppContext, data?: T, message = '') {
  return c.json({ success: true, message, data: data ?? null });
}

export function fail(c: AppContext, message: string, status: number = 200, code?: string) {
  const body: Record<string, unknown> = { success: false, message };
  if (code) body.code = code;
  // Hono status typing is narrow; cast after validating range
  const st = status >= 400 && status < 600 ? status : status === 200 ? 200 : 400;
  return c.json(body, st as 200 | 400 | 401 | 403 | 404 | 429 | 500 | 502 | 503);
}

export function unauthorized(c: AppContext, message = 'Unauthorized', code = 'AUTH_TOKEN_INVALID') {
  return c.json({ success: false, message, code }, 401);
}

export function forbidden(c: AppContext, message = 'Forbidden', code = 'AUTH_INSUFFICIENT_PRIVILEGE') {
  return c.json({ success: false, message, code }, 403);
}

/**
 * Turn a caught error into something safe to send to a client.
 *
 * Errors thrown deliberately by this codebase carry user-facing Chinese text and
 * are passed through. Anything else — most importantly D1's own messages, which
 * name tables and columns ("D1_ERROR: UNIQUE constraint failed: users.username")
 * — is replaced with `fallback`. The original is logged so it stays debuggable
 * via `wrangler tail`.
 */
export function safeErrorMessage(e: unknown, fallback = '操作失败'): string {
  const raw = e instanceof Error ? e.message : String(e ?? '');
  console.error('handled error', raw);
  if (!raw) return fallback;
  // Internal/driver errors: never echo.
  if (/D1_ERROR|SQLITE_|SQL|no such (table|column)|constraint failed/i.test(raw)) {
    return fallback;
  }
  // Heuristic: our own messages are Chinese. Anything else is likely internal.
  return /[一-龥]/.test(raw) ? raw : fallback;
}

export function openAIError(
  c: AppContext,
  message: string,
  type = 'new_api_error',
  status = 500,
  code: string | null = null
) {
  return c.json(
    {
      error: {
        message,
        type,
        param: null,
        code,
      },
    },
    status as 500
  );
}
