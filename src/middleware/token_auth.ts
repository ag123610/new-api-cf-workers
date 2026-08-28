/**
 * API token auth for /v1 relay — port of middleware TokenAuth
 */
import { createMiddleware } from 'hono/factory';
import type { Env, AppVariables } from '../types';
import type { AppContext } from '../common/response';
import * as tokenModel from '../model/token';
import * as userModel from '../model/user';
import { UserStatusEnabled } from '../constant';
import { openAIError } from '../common/response';

/**
 * Pull the API key out of whichever header the client used.
 *
 * The `Bearer` match is case-insensitive and tolerates extra whitespace: RFC 7235
 * makes the auth scheme case-insensitive, and agents in the wild send `bearer`,
 * `BEARER` and `Bearer  <key>`. A strict `startsWith('Bearer ')` answered "You
 * did not provide an API key" for those, which clients surface as "key invalid or
 * expired" — a header-format problem disguised as a bad key.
 *
 * First header that carries a value wins; there is no fallback to a later header
 * when the first one turns out not to match a token.
 */
function extractKey(c: {
  req: { header: (n: string) => string | undefined; query: (n: string) => string | undefined };
}): string {
  const auth = (c.req.header('Authorization') || '').trim();
  if (auth) {
    const m = /^bearer\s+(.+)$/i.exec(auth);
    if (m) return m[1]!.trim();
    // A bare key with no scheme.
    if (!/\s/.test(auth)) return auth;
  }
  const xApiKey = (c.req.header('x-api-key') || '').trim();
  if (xApiKey) return xApiKey;
  const goog = (c.req.header('x-goog-api-key') || c.req.query('key') || '').trim();
  if (goog) return goog;
  return '';
}

/**
 * Resolve the group that will bill this request, rejecting one the token is no
 * longer entitled to.
 *
 * A token with no group of its own inherits the user's, which needs no check.
 * A token that names a group must still be able to use it: the group has to be
 * in the user's usable set AND have a GroupRatio, because `usingGroup` is what
 * picks the multiplier the request is charged at. Both checks mirror the Go
 * TokenAuth; `auto` is left alone because the relay resolves it separately.
 *
 * Returns the group name, or the Response to send instead.
 */
async function resolveUsingGroup(
  c: AppContext,
  tokenGroup: string,
  userGroup: string
): Promise<string | Response> {
  const name = tokenGroup.trim();
  if (!name || name === userGroup || name === 'auto') return name || userGroup;

  const { loadOptions } = await import('../common/options');
  const { getUserUsableGroups, parseGroupRatio } = await import('../controller/helpers');
  const opts = await loadOptions(c.env);
  if (!(name in getUserUsableGroups(opts, userGroup))) {
    return openAIError(c, `无权访问 ${name} 分组`, 'invalid_request_error', 403);
  }
  if (!(name in parseGroupRatio(opts))) {
    return openAIError(c, `分组 ${name} 已被弃用`, 'invalid_request_error', 403);
  }
  return name;
}

export const tokenAuth = createMiddleware<{
  Bindings: Env;
  Variables: AppVariables;
}>(async (c, next) => {
  const key = extractKey(c);
  if (!key) {
    return openAIError(c, 'You did not provide an API key.', 'invalid_request_error', 401);
  }
  const token = await tokenModel.getTokenByKey(c.env, key);
  if (!token) {
    return openAIError(c, 'Invalid API key.', 'invalid_request_error', 401);
  }
  const err = tokenModel.tokenIsValid(token);
  if (err) {
    return openAIError(c, err, 'invalid_request_error', 403);
  }
  const ip =
    c.req.header('CF-Connecting-IP') ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    '';
  if (!tokenModel.tokenAllowsIp(token, ip)) {
    return openAIError(c, 'IP not allowed for this token.', 'invalid_request_error', 403);
  }
  const user = await userModel.getUserById(c.env, token.user_id);
  if (!user || user.status !== UserStatusEnabled) {
    return openAIError(c, 'User is disabled.', 'invalid_request_error', 403);
  }
  if (user.quota <= 0 && token.unlimited_quota) {
    // still allow unlimited token if user has 0? Go checks user quota for non-unlimited
  }
  if (!token.unlimited_quota && user.quota <= 0 && token.remain_quota <= 0) {
    return openAIError(c, 'Insufficient quota.', 'insufficient_quota', 403);
  }

  // A token's group decides which group ratio bills the request, so entitlement
  // to it is re-checked on every call, not just when the token was created.
  // Without this, revoking a group (or deleting its GroupRatio) left tokens
  // already naming it billing at the old rate — and a missing ratio falls back
  // to 1, so tightening the config could quietly UNDER-charge a model priced
  // above 1. Mirrors the two checks in the Go TokenAuth. Reads options only,
  // which are cached in memory, so this costs no D1 query.
  const usingGroup = await resolveUsingGroup(c, token.group || '', user.group || 'default');
  if (typeof usingGroup !== 'string') return usingGroup;

  c.set('tokenId', token.id);
  c.set('tokenName', token.name || '');
  c.set('tokenKey', token.key);
  c.set('tokenGroup', token.group || '');
  c.set('tokenUnlimited', !!token.unlimited_quota);
  c.set('tokenRemainQuota', token.remain_quota);
  // The relay checks the model allow-list off the context rather than loading
  // this row a second time.
  c.set('tokenModelLimitEnabled', !!token.model_limits_enabled);
  c.set('tokenModelLimit', tokenModel.tokenModelLimitMap(token));
  c.set('userId', user.id);
  c.set('username', user.username);
  c.set('userRole', user.role);
  c.set('userGroup', user.group || 'default');
  c.set('userQuota', user.quota);
  c.set('usingGroup', usingGroup);

  await tokenModel.touchTokenIfStale(c.env, token);
  await next();
});

/** Token or dashboard user (for video proxy etc.) */
export const tokenOrUserAuth = createMiddleware<{
  Bindings: Env;
  Variables: AppVariables;
}>(async (c, next) => {
  const key = extractKey(c);
  if (key) {
    const token = await tokenModel.getTokenByKey(c.env, key);
    // tokenIsValid returns null when OK, error string when invalid
    if (token && !tokenModel.tokenIsValid(token)) {
      const user = await userModel.getUserById(c.env, token.user_id);
      if (user && user.status === UserStatusEnabled) {
        const ip =
          c.req.header('CF-Connecting-IP') ||
          c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
          '';
        if (tokenModel.tokenAllowsIp(token, ip)) {
          c.set('tokenId', token.id);
          c.set('tokenName', token.name || '');
          c.set('userId', user.id);
          c.set('username', user.username);
          c.set('userGroup', token.group || user.group || 'default');
          await next();
          return;
        }
      }
    }
  }
  // try JWT via userAuth path (validate session when possible)
  const { verifyAccessToken } = await import('../common/jwt');
  const auth = c.req.header('Authorization') || '';
  const t = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (t) {
    const claims = await verifyAccessToken(c.env.SESSION_SECRET, t);
    if (claims) {
      try {
        const authService = await import('../service/auth');
        await authService.validateLoginSession(c.env, {
          userId: claims.sub,
          sessionId: claims.sid,
          userAuthVersion: claims.av,
          sessionVersion: claims.sv,
        });
      } catch {
        return openAIError(c, 'Unauthorized', 'invalid_request_error', 401);
      }
      c.set('userId', claims.sub);
      c.set('username', claims.username);
      c.set('userGroup', claims.group);
      await next();
      return;
    }
  }
  return openAIError(c, 'Unauthorized', 'invalid_request_error', 401);
});

export const tokenAuthReadOnly = tokenAuth;
