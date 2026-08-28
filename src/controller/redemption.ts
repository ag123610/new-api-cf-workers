import type { AppContext } from '../common/response';
import { fail, ok } from '../common/response';
import { all, count, run } from '../common/db';
import {
  RedemptionStatusDisabled,
  RedemptionStatusEnabled,
  RedemptionStatusUsed,
} from '../constant';
import * as redemptionModel from '../model/redemption';
import { getPageQuery, okPage, safeNumber } from './helpers';
import type { RedemptionRow } from '../model/redemption';

/**
 * Redemption code endpoints. Mirrors controller/redemption.go.
 */

function isValidExpiredTime(expiredTime: number): boolean {
  const now = Math.floor(Date.now() / 1000);
  return expiredTime === 0 || expiredTime >= now;
}

export async function getAllRedemptions(c: AppContext) {
  const { page, pageSize, startIdx } = getPageQuery(c);
  const { rows, total } = await redemptionModel.listRedemptions(c.env, startIdx, pageSize);
  return okPage(c, rows, total, page, pageSize);
}

export async function searchRedemptions(c: AppContext) {
  const keyword = c.req.query('keyword') ?? '';
  const statusStr = c.req.query('status') ?? '';
  const { page, pageSize, startIdx } = getPageQuery(c);

  const conds: string[] = ['deleted_at IS NULL'];
  const binds: unknown[] = [];
  if (keyword) {
    conds.push('(name LIKE ? OR "key" LIKE ? OR CAST(id AS TEXT) = ?)');
    const like = `%${keyword}%`;
    binds.push(like, like, keyword);
  }
  if (statusStr) {
    conds.push('status = ?');
    binds.push(Number(statusStr));
  }
  const where = conds.join(' AND ');
  const total = await count(
    c.env,
    `SELECT COUNT(*) as c FROM redemptions WHERE ${where}`,
    ...binds
  );
  const rows = await all<RedemptionRow>(
    c.env,
    `SELECT * FROM redemptions WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    ...binds,
    pageSize,
    startIdx
  );
  return okPage(c, rows, total, page, pageSize);
}

export async function getRedemption(c: AppContext) {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) {
    return fail(c, '参数错误');
  }
  const redemption = await redemptionModel.getRedemption(c.env, id);
  if (!redemption) {
    return fail(c, '兑换码不存在');
  }
  return ok(c, redemption);
}

export async function addRedemption(c: AppContext) {
  let body: Record<string, any>;
  try {
    body = await c.req.json<Record<string, any>>();
  } catch {
    return fail(c, '请求参数有误');
  }
  const name = String(body.name ?? '');
  const nameLen = [...name].length;
  if (nameLen === 0 || nameLen > 20) {
    return fail(c, '兑换码名称长度必须在 1-20 个字符之间');
  }
  const count = Number(body.count);
  if (!Number.isInteger(count) || count <= 0) {
    return fail(c, '兑换码数量必须大于 0');
  }
  if (count > 100) {
    return fail(c, '兑换码数量不能超过 100');
  }
  const expiredTime = safeNumber(body.expired_time, 0);
  if (!isValidExpiredTime(expiredTime)) {
    return fail(c, '过期时间必须晚于当前时间');
  }

  const quota = safeNumber(body.quota, 0);
  const keys = await redemptionModel.createRedemptions(c.env, {
    name,
    quota,
    count,
    expired_time: expiredTime || undefined,
  });
  return ok(c, keys);
}

export async function updateRedemption(c: AppContext) {
  const statusOnly = c.req.query('status_only') ?? '';
  let body: Record<string, any>;
  try {
    body = await c.req.json<Record<string, any>>();
  } catch {
    return fail(c, '请求参数有误');
  }
  const id = Number(body.id);
  if (!Number.isInteger(id)) {
    return fail(c, '请求参数有误');
  }
  const cleanRedemption = await redemptionModel.getRedemption(c.env, id);
  if (!cleanRedemption) {
    return fail(c, '兑换码不存在');
  }

  const fields: {
    name?: string;
    status?: number;
    quota?: number;
    expired_time?: number;
  } = {};
  if (!statusOnly) {
    const expiredTime = safeNumber(body.expired_time, cleanRedemption.expired_time);
    if (!isValidExpiredTime(expiredTime)) {
      return fail(c, '过期时间必须晚于当前时间');
    }
    fields.name = body.name != null ? String(body.name) : cleanRedemption.name;
    fields.quota = safeNumber(body.quota, cleanRedemption.quota);
    fields.expired_time = expiredTime;
  }
  if (statusOnly) {
    fields.status = safeNumber(body.status, cleanRedemption.status);
  }

  await redemptionModel.updateRedemption(c.env, id, fields);
  const updated = await redemptionModel.getRedemption(c.env, id);
  return ok(c, updated ?? cleanRedemption);
}

export async function deleteRedemption(c: AppContext) {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) {
    return fail(c, '参数错误');
  }
  await redemptionModel.deleteRedemption(c.env, id);
  return ok(c);
}

export async function deleteInvalidRedemption(c: AppContext) {
  const now = Math.floor(Date.now() / 1000);
  const r = await run(
    c.env,
    `UPDATE redemptions SET deleted_at = ?
     WHERE deleted_at IS NULL AND (
       status IN (?, ?) OR (status = ? AND expired_time != 0 AND expired_time < ?)
     )`,
    now,
    RedemptionStatusUsed,
    RedemptionStatusDisabled,
    RedemptionStatusEnabled,
    now
  );
  return ok(c, r.meta.changes || 0);
}

/**
 * Redeem a code for the current user. Route as POST /api/user/topup (Go's
 * TopUp handler) or any dashboard route with user auth.
 */
export async function redeem(c: AppContext) {
  let body: { key?: string };
  try {
    body = await c.req.json<{ key?: string }>();
  } catch {
    return fail(c, '请求参数有误');
  }
  const key = (body.key ?? '').trim();
  if (!key) {
    return fail(c, '请求参数有误');
  }
  const userId = c.get('userId') as number;
  const result = await redemptionModel.redeem(c.env, key, userId);
  if ('error' in result) {
    return fail(c, result.error);
  }
  return ok(c, result.quota);
}
