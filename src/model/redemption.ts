import type { Env } from '../types';
import { all, count, first, run } from '../common/db';
import { randomString } from '../common/crypto';
import { RedemptionStatusEnabled, RedemptionStatusUsed } from '../constant';
import * as userModel from './user';

export interface RedemptionRow {
  id: number;
  user_id: number;
  key: string;
  status: number;
  name: string;
  quota: number;
  created_time: number;
  redeemed_time: number;
  used_user_id: number;
  expired_time: number;
  deleted_at: number | null;
}

export async function listRedemptions(
  env: Env,
  start: number,
  limit: number
): Promise<{ rows: RedemptionRow[]; total: number }> {
  const total = await count(
    env,
    'SELECT COUNT(*) as c FROM redemptions WHERE deleted_at IS NULL'
  );
  const rows = await all<RedemptionRow>(
    env,
    'SELECT * FROM redemptions WHERE deleted_at IS NULL ORDER BY id DESC LIMIT ? OFFSET ?',
    limit,
    start
  );
  return { rows, total };
}

export async function getRedemption(env: Env, id: number): Promise<RedemptionRow | null> {
  return first<RedemptionRow>(
    env,
    'SELECT * FROM redemptions WHERE id = ? AND deleted_at IS NULL',
    id
  );
}

export async function createRedemptions(
  env: Env,
  input: { name: string; quota: number; count: number; expired_time?: number }
): Promise<string[]> {
  const now = Math.floor(Date.now() / 1000);
  const keys: string[] = [];
  const n = Math.min(Math.max(input.count || 1, 1), 100);
  for (let i = 0; i < n; i++) {
    const key = randomString(32);
    keys.push(key);
    await run(
      env,
      `INSERT INTO redemptions (user_id, "key", status, name, quota, created_time, redeemed_time, used_user_id, expired_time)
       VALUES (0, ?, ?, ?, ?, ?, 0, 0, ?)`,
      key,
      RedemptionStatusEnabled,
      input.name,
      input.quota,
      now,
      input.expired_time ?? 0
    );
  }
  return keys;
}

export async function updateRedemption(
  env: Env,
  id: number,
  fields: { name?: string; status?: number; quota?: number; expired_time?: number }
): Promise<void> {
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    sets.push(`${k} = ?`);
    binds.push(v);
  }
  if (!sets.length) return;
  binds.push(id);
  await run(
    env,
    `UPDATE redemptions SET ${sets.join(', ')} WHERE id = ? AND deleted_at IS NULL`,
    ...binds
  );
}

export async function deleteRedemption(env: Env, id: number): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const r = await run(
    env,
    'UPDATE redemptions SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL',
    now,
    id
  );
  return (r.meta.changes || 0) > 0;
}

export async function redeem(
  env: Env,
  key: string,
  userId: number
): Promise<{ quota: number } | { error: string }> {
  const row = await first<RedemptionRow>(
    env,
    'SELECT * FROM redemptions WHERE "key" = ? AND deleted_at IS NULL',
    key
  );
  if (!row) return { error: '无效的兑换码' };
  if (row.status !== RedemptionStatusEnabled) return { error: '兑换码不可用' };
  const now = Math.floor(Date.now() / 1000);
  if (row.expired_time > 0 && row.expired_time < now) return { error: '兑换码已过期' };
  const r = await run(
    env,
    `UPDATE redemptions SET status = ?, redeemed_time = ?, used_user_id = ?
     WHERE id = ? AND status = ?`,
    RedemptionStatusUsed,
    now,
    userId,
    row.id,
    RedemptionStatusEnabled
  );
  if ((r.meta.changes || 0) === 0) return { error: '兑换码已被使用' };
  await userModel.increaseUserQuota(env, userId, row.quota);
  return { quota: row.quota };
}

// ---------------------------------------------------------------------------
// Controller-facing surface (Go-style names, env-first) used by
// controller/redemption.ts and controller/stubs.ts.
// ---------------------------------------------------------------------------

export async function getAllRedemptions(
  env: Env,
  startIdx: number,
  pageSize: number
): Promise<{ rows: RedemptionRow[]; total: number }> {
  return listRedemptions(env, startIdx, pageSize);
}

export async function searchRedemptions(
  env: Env,
  keyword: string,
  status: string,
  startIdx: number,
  pageSize: number
): Promise<{ rows: RedemptionRow[]; total: number }> {
  const conds: string[] = ['deleted_at IS NULL'];
  const binds: unknown[] = [];
  if (keyword) {
    conds.push('(name LIKE ? OR "key" LIKE ?)');
    binds.push(`%${keyword}%`, `%${keyword}%`);
  }
  if (status !== '' && status != null) {
    const st = Number(status);
    if (Number.isInteger(st)) {
      conds.push('status = ?');
      binds.push(st);
    }
  }
  const where = conds.join(' AND ');
  const total = await count(env, `SELECT COUNT(*) as c FROM redemptions WHERE ${where}`, ...binds);
  const rows = await all<RedemptionRow>(
    env,
    `SELECT * FROM redemptions WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    ...binds,
    pageSize,
    startIdx
  );
  return { rows, total };
}

export async function getRedemptionById(env: Env, id: number): Promise<RedemptionRow | null> {
  return getRedemption(env, id);
}

/** Insert a single redemption row. */
export async function createRedemption(
  env: Env,
  input: {
    user_id: number;
    name: string;
    key: string;
    status: number;
    quota: number;
    created_time: number;
    redeemed_time: number;
    used_user_id: number;
    expired_time: number;
    deleted_at: number | null;
  }
): Promise<void> {
  await run(
    env,
    `INSERT INTO redemptions (user_id, "key", status, name, quota, created_time, redeemed_time, used_user_id, expired_time)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.user_id,
    input.key,
    input.status,
    input.name,
    input.quota,
    input.created_time,
    input.redeemed_time,
    input.used_user_id,
    input.expired_time
  );
}

export async function deleteRedemptionById(env: Env, id: number): Promise<boolean> {
  return deleteRedemption(env, id);
}

export async function deleteInvalidRedemptions(env: Env): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const r = await run(
    env,
    'UPDATE redemptions SET deleted_at = ? WHERE status != 1 OR (expired_time > 0 AND expired_time < ?)',
    now,
    now
  );
  return r.meta.changes || 0;
}
