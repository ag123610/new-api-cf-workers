import type { AppContext } from '../common/response';
import { ok, fail } from '../common/response';
import * as authService from '../service/auth';
import { revokeSession, revokeOtherSessions } from '../model/session';

function setNoStore(c: AppContext) {
  c.header('Cache-Control', 'no-store');
}

export async function refreshAuth(c: AppContext) {
  setNoStore(c);
  const raw = authService.readRefreshCookie(c);
  if (!raw) return fail(c, '未登录', 401, 'AUTH_TOKEN_INVALID');
  const expectedSID = c.req.header('X-New-Api-Session') || c.req.query('sid') || '';
  try {
    const ip =
      c.req.header('CF-Connecting-IP') ||
      c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
      '';
    const { bundle } = await authService.refreshLoginSession(
      c.env,
      raw,
      expectedSID,
      ip,
      c.req.header('User-Agent') || ''
    );
    authService.writeRefreshCookie(c, bundle.refresh_token, bundle.session.expires_at);
    const { refresh_token: _, ...data } = bundle;
    return ok(c, data);
  } catch (e) {
    const err = e as Error;
    if (err === authService.ErrLoginSessionMismatch) {
      return fail(c, err.message, 401, 'AUTH_SESSION_MISMATCH');
    }
    if (err === authService.ErrRefreshRace) {
      return fail(c, err.message, 401, 'AUTH_REFRESH_RACE');
    }
    authService.clearRefreshCookie(c);
    return fail(c, err.message || '刷新失败', 401, 'AUTH_TOKEN_INVALID');
  }
}

export async function authLogout(c: AppContext) {
  setNoStore(c);
  const raw = authService.readRefreshCookie(c);
  const expectedSID = c.req.header('X-New-Api-Session') || '';
  try {
    if (raw) await authService.revokeByRefreshToken(c.env, raw, expectedSID, 'logout');
  } catch (e) {
    if (e === authService.ErrLoginSessionMismatch) {
      return fail(c, (e as Error).message, 401, 'AUTH_SESSION_MISMATCH');
    }
  }
  authService.clearRefreshCookie(c);
  return ok(c, true);
}

export async function getLoginSessions(c: AppContext) {
  setNoStore(c);
  const userId = c.get('userId');
  if (!userId) return fail(c, '未登录', 401);
  if (c.get('useAccessToken')) return fail(c, '访问令牌不能管理会话');
  const list = await authService.listLoginSessions(c.env, userId, c.get('sessionId') || '');
  return ok(c, list);
}

export async function deleteLoginSession(c: AppContext) {
  setNoStore(c);
  const userId = c.get('userId');
  if (!userId) return fail(c, '未登录', 401);
  const sid = c.req.param('sid');
  if (!sid) return fail(c, '缺少会话 ID');
  await revokeSession(c.env, userId, sid, 'user_revoke');
  return ok(c, true);
}

export async function revokeOtherLoginSessions(c: AppContext) {
  setNoStore(c);
  const userId = c.get('userId');
  const sid = c.get('sessionId') || '';
  if (!userId || !sid) return fail(c, '未登录', 401);
  const n = await revokeOtherSessions(c.env, userId, sid, 'revoke_others');
  return ok(c, { count: n });
}
