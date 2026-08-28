/**
 * Auth session service — port of new-api/service/auth_session.go
 * Cookie path/name/samesite match Go for frontend compatibility.
 */
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Env, AuthBundle, AuthUser, LoginSessionView, SessionRow, UserRow } from '../types';
import type { AppContext } from '../common/response';
import {
  REFRESH_COOKIE,
  LOGIN_SESSION_TTL,
  SessionStatusActive,
  UserStatusEnabled,
} from '../constant';
import { randomString, sha256Hex } from '../common/crypto';
import { signAccessToken } from '../common/jwt';
import * as userModel from '../model/user';
import * as sessionModel from '../model/session';
import { buildSelfUserData } from './permissions';

export const ErrLoginSessionInvalid = new Error('login session is invalid');
export const ErrLoginSessionRevoked = new Error('login session is revoked');
export const ErrLoginSessionMismatch = new Error('login session does not match the expected session');
export const ErrRefreshTokenInvalid = new Error('refresh token is invalid');
export const ErrRefreshRace = new Error('refresh token was already rotated');
export const ErrUserSessionLimit = new Error('too many active sessions');
export const ErrUserSessionIssuanceLimit = new Error('session issuance limit exceeded');

const ACTIVE_LIMIT = 50;
const ISSUANCE_LIMIT = 100;
const ISSUANCE_WINDOW = 24 * 60 * 60;

export interface AuthIdentity {
  userId: number;
  sessionId: string;
  userAuthVersion: number;
  sessionVersion: number;
}

function truncate(s: string, n: number): string {
  return (s || '').slice(0, n);
}

export function splitRefreshToken(raw: string): { sid: string; secret: string } | null {
  const idx = raw.indexOf('.');
  if (idx <= 0 || idx === raw.length - 1) return null;
  return { sid: raw.slice(0, idx), secret: raw.slice(idx + 1) };
}

export async function hashRefreshSecret(secret: string): Promise<string> {
  return sha256Hex(secret);
}

/** Deterministic next secret for rotation (simplified vs Go HMAC chain). */
export async function deriveNextRefreshSecret(sid: string, secret: string): Promise<string> {
  return (await sha256Hex(`${sid}:${secret}:next`)).slice(0, 64);
}

function sessionView(s: SessionRow, current: boolean): LoginSessionView {
  return {
    sid: s.sid,
    current,
    login_method: s.login_method || 'unknown',
    ip: s.ip || '',
    user_agent: s.user_agent || '',
    created_at: s.created_at,
    last_active_at: s.last_active_at,
    expires_at: s.expires_at,
  };
}

async function buildAuthBundle(
  env: Env,
  session: SessionRow,
  user: UserRow,
  rawRefreshToken: string,
  current: boolean
): Promise<AuthBundle & { refresh_token: string }> {
  const { token, expiresAt } = await signAccessToken(env.SESSION_SECRET, {
    sub: user.id,
    sid: session.sid,
    role: user.role,
    username: user.username,
    group: user.group || 'default',
    av: session.user_auth_version,
    sv: session.version,
  });
  return {
    access_token: token,
    token_type: 'Bearer',
    access_expires_at: expiresAt,
    // Must match Go setupLogin/buildSelfUserData (permissions + root sidebar)
    user: buildSelfUserData(user) as AuthUser,
    session: sessionView(session, current),
    refresh_token: rawRefreshToken,
  };
}

export async function createLoginSession(
  env: Env,
  userId: number,
  loginMethod: string,
  ip: string,
  userAgent: string,
  expectedAuthVersion = 0
): Promise<AuthBundle & { refresh_token: string }> {
  const user = await userModel.getUserById(env, userId);
  if (!user || user.status !== UserStatusEnabled || user.auth_version <= 0) {
    throw ErrLoginSessionInvalid;
  }
  if (expectedAuthVersion > 0 && user.auth_version !== expectedAuthVersion) {
    throw ErrLoginSessionRevoked;
  }
  const now = Math.floor(Date.now() / 1000);
  // Clear this user's dead rows and cap the live ones before the guards below.
  // Both counts would otherwise keep counting sessions that are already expired
  // or revoked — the issuance one looks at created_at alone — so the limits
  // would eventually lock the owner out for a day instead of just refusing a
  // genuine flood. Keeping one slot free means a legitimate login always fits.
  await sessionModel.pruneSessions(env, userId, now, ACTIVE_LIMIT - 1);
  const active = await sessionModel.countActiveSessions(env, userId, now);
  if (active >= ACTIVE_LIMIT) throw ErrUserSessionLimit;
  const issued = await sessionModel.countSessionsCreatedSince(
    env,
    userId,
    now - ISSUANCE_WINDOW
  );
  if (issued >= ISSUANCE_LIMIT) throw ErrUserSessionIssuanceLimit;

  const sid = crypto.randomUUID();
  const secret = randomString(64);
  const refreshHash = await hashRefreshSecret(secret);
  await sessionModel.createSession(env, {
    sid,
    user_id: userId,
    version: 1,
    user_auth_version: user.auth_version,
    refresh_hash: refreshHash,
    login_method: (loginMethod || 'unknown').trim() || 'unknown',
    ip: truncate(ip, 64),
    user_agent: truncate(userAgent, 512),
    created_at: now,
    last_active_at: now,
    expires_at: now + LOGIN_SESSION_TTL,
  });
  const session = await sessionModel.getSessionBySid(env, sid);
  if (!session) throw ErrLoginSessionInvalid;
  return buildAuthBundle(env, session, user, `${sid}.${secret}`, true);
}

export async function validateLoginSession(
  env: Env,
  identity: AuthIdentity
): Promise<{ session: SessionRow; user: UserRow }> {
  const session = await sessionModel.getSessionBySid(env, identity.sessionId);
  const now = Math.floor(Date.now() / 1000);
  if (
    !session ||
    session.user_id !== identity.userId ||
    session.status !== SessionStatusActive ||
    session.revoked_at ||
    session.expires_at <= now ||
    session.version !== identity.sessionVersion ||
    session.user_auth_version !== identity.userAuthVersion
  ) {
    throw ErrLoginSessionRevoked;
  }
  const user = await userModel.getUserById(env, identity.userId);
  if (
    !user ||
    user.status !== UserStatusEnabled ||
    user.auth_version !== identity.userAuthVersion
  ) {
    throw ErrLoginSessionRevoked;
  }
  return { session, user };
}

export async function refreshLoginSession(
  env: Env,
  rawRefreshToken: string,
  expectedSID: string,
  ip: string,
  userAgent: string
): Promise<{ bundle: AuthBundle & { refresh_token: string }; user: UserRow }> {
  const parts = splitRefreshToken(rawRefreshToken);
  if (!parts) throw ErrRefreshTokenInvalid;
  const { sid, secret } = parts;
  if (expectedSID && expectedSID.trim() && expectedSID.trim() !== sid) {
    throw ErrLoginSessionMismatch;
  }
  const session = await sessionModel.getSessionBySid(env, sid);
  const now = Math.floor(Date.now() / 1000);
  if (
    !session ||
    session.status !== SessionStatusActive ||
    session.revoked_at ||
    session.expires_at <= now
  ) {
    throw ErrLoginSessionRevoked;
  }
  const user = await userModel.getUserById(env, session.user_id);
  if (
    !user ||
    user.status !== UserStatusEnabled ||
    user.auth_version !== session.user_auth_version
  ) {
    await sessionModel.revokeSession(env, session.user_id, sid, 'user_security_changed');
    throw ErrLoginSessionRevoked;
  }
  const expectedHash = await hashRefreshSecret(secret);
  const { timingSafeEqualStr } = await import('../common/security');
  if (!timingSafeEqualStr(session.refresh_hash, expectedHash)) {
    throw ErrRefreshTokenInvalid;
  }
  const nextSecret = await deriveNextRefreshSecret(sid, secret);
  const nextHash = await hashRefreshSecret(nextSecret);
  const rotated = await sessionModel.rotateRefreshHash(
    env,
    session.user_id,
    sid,
    expectedHash,
    nextHash,
    now
  );
  if (!rotated) throw ErrRefreshRace;
  // update ip/ua
  await sessionModel.touchSession(env, sid, truncate(ip, 64), truncate(userAgent, 512));
  const fresh = await sessionModel.getSessionBySid(env, sid);
  if (!fresh) throw ErrLoginSessionInvalid;
  const bundle = await buildAuthBundle(env, fresh, user, `${sid}.${nextSecret}`, true);
  return { bundle, user };
}

/**
 * Validate a refresh cookie and return its session/user WITHOUT rotating the
 * secret.
 *
 * The bundled dashboard is the Go build's frontend: its axios instance only
 * sets `withCredentials: true` and never attaches an `Authorization` header, so
 * the access token handed back by /api/user/login is never replayed. Without a
 * cookie path every dashboard call answered 401, the frontend's interceptor
 * reset the auth store, and a correct login bounced straight back to the login
 * screen.
 *
 * Deliberately does not rotate: a single page paints several requests at once,
 * and rotating per request would invalidate whichever ones lost the race.
 * Rotation stays on /api/user/auth/refresh, which the client calls one at a
 * time. The cookie is HttpOnly + Secure + SameSite=Strict, so it is not
 * readable from JS and is not sent on cross-site requests.
 */
export async function validateRefreshCookie(
  env: Env,
  rawRefreshToken: string
): Promise<{ session: SessionRow; user: UserRow } | null> {
  const parts = splitRefreshToken(rawRefreshToken);
  if (!parts) return null;
  const { sid, secret } = parts;
  const session = await sessionModel.getSessionBySid(env, sid);
  const now = Math.floor(Date.now() / 1000);
  if (
    !session ||
    session.status !== SessionStatusActive ||
    session.revoked_at ||
    session.expires_at <= now
  ) {
    return null;
  }
  const expectedHash = await hashRefreshSecret(secret);
  const { timingSafeEqualStr } = await import('../common/security');
  if (!timingSafeEqualStr(session.refresh_hash, expectedHash)) return null;
  const user = await userModel.getUserById(env, session.user_id);
  if (
    !user ||
    user.status !== UserStatusEnabled ||
    user.auth_version !== session.user_auth_version
  ) {
    return null;
  }
  return { session, user };
}

export async function revokeByRefreshToken(
  env: Env,
  rawRefreshToken: string,
  expectedSID: string,
  reason: string
): Promise<void> {
  const parts = splitRefreshToken(rawRefreshToken);
  if (!parts) return;
  if (expectedSID && expectedSID.trim() && expectedSID.trim() !== parts.sid) {
    throw ErrLoginSessionMismatch;
  }
  const hash = await hashRefreshSecret(parts.secret);
  await sessionModel.revokeByRefreshHash(env, parts.sid, hash, reason);
}

export async function listLoginSessions(
  env: Env,
  userId: number,
  currentSID: string
): Promise<LoginSessionView[]> {
  const now = Math.floor(Date.now() / 1000);
  const sessions = await sessionModel.listActiveSessions(env, userId, now);
  return sessions.map((s) => sessionView(s, s.sid === currentSID));
}

/** Match Go WriteRefreshCookie: Path=/api/user/auth, HttpOnly, SameSite=Strict.
 * Also mirror to Path=/ so local wrangler / mixed asset hosts still send the
 * cookie on /api/user/auth/refresh after hard navigations. */
export function writeRefreshCookie(
  c: AppContext,
  rawToken: string,
  expiresAtUnix?: number
) {
  const maxAge = expiresAtUnix
    ? Math.max(1, expiresAtUnix - Math.floor(Date.now() / 1000))
    : LOGIN_SESSION_TTL;
  const url = new URL(c.req.url);
  // Wrangler may report https:// for local http://; never force Secure on loopback.
  const host = url.hostname;
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const secure = !isLoopback && url.protocol === 'https:';
  const common = {
    httpOnly: true as const,
    secure,
    // Go uses SameSite=Strict; Lax is more reliable on local http:// wrangler
    sameSite: (secure ? 'Strict' : 'Lax') as 'Strict' | 'Lax',
    maxAge,
  };
  setCookie(c, REFRESH_COOKIE, rawToken, { ...common, path: '/api/user/auth' });
  setCookie(c, REFRESH_COOKIE, rawToken, { ...common, path: '/' });
}

export function clearRefreshCookie(c: AppContext) {
  // Clear on both paths: the Go-compat cookie (/api/user/auth) and the
  // port-spec cookie (/).
  deleteCookie(c, REFRESH_COOKIE, { path: '/api/user/auth' });
  deleteCookie(c, REFRESH_COOKIE, { path: '/' });
}

export function readRefreshCookie(c: AppContext): string {
  return getCookie(c, REFRESH_COOKIE) || '';
}

export function userToAuthUser(user: UserRow): AuthUser {
  return userModel.toPublicUser(user);
}

// ---------------------------------------------------------------------------
// Port-spec surface
// ---------------------------------------------------------------------------

export interface AuthContext {
  ip?: string;
  userAgent?: string;
}

/**
 * Refresh an existing session from the refresh token (cookie value).
 * Validates the session is active, unexpired and matches the stored hash,
 * verifies the account is still valid, then rotates the refresh hash and mints
 * a fresh access token. The same sid is reused so revoking the session kills
 * every token derived from it.
 */
export async function refreshSession(
  env: Env,
  refreshToken: string,
  ctx: AuthContext = {}
): Promise<{ bundle: AuthBundle & { refresh_token: string }; user: UserRow }> {
  return refreshLoginSession(env, refreshToken, '', ctx.ip ?? '', ctx.userAgent ?? '');
}

/** Log out the session identified by a refresh token. */
export async function logout(env: Env, refreshToken: string, reason = 'logout'): Promise<void> {
  await revokeByRefreshToken(env, refreshToken, '', reason);
}

/**
 * Sign a fresh access token for a user/session pair and shape the login
 * response (access_token, token_type, access_expires_at, user, session).
 */
export async function issueAuthBundle(
  env: Env,
  user: UserRow,
  session: SessionRow
): Promise<AuthBundle> {
  const { token, expiresAt } = await signAccessToken(env.SESSION_SECRET, {
    sub: user.id,
    sid: session.sid,
    role: user.role,
    username: user.username,
    group: user.group || 'default',
    av: session.user_auth_version,
    sv: session.version,
  });
  return {
    access_token: token,
    token_type: 'Bearer',
    access_expires_at: expiresAt,
    user: buildSelfUserData(user) as AuthUser,
    session: sessionView(session, true),
  };
}

/**
 * Set the refresh cookie per the port spec:
 * `new_api_refresh`, HttpOnly, Path=/, SameSite=Lax, Max-Age=30d.
 */
export function setRefreshCookie(
  c: AppContext,
  value: string
): void {
  setCookie(c, REFRESH_COOKIE, value, {
    httpOnly: true,
    path: '/',
    sameSite: 'Lax',
    maxAge: LOGIN_SESSION_TTL,
  });
}
