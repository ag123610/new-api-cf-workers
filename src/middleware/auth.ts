/**
 * Dashboard auth — port of middleware/auth.go (session JWT + PAT access_token)
 * plus a refresh-cookie path for the bundled frontend, which authenticates by
 * cookie only (see validateRefreshCookie in service/auth.ts).
 */
import { createMiddleware } from 'hono/factory';
import { getCookie } from 'hono/cookie';
import type { Env, AppVariables } from '../types';
import type { AppContext } from '../common/response';
import { verifyAccessToken } from '../common/jwt';
import * as userModel from '../model/user';
import * as authService from '../service/auth';
import {
  REFRESH_COOKIE,
  RoleAdminUser,
  RoleCommonUser,
  RoleRootUser,
  UserStatusEnabled,
} from '../constant';
import { unauthorized, forbidden } from '../common/response';

async function resolveDashboardUser(
  c: AppContext
): Promise<{ ok: true } | { ok: false; status: 401 | 403; message: string; code: string }> {
  const auth = c.req.header('Authorization') || '';
  let token = '';
  if (auth.startsWith('Bearer ')) token = auth.slice(7).trim();
  else if (auth) token = auth.trim();

  if (!token) {
    // No bearer: fall back to the HttpOnly refresh cookie the login response
    // set. This is how the bundled dashboard authenticates every request.
    const cookie = getCookie(c, REFRESH_COOKIE) || '';
    if (cookie) {
      const resolved = await authService.validateRefreshCookie(c.env, cookie);
      if (resolved) {
        const { session, user } = resolved;
        c.set('userId', user.id);
        c.set('userRole', user.role);
        c.set('username', user.username);
        c.set('userGroup', user.group || 'default');
        c.set('userQuota', user.quota);
        c.set('authVersion', user.auth_version);
        c.set('sessionId', session.sid);
        c.set('sessionVersion', session.version);
        c.set('useAccessToken', false);
        return { ok: true };
      }
      return { ok: false, status: 401, message: '会话已失效', code: 'AUTH_TOKEN_INVALID' };
    }
    return { ok: false, status: 401, message: '未登录或令牌无效', code: 'AUTH_TOKEN_INVALID' };
  }

  // JWT access token
  const claims = await verifyAccessToken(c.env.SESSION_SECRET, token);
  if (claims) {
    try {
      await authService.validateLoginSession(c.env, {
        userId: claims.sub,
        sessionId: claims.sid,
        userAuthVersion: claims.av,
        sessionVersion: claims.sv,
      });
    } catch {
      return { ok: false, status: 401, message: '会话已失效', code: 'AUTH_TOKEN_INVALID' };
    }
    const user = await userModel.getUserById(c.env, claims.sub);
    if (!user || user.status !== UserStatusEnabled) {
      return { ok: false, status: 401, message: '用户已被封禁', code: 'AUTH_USER_DISABLED' };
    }
    c.set('userId', user.id);
    c.set('userRole', user.role);
    c.set('username', user.username);
    c.set('userGroup', user.group || 'default');
    c.set('userQuota', user.quota);
    c.set('authVersion', user.auth_version);
    c.set('sessionId', claims.sid);
    c.set('sessionVersion', claims.sv);
    c.set('useAccessToken', false);
    return { ok: true };
  }

  // PAT: users.access_token (32 char typical)
  const patUser = await userModel.getUserByAccessToken(c.env, token);
  if (patUser) {
    if (patUser.status !== UserStatusEnabled) {
      return { ok: false, status: 401, message: '用户已被封禁', code: 'AUTH_USER_DISABLED' };
    }
    c.set('userId', patUser.id);
    c.set('userRole', patUser.role);
    c.set('username', patUser.username);
    c.set('userGroup', patUser.group || 'default');
    c.set('userQuota', patUser.quota);
    c.set('authVersion', patUser.auth_version);
    c.set('sessionId', '');
    c.set('sessionVersion', 0);
    c.set('useAccessToken', true);
    return { ok: true };
  }

  return { ok: false, status: 401, message: '未登录或令牌无效', code: 'AUTH_TOKEN_INVALID' };
}

function requireRole(minRole: number) {
  return createMiddleware<{ Bindings: Env; Variables: AppVariables }>(async (c, next) => {
    const result = await resolveDashboardUser(c);
    if (!result.ok) {
      if (result.status === 403) return forbidden(c, result.message, result.code);
      return unauthorized(c, result.message, result.code);
    }
    const role = c.get('userRole') || 0;
    if (role < minRole) {
      return forbidden(c, '权限不足', 'AUTH_INSUFFICIENT_PRIVILEGE');
    }
    await next();
  });
}

export const userAuth = requireRole(RoleCommonUser);
export const adminAuth = requireRole(RoleAdminUser);
export const rootAuth = requireRole(RoleRootUser);

export const tryUserAuth = createMiddleware<{
  Bindings: Env;
  Variables: AppVariables;
}>(async (c, next) => {
  await resolveDashboardUser(c);
  await next();
});
