import type { Env, SessionRow } from '../types';
import { all, count, first, run } from '../common/db';
import { SessionStatusActive, SessionStatusRevoked } from '../constant';

export async function createSession(
  env: Env,
  s: {
    sid: string;
    user_id: number;
    version: number;
    user_auth_version: number;
    refresh_hash: string;
    login_method: string;
    ip: string;
    user_agent: string;
    created_at: number;
    last_active_at: number;
    expires_at: number;
  }
): Promise<void> {
  await run(
    env,
    `INSERT INTO user_sessions (
      sid, user_id, version, user_auth_version, status, refresh_hash,
      login_method, ip, user_agent, created_at, last_active_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    s.sid,
    s.user_id,
    s.version,
    s.user_auth_version,
    SessionStatusActive,
    s.refresh_hash,
    s.login_method,
    s.ip,
    s.user_agent,
    s.created_at,
    s.last_active_at,
    s.expires_at
  );
}

export async function getSessionBySid(
  env: Env,
  sid: string
): Promise<SessionRow | null> {
  return first<SessionRow>(env, 'SELECT * FROM user_sessions WHERE sid = ?', sid);
}

/**
 * Delete a user's session rows that can no longer be used, and cap how many
 * live ones are kept (newest by last_active_at win).
 *
 * Nothing else in the codebase removes these rows: revoking only flips
 * `status`, and rows live for LOGIN_SESSION_TTL (30 days). Left alone they
 * accumulate until `createLoginSession`'s own guards refuse the next login —
 * `countSessionsCreatedSince` filters on created_at only, regardless of status,
 * so the account gets locked out for up to 24h. Capping here means the guards
 * can still reject a genuine flood but can never lock the owner out: the
 * oldest session is evicted to make room instead.
 *
 * Runs on the login path, so it must never break a login: errors are
 * swallowed. One statement to keep the CPU cost of an extra D1 round-trip down.
 * Returns the number of rows removed.
 */
export async function pruneSessions(
  env: Env,
  userId: number,
  now: number,
  keepLive: number
): Promise<number> {
  try {
    const r = await run(
      env,
      `DELETE FROM user_sessions
       WHERE user_id = ?
         AND (
           expires_at <= ? OR revoked_at IS NOT NULL OR status != ?
           OR sid NOT IN (
             SELECT sid FROM user_sessions
             WHERE user_id = ? AND expires_at > ? AND revoked_at IS NULL AND status = ?
             ORDER BY last_active_at DESC
             LIMIT ?
           )
         )`,
      userId,
      now,
      SessionStatusActive,
      userId,
      now,
      SessionStatusActive,
      Math.max(1, keepLive)
    );
    return r.meta.changes || 0;
  } catch {
    return 0;
  }
}

export async function countActiveSessions(
  env: Env,
  userId: number,
  now: number
): Promise<number> {
  return count(
    env,
    `SELECT COUNT(*) as c FROM user_sessions
     WHERE user_id = ? AND status = ? AND revoked_at IS NULL AND expires_at > ?`,
    userId,
    SessionStatusActive,
    now
  );
}

export async function countSessionsCreatedSince(
  env: Env,
  userId: number,
  since: number
): Promise<number> {
  return count(
    env,
    'SELECT COUNT(*) as c FROM user_sessions WHERE user_id = ? AND created_at >= ?',
    userId,
    since
  );
}

export async function listActiveSessions(
  env: Env,
  userId: number,
  now: number
): Promise<SessionRow[]> {
  return all<SessionRow>(
    env,
    `SELECT * FROM user_sessions
     WHERE user_id = ? AND status = ? AND revoked_at IS NULL AND expires_at > ?
     ORDER BY last_active_at DESC`,
    userId,
    SessionStatusActive,
    now
  );
}

export async function revokeSession(
  env: Env,
  userId: number,
  sid: string,
  reason: string
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const r = await run(
    env,
    `UPDATE user_sessions SET status = ?, revoked_at = ?, revoke_reason = ?
     WHERE user_id = ? AND sid = ? AND status = ?`,
    SessionStatusRevoked,
    now,
    reason,
    userId,
    sid,
    SessionStatusActive
  );
  return (r.meta.changes || 0) > 0;
}

export async function revokeOtherSessions(
  env: Env,
  userId: number,
  keepSid: string,
  reason: string
): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const r = await run(
    env,
    `UPDATE user_sessions SET status = ?, revoked_at = ?, revoke_reason = ?
     WHERE user_id = ? AND sid != ? AND status = ?`,
    SessionStatusRevoked,
    now,
    reason,
    userId,
    keepSid,
    SessionStatusActive
  );
  return r.meta.changes || 0;
}

export async function revokeByRefreshHash(
  env: Env,
  sid: string,
  refreshHash: string,
  reason: string
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const r = await run(
    env,
    `UPDATE user_sessions SET status = ?, revoked_at = ?, revoke_reason = ?
     WHERE sid = ? AND refresh_hash = ? AND status = ?`,
    SessionStatusRevoked,
    now,
    reason,
    sid,
    refreshHash,
    SessionStatusActive
  );
  return (r.meta.changes || 0) > 0;
}

/** Alias used by the auth_session controller (Go naming). */
export async function revokeUserSession(
  env: Env,
  userId: number,
  sid: string,
  reason: string
): Promise<boolean> {
  return revokeSession(env, userId, sid, reason);
}

/** Alias used by the auth_session controller (Go naming). */
export async function revokeOtherUserSessions(
  env: Env,
  userId: number,
  keepSid: string,
  reason: string
): Promise<number> {
  return revokeOtherSessions(env, userId, keepSid, reason);
}

/**
 * Rotate refresh hash. Matches Go RotateUserSessionRefresh semantics (simplified):
 * only succeeds if current hash matches expected.
 */
export async function rotateRefreshHash(
  env: Env,
  userId: number,
  sid: string,
  expectedHash: string,
  nextHash: string,
  now: number
): Promise<SessionRow | null> {
  const r = await run(
    env,
    `UPDATE user_sessions
     SET refresh_hash = ?, version = version + 1, last_active_at = ?
     WHERE user_id = ? AND sid = ? AND refresh_hash = ? AND status = ? AND expires_at > ?`,
    nextHash,
    now,
    userId,
    sid,
    expectedHash,
    SessionStatusActive,
    now
  );
  if ((r.meta.changes || 0) === 0) return null;
  return getSessionBySid(env, sid);
}

export async function touchSession(
  env: Env,
  sid: string,
  ip: string,
  ua: string
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await run(
    env,
    'UPDATE user_sessions SET last_active_at = ?, ip = ?, user_agent = ? WHERE sid = ?',
    now,
    ip,
    ua,
    sid
  );
}

export async function advanceSessionAuthVersion(
  env: Env,
  userId: number,
  sid: string,
  expectedSessionVersion: number,
  expectedUserAuthVersion: number,
  nextUserAuthVersion: number
): Promise<SessionRow | null> {
  const r = await run(
    env,
    `UPDATE user_sessions
     SET user_auth_version = ?, version = version + 1
     WHERE user_id = ? AND sid = ? AND version = ? AND user_auth_version = ? AND status = ?`,
    nextUserAuthVersion,
    userId,
    sid,
    expectedSessionVersion,
    expectedUserAuthVersion,
    SessionStatusActive
  );
  if ((r.meta.changes || 0) === 0) return null;
  return getSessionBySid(env, sid);
}

// ---------------------------------------------------------------------------
// Port-spec surface
// ---------------------------------------------------------------------------

/** All sessions of a user (any status), newest activity first. */
export async function listSessions(env: Env, userId: number): Promise<SessionRow[]> {
  return all<SessionRow>(
    env,
    'SELECT * FROM user_sessions WHERE user_id = ? ORDER BY last_active_at DESC',
    userId
  );
}

/** Revoke every active session of a user (logout everywhere); returns count revoked. */
export async function revokeAllUserSessions(
  env: Env,
  userId: number,
  reason = 'revoked'
): Promise<number> {
  const t = Math.floor(Date.now() / 1000);
  const r = await run(
    env,
    `UPDATE user_sessions SET status = ?, revoked_at = ?, revoke_reason = ?
     WHERE user_id = ? AND status = ?`,
    SessionStatusRevoked,
    t,
    reason,
    userId,
    SessionStatusActive
  );
  return r.meta.changes || 0;
}
