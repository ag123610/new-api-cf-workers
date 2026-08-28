import type { Env, UserRow, AuthUser } from '../types';
import { all, count, first, run } from '../common/db';
import { password2Hash, validatePasswordAndHash, needsRehash, randomString } from '../common/crypto';
import { RoleCommonUser, RoleRootUser, UserStatusEnabled } from '../constant';

export function toPublicUser(u: UserRow): AuthUser {
  return {
    id: u.id,
    username: u.username,
    display_name: u.display_name || '',
    email: u.email || '',
    role: u.role,
    status: u.status,
    group: u.group || 'default',
    quota: u.quota,
    used_quota: u.used_quota,
    request_count: u.request_count,
    aff_code: u.aff_code || '',
    aff_count: u.aff_count,
    aff_quota: u.aff_quota,
    aff_history_quota: u.aff_history,
    inviter_id: u.inviter_id,
    setting: u.setting || '',
    github_id: u.github_id || '',
    discord_id: u.discord_id || '',
    oidc_id: u.oidc_id || '',
    wechat_id: u.wechat_id || '',
    telegram_id: u.telegram_id || '',
    linux_do_id: u.linux_do_id || '',
    phone_bound: !!(u.phone && u.phone.length >= 11),
    phone_masked:
      u.phone && u.phone.length >= 7
        ? `${u.phone.slice(0, 3)}****${u.phone.slice(-4)}`
        : '',
  };
}

export function toAdminUser(u: UserRow) {
  return {
    ...toPublicUser(u),
    remark: u.remark || '',
    created_at: u.created_at,
    last_login_at: u.last_login_at,
    stripe_customer: u.stripe_customer || '',
  };
}

export async function getUserById(env: Env, id: number): Promise<UserRow | null> {
  return first<UserRow>(env, 'SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', id);
}

export async function getUserByUsername(env: Env, username: string): Promise<UserRow | null> {
  return first<UserRow>(env, 'SELECT * FROM users WHERE username = ? AND deleted_at IS NULL', username);
}

export async function getUserByAccessToken(env: Env, token: string): Promise<UserRow | null> {
  return first<UserRow>(env, 'SELECT * FROM users WHERE access_token = ? AND deleted_at IS NULL', token);
}

export async function getUserByEmail(env: Env, email: string): Promise<UserRow | null> {
  return first<UserRow>(env, 'SELECT * FROM users WHERE email = ? AND deleted_at IS NULL', email);
}

export async function rootUserExists(env: Env): Promise<boolean> {
  const row = await first<{ id: number }>(
    env,
    'SELECT id FROM users WHERE role = ? AND deleted_at IS NULL LIMIT 1',
    RoleRootUser
  );
  return !!row;
}

export async function validateAndFill(
  env: Env,
  username: string,
  password: string
): Promise<UserRow | null> {
  const user = await getUserByUsername(env, username);
  if (!user || !user.password) return null;
  if (user.status !== UserStatusEnabled) return null;
  const ok = await validatePasswordAndHash(password, user.password);
  if (!ok) return null;
  // Upgrade hashes written by older builds (100k iterations = 44ms CPU, over the
  // Free plan's 10ms budget) to the current cost. One extra write per user, once.
  if (needsRehash(user.password, env.PBKDF2_ITERATIONS)) {
    try {
      const upgraded = await password2Hash(password, env.PBKDF2_ITERATIONS);
      await run(env, 'UPDATE users SET password = ? WHERE id = ?', upgraded, user.id);
      user.password = upgraded;
    } catch {
      /* login already succeeded — never fail it over a rehash */
    }
  }
  return user;
}

export async function createUser(
  env: Env,
  input: {
    username: string;
    password: string;
    display_name?: string;
    role?: number;
    status?: number;
    quota?: number;
    group?: string;
    email?: string;
    inviter_id?: number;
  }
): Promise<UserRow> {
  const hashed = await password2Hash(input.password, env.PBKDF2_ITERATIONS);
  const now = Math.floor(Date.now() / 1000);
  const aff = randomString(8);
  const result = await run(
    env,
    `INSERT INTO users (
      username, password, display_name, role, status, email,
      quota, used_quota, request_count, "group", aff_code, aff_count, aff_quota, aff_history,
      inviter_id, setting, created_at, last_login_at, auth_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0, 0, 0, ?, '', ?, 0, 1)`,
    input.username,
    hashed,
    input.display_name || input.username,
    input.role ?? RoleCommonUser,
    input.status ?? UserStatusEnabled,
    input.email || '',
    input.quota ?? 0,
    input.group || 'default',
    aff,
    input.inviter_id ?? 0,
    now
  );
  const user = await getUserById(env, Number(result.meta.last_row_id));
  if (!user) throw new Error('failed to create user');
  return user;
}

export async function updateLastLogin(env: Env, id: number): Promise<void> {
  await run(env, 'UPDATE users SET last_login_at = ? WHERE id = ?', Math.floor(Date.now() / 1000), id);
}

export async function bumpAuthVersion(env: Env, id: number): Promise<number> {
  await run(env, 'UPDATE users SET auth_version = auth_version + 1 WHERE id = ?', id);
  const u = await getUserById(env, id);
  return u?.auth_version ?? 0;
}

export async function setAccessToken(env: Env, id: number, token: string): Promise<void> {
  await run(env, 'UPDATE users SET access_token = ? WHERE id = ?', token, id);
}

export async function updateUserFields(
  env: Env,
  id: number,
  fields: Record<string, unknown>
): Promise<void> {
  const allowed = new Set([
    'username', 'password', 'display_name', 'role', 'status', 'email', 'quota',
    'used_quota', 'request_count', 'group', 'setting', 'remark', 'stripe_customer',
    'github_id', 'discord_id', 'oidc_id', 'wechat_id', 'telegram_id', 'linux_do_id',
    'aff_quota', 'aff_count', 'aff_history', 'inviter_id', 'phone',
  ]);
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (!allowed.has(k) || v === undefined) continue;
    sets.push(k === 'group' ? '"group" = ?' : `${k} = ?`);
    binds.push(v);
  }
  if (!sets.length) return;
  binds.push(id);
  await run(env, `UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...binds);
}

export async function softDeleteUser(env: Env, id: number): Promise<void> {
  await run(env, 'UPDATE users SET deleted_at = ?, status = 2 WHERE id = ?', Math.floor(Date.now() / 1000), id);
}

export async function listUsers(
  env: Env,
  start: number,
  limit: number,
  sortBy = 'id',
  sortOrder = 'desc'
): Promise<{ rows: UserRow[]; total: number }> {
  const cols: Record<string, string> = {
    id: 'id', username: 'username', quota: 'quota', group: '"group"',
    created_at: 'created_at', last_login_at: 'last_login_at',
  };
  const col = cols[sortBy] || 'id';
  const order = sortOrder === 'asc' ? 'ASC' : 'DESC';
  const total = await count(env, 'SELECT COUNT(*) as c FROM users WHERE deleted_at IS NULL');
  const rows = await all<UserRow>(
    env,
    `SELECT * FROM users WHERE deleted_at IS NULL ORDER BY ${col} ${order}, id DESC LIMIT ? OFFSET ?`,
    limit,
    start
  );
  return { rows, total };
}

export async function searchUsers(
  env: Env,
  keyword: string,
  start: number,
  limit: number
): Promise<{ rows: UserRow[]; total: number }> {
  const like = `%${keyword}%`;
  const total = await count(
    env,
    `SELECT COUNT(*) as c FROM users WHERE deleted_at IS NULL AND (
      username LIKE ? OR display_name LIKE ? OR email LIKE ? OR CAST(id AS TEXT) = ?)`,
    like, like, like, keyword
  );
  const rows = await all<UserRow>(
    env,
    `SELECT * FROM users WHERE deleted_at IS NULL AND (
      username LIKE ? OR display_name LIKE ? OR email LIKE ? OR CAST(id AS TEXT) = ?
    ) ORDER BY id DESC LIMIT ? OFFSET ?`,
    like, like, like, keyword, limit, start
  );
  return { rows, total };
}

export async function preConsumeUserQuota(env: Env, userId: number, quota: number): Promise<boolean> {
  if (quota <= 0) return true;
  const r = await run(
    env,
    'UPDATE users SET quota = quota - ? WHERE id = ? AND quota >= ? AND deleted_at IS NULL',
    quota, userId, quota
  );
  return (r.meta.changes || 0) > 0;
}

/**
 * Statement that settles a user's share of a request.
 *
 * Returned rather than executed so the caller can batch it with the token /
 * channel / log writes — one D1 round trip instead of four (see settleQuota).
 */
export function postConsumeUserQuotaStmt(
  env: Env,
  userId: number,
  preConsumed: number,
  actual: number
): D1PreparedStatement {
  const delta = actual - preConsumed;
  return env.DB.prepare(
    'UPDATE users SET quota = quota - ?, used_quota = used_quota + ?, request_count = request_count + 1 WHERE id = ?'
  ).bind(delta, actual, userId);
}

export async function postConsumeUserQuota(
  env: Env,
  userId: number,
  preConsumed: number,
  actual: number
): Promise<void> {
  await postConsumeUserQuotaStmt(env, userId, preConsumed, actual).run();
}

export async function refundUserQuota(env: Env, userId: number, quota: number): Promise<void> {
  if (quota <= 0) return;
  await run(env, 'UPDATE users SET quota = quota + ? WHERE id = ?', quota, userId);
}

export async function increaseUserQuota(env: Env, userId: number, quota: number): Promise<void> {
  await run(env, 'UPDATE users SET quota = quota + ? WHERE id = ?', quota, userId);
}
