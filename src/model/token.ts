import type { Env, TokenRow } from '../types';
import { all, count, first, run } from '../common/db';
import { generateTokenKey } from '../common/crypto';
import { ipMatches } from '../common/ip';
import { TokenStatusEnabled } from '../constant';

export function maskTokenKey(key: string): string {
  if (!key) return '';
  if (key.length <= 4) return '*'.repeat(key.length);
  if (key.length <= 8) return key.slice(0, 2) + '****' + key.slice(-2);
  return key.slice(0, 4) + '**********' + key.slice(-4);
}

export function parseAutoGroups(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

export function toTokenResponse(t: TokenRow, revealKey = false) {
  return {
    id: t.id,
    user_id: t.user_id,
    key: revealKey ? t.key : maskTokenKey(t.key),
    status: t.status,
    name: t.name || '',
    created_time: t.created_time,
    accessed_time: t.accessed_time,
    expired_time: t.expired_time,
    remain_quota: t.remain_quota,
    unlimited_quota: !!t.unlimited_quota,
    model_limits_enabled: !!t.model_limits_enabled,
    model_limits: t.model_limits || '',
    allow_ips: t.allow_ips || '',
    used_quota: t.used_quota,
    group: t.group || '',
    cross_group_retry: !!t.cross_group_retry,
    auto_groups: parseAutoGroups(t.auto_groups),
  };
}

export async function getTokenById(env: Env, id: number): Promise<TokenRow | null> {
  return first<TokenRow>(env, 'SELECT * FROM tokens WHERE id = ? AND deleted_at IS NULL', id);
}

/**
 * Look up a token by the key a client presented.
 *
 * Accepts the key with or without the `sk-` prefix. Keys are stored bare (see
 * generateTokenKey), which is what the dashboard expects, but clients always
 * send the prefixed form and keys issued before that change are stored WITH the
 * prefix. Trying both means every one of those forms authenticates:
 *   - `sk-<secret>` against a bare stored key  → second lookup hits
 *   - `sk-<secret>` against a legacy stored key → first lookup hits
 *   - bare `<secret>`                          → first lookup hits
 *
 * The extra lookup only runs when the first misses, and `key` is UNIQUE so a
 * miss scans zero rows.
 */
export async function getTokenByKey(env: Env, key: string): Promise<TokenRow | null> {
  const raw = key.replace(/^bearer\s+/i, '').trim();
  if (!raw) return null;
  const byRaw = await first<TokenRow>(
    env,
    'SELECT * FROM tokens WHERE "key" = ? AND deleted_at IS NULL',
    raw
  );
  if (byRaw) return byRaw;
  if (!/^sk-/i.test(raw)) return null;
  return first<TokenRow>(
    env,
    'SELECT * FROM tokens WHERE "key" = ? AND deleted_at IS NULL',
    raw.slice(3)
  );
}

export async function countUserTokens(env: Env, userId: number): Promise<number> {
  return count(env, 'SELECT COUNT(*) as c FROM tokens WHERE user_id = ? AND deleted_at IS NULL', userId);
}

export async function listUserTokens(
  env: Env,
  userId: number,
  start: number,
  limit: number
): Promise<TokenRow[]> {
  return all<TokenRow>(
    env,
    `SELECT * FROM tokens WHERE user_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT ? OFFSET ?`,
    userId, limit, start
  );
}

export async function searchUserTokens(
  env: Env,
  userId: number,
  keyword: string,
  tokenKey: string,
  start: number,
  limit: number
): Promise<{ rows: TokenRow[]; total: number }> {
  const conds = ['user_id = ?', 'deleted_at IS NULL'];
  const binds: unknown[] = [userId];
  if (keyword) { conds.push('name LIKE ?'); binds.push(`%${keyword}%`); }
  if (tokenKey) { conds.push('"key" LIKE ?'); binds.push(`%${tokenKey}%`); }
  const where = conds.join(' AND ');
  const total = await count(env, `SELECT COUNT(*) as c FROM tokens WHERE ${where}`, ...binds);
  const rows = await all<TokenRow>(
    env,
    `SELECT * FROM tokens WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    ...binds, limit, start
  );
  return { rows, total };
}

export async function createToken(
  env: Env,
  input: {
    user_id: number;
    name?: string;
    remain_quota?: number;
    unlimited_quota?: boolean;
    expired_time?: number;
    model_limits_enabled?: boolean;
    model_limits?: string;
    allow_ips?: string;
    group?: string;
    cross_group_retry?: boolean;
    auto_groups?: string[];
  }
): Promise<TokenRow> {
  const now = Math.floor(Date.now() / 1000);
  const key = generateTokenKey();
  const autoGroups = input.auto_groups?.length ? JSON.stringify(input.auto_groups) : '';
  const r = await run(
    env,
    `INSERT INTO tokens (
      user_id, "key", status, name, created_time, accessed_time, expired_time,
      remain_quota, unlimited_quota, model_limits_enabled, model_limits, allow_ips,
      used_quota, "group", cross_group_retry, auto_groups
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    input.user_id, key, TokenStatusEnabled, input.name || '', now, now,
    input.expired_time ?? -1, input.remain_quota ?? 0, input.unlimited_quota ? 1 : 0,
    input.model_limits_enabled ? 1 : 0, input.model_limits || '', input.allow_ips || '',
    input.group || '', input.cross_group_retry ? 1 : 0, autoGroups
  );
  const row = await getTokenById(env, Number(r.meta.last_row_id));
  if (!row) throw new Error('failed to create token');
  return row;
}

export async function updateToken(
  env: Env,
  id: number,
  userId: number,
  fields: Record<string, unknown>
): Promise<void> {
  const map: Record<string, string> = {
    name: 'name', status: 'status', expired_time: 'expired_time', remain_quota: 'remain_quota',
    unlimited_quota: 'unlimited_quota', model_limits_enabled: 'model_limits_enabled',
    model_limits: 'model_limits', allow_ips: 'allow_ips', group: '"group"',
    cross_group_retry: 'cross_group_retry', auto_groups: 'auto_groups',
  };
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (!(k in map) || v === undefined) continue;
    let val: unknown = v;
    if (k === 'unlimited_quota' || k === 'model_limits_enabled' || k === 'cross_group_retry') {
      val = v ? 1 : 0;
    }
    if (k === 'auto_groups') val = Array.isArray(v) ? JSON.stringify(v) : String(v || '');
    sets.push(`${map[k]} = ?`);
    binds.push(val);
  }
  if (!sets.length) return;
  binds.push(id, userId);
  await run(
    env,
    `UPDATE tokens SET ${sets.join(', ')} WHERE id = ? AND user_id = ? AND deleted_at IS NULL`,
    ...binds
  );
}

export async function softDeleteToken(env: Env, id: number, userId: number): Promise<boolean> {
  const r = await run(
    env,
    'UPDATE tokens SET deleted_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
    Math.floor(Date.now() / 1000), id, userId
  );
  return (r.meta.changes || 0) > 0;
}

/**
 * Soft-delete several of a user's tokens in one statement.
 *
 * `ids` is capped: D1 rejects a statement with more than 100 bound parameters,
 * so an oversized list came back as a bare 500 "Internal Server Error" instead
 * of deleting anything. Also de-duplicated and coerced to integers so a repeated
 * or non-numeric id cannot inflate the bind count.
 */
export async function softDeleteTokenBatch(env: Env, userId: number, ids: number[]): Promise<number> {
  const clean = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(
    0,
    90
  );
  if (!clean.length) return 0;
  const now = Math.floor(Date.now() / 1000);
  const ph = clean.map(() => '?').join(',');
  const r = await run(
    env,
    `UPDATE tokens SET deleted_at = ? WHERE user_id = ? AND id IN (${ph}) AND deleted_at IS NULL`,
    now, userId, ...clean
  );
  return r.meta.changes || 0;
}

/**
 * How stale `accessed_time` is allowed to get, in seconds.
 *
 * It used to be written on EVERY authenticated request, which on the Cloudflare
 * free plan is not free: D1 allows 100k rows written per day and the whole
 * gateway only gets ~7700 relay calls out of that budget, so a column nothing
 * bills on was spending a tenth of it. The dashboard shows this as "last used",
 * where a minute of drift is invisible.
 */
const ACCESSED_TIME_STALE_SECONDS = 60;

/**
 * Bump `accessed_time`, but only when the stored value is actually stale.
 *
 * The caller has already loaded the row (token auth just authenticated with
 * it), so the freshness check costs nothing — no extra read, and usually no
 * write either.
 */
export async function touchTokenIfStale(env: Env, token: TokenRow): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  if (now - (token.accessed_time || 0) < ACCESSED_TIME_STALE_SECONDS) return;
  await run(env, 'UPDATE tokens SET accessed_time = ? WHERE id = ?', now, token.id);
}

export async function touchToken(env: Env, id: number): Promise<void> {
  await run(env, 'UPDATE tokens SET accessed_time = ? WHERE id = ?', Math.floor(Date.now() / 1000), id);
}

/**
 * Statement that settles a token's share of a request.
 *
 * Returned rather than executed so the caller can put it in one D1 batch with
 * the user/channel/log writes. `accessed_time` rides along here because this
 * row is being rewritten anyway — which is what lets the per-request
 * touchToken go away (see touchTokenIfStale).
 *
 * Only the id and the unlimited flag are needed, both of which token auth
 * already has in context, so settling costs no read.
 */
export function consumeTokenQuotaStmt(
  env: Env,
  tokenId: number,
  unlimited: boolean,
  quota: number
): D1PreparedStatement {
  const now = Math.floor(Date.now() / 1000);
  if (unlimited) {
    return env.DB.prepare(
      'UPDATE tokens SET used_quota = used_quota + ?, accessed_time = ? WHERE id = ?'
    ).bind(quota, now, tokenId);
  }
  return env.DB.prepare(
    'UPDATE tokens SET used_quota = used_quota + ?, remain_quota = remain_quota - ?, accessed_time = ? WHERE id = ?'
  ).bind(quota, quota, now, tokenId);
}

export async function consumeTokenQuota(env: Env, token: TokenRow, quota: number): Promise<void> {
  if (quota <= 0) return;
  await consumeTokenQuotaStmt(env, token.id, !!token.unlimited_quota, quota).run();
}

export function tokenIsValid(token: TokenRow, now = Math.floor(Date.now() / 1000)): string | null {
  if (token.status !== TokenStatusEnabled) return 'token is disabled';
  if (token.expired_time > 0 && token.expired_time < now) return 'token expired';
  if (!token.unlimited_quota && token.remain_quota <= 0) return 'token quota exhausted';
  return null;
}

/**
 * Is this client IP allowed by the token's whitelist?
 *
 * The list is newline-separated, and each entry may be a plain address or a
 * CIDR block — the dashboard's own label for the field is "IP Whitelist
 * (supports CIDR)". Matching used to be exact string equality, so an operator
 * who followed that label and entered `10.0.0.0/8` got a token that rejected
 * every address in the range: the restriction did not loosen, it silently
 * bricked the token, and the 403 blamed the client's IP rather than the format.
 *
 * Spaces are stripped and commas dropped inside a line, matching the Go
 * GetIpLimits, so a list pasted with either separator behaves the same there
 * and here. An empty list means no restriction.
 */
export function tokenAllowsIp(token: TokenRow, ip: string): boolean {
  const raw = (token.allow_ips || '').replace(/ /g, '').trim();
  if (!raw) return true;
  const list = raw
    .split('\n')
    .map((s) => s.replace(/,/g, '').trim())
    .filter(Boolean);
  if (!list.length) return true;
  return list.some((entry) => ipMatches(ip, entry));
}

export function tokenAllowsModel(token: TokenRow, model: string): boolean {
  if (!token.model_limits_enabled) return true;
  const limits = (token.model_limits || '').split(',').map((s) => s.trim()).filter(Boolean);
  return !limits.length || limits.includes(model);
}

/**
 * The token's model allow-list as a lookup map.
 *
 * Put in the request context by token auth so the relay can enforce the limit
 * without re-reading the token row. An empty map means no restriction, matching
 * tokenAllowsModel: an enabled limit that lists nothing has always allowed
 * everything, and changing that here would lock out existing tokens.
 */
export function tokenModelLimitMap(token: TokenRow): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!token.model_limits_enabled) return out;
  for (const m of (token.model_limits || '').split(',')) {
    const name = m.trim();
    if (name) out[name] = true;
  }
  return out;
}
