import type { AppContext } from '../common/response';
import { ok, fail, unauthorized } from '../common/response';
import { getPageQuery, pageResult } from '../common/page';
import * as tokenModel from '../model/token';
import { loadOptions } from '../common/options';

export async function getAllTokens(c: AppContext) {
  const userId = c.get('userId'); if (!userId) return unauthorized(c);
  const { page, pageSize, startIdx } = getPageQuery(c);
  const rows = await tokenModel.listUserTokens(c.env, userId, startIdx, pageSize);
  const total = await tokenModel.countUserTokens(c.env, userId);
  return ok(c, pageResult(page, pageSize, total, rows.map(t => tokenModel.toTokenResponse(t))));
}
export async function searchTokens(c: AppContext) {
  const userId = c.get('userId'); if (!userId) return unauthorized(c);
  const { page, pageSize, startIdx } = getPageQuery(c);
  const { rows, total } = await tokenModel.searchUserTokens(c.env, userId, c.req.query('keyword')||'', c.req.query('token')||'', startIdx, pageSize);
  return ok(c, pageResult(page, pageSize, total, rows.map(t => tokenModel.toTokenResponse(t))));
}
export async function getToken(c: AppContext) {
  const userId = c.get('userId'); if (!userId) return unauthorized(c);
  const row = await tokenModel.getTokenById(c.env, Number(c.req.param('id')));
  if (!row || row.user_id !== userId) return fail(c, '令牌不存在');
  return ok(c, tokenModel.toTokenResponse(row));
}
export async function getTokenKey(c: AppContext) {
  const userId = c.get('userId'); if (!userId) return unauthorized(c);
  const row = await tokenModel.getTokenById(c.env, Number(c.req.param('id')));
  if (!row || row.user_id !== userId) return fail(c, '令牌不存在');
  c.header('Cache-Control', 'no-store');
  return ok(c, { key: row.key });
}
export async function getTokenKeysBatch(c: AppContext) {
  const userId = c.get('userId'); if (!userId) return unauthorized(c);
  const body = await c.req.json<{ ids?: number[] }>();
  // One D1 read per id, so an unbounded list let a single request issue
  // thousands of queries — enough to spend the daily row-read allowance and to
  // blow the 50-queries-per-invocation subrequest limit. The dashboard reveals
  // at most a page of keys at a time.
  const ids = [
    ...new Set((body.ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)),
  ].slice(0, 40);
  const result: Record<number, string> = {};
  for (const id of ids) {
    const row = await tokenModel.getTokenById(c.env, id);
    if (row && row.user_id === userId) result[id] = row.key;
  }
  c.header('Cache-Control', 'no-store');
  return ok(c, result);
}
function truthy(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

/**
 * Reject a token group the caller is not entitled to.
 *
 * `token.group` becomes `usingGroup` in token_auth, and `usingGroup` picks the
 * group ratio used to bill the request (getQuotaRatios in common/quota.ts).
 * Nothing validated it, so any user could create a token naming a cheaper group
 * — e.g. an internal group with ratio 0.01 — and pay a hundredth of the real
 * price. Only groups listed in UserUsableGroups (plus the caller's own group and
 * the empty default) are allowed. Admins are checked too: the ratio is a billing
 * control, not a privilege level.
 */
async function assertGroupAllowed(
  c: AppContext,
  group: unknown
): Promise<{ ok: true } | { ok: false; message: string }> {
  const name = group == null ? '' : String(group).trim();
  if (!name) return { ok: true }; // inherit the user's group
  const opts = await loadOptions(c.env);
  const userGroup = c.get('userGroup') || 'default';
  if (name === userGroup) return { ok: true };
  const { isUserSelectableGroup } = await import('./helpers');
  if (!isUserSelectableGroup(opts, userGroup, name)) {
    return { ok: false, message: `无权使用分组 ${name}` };
  }
  return { ok: true };
}

export async function addToken(c: AppContext) {
  const userId = c.get('userId'); if (!userId) return unauthorized(c);
  const body = await c.req.json<Record<string, unknown>>();
  const groupCheck = await assertGroupAllowed(c, body.group);
  if (!groupCheck.ok) return fail(c, groupCheck.message);
  let modelLimits = body.model_limits;
  if (Array.isArray(modelLimits)) modelLimits = modelLimits.map(String).join(',');
  let autoGroups = body.auto_groups;
  if (typeof autoGroups === 'string') {
    try {
      autoGroups = JSON.parse(autoGroups);
    } catch {
      autoGroups = autoGroups ? String(autoGroups).split(',').map((s) => s.trim()).filter(Boolean) : [];
    }
  }
  const row = await tokenModel.createToken(c.env, {
    user_id: userId,
    name: body.name != null ? String(body.name) : undefined,
    remain_quota: body.remain_quota != null ? Number(body.remain_quota) : undefined,
    unlimited_quota: body.unlimited_quota != null ? truthy(body.unlimited_quota) : undefined,
    expired_time: body.expired_time != null ? Number(body.expired_time) : undefined,
    model_limits_enabled:
      body.model_limits_enabled != null ? truthy(body.model_limits_enabled) : undefined,
    model_limits: modelLimits != null ? String(modelLimits) : undefined,
    allow_ips: body.allow_ips != null ? String(body.allow_ips) : undefined,
    group: body.group != null ? String(body.group) : undefined,
    cross_group_retry:
      body.cross_group_retry != null ? truthy(body.cross_group_retry) : undefined,
    auto_groups: Array.isArray(autoGroups) ? autoGroups.map(String) : undefined,
  });
  return ok(c, tokenModel.toTokenResponse(row, true), '创建成功');
}
export async function updateToken(c: AppContext) {
  const userId = c.get('userId'); if (!userId) return unauthorized(c);
  const body = await c.req.json<Record<string, unknown> & { id?: number }>();
  if (!body.id) return fail(c, '参数错误');
  const groupCheck = await assertGroupAllowed(c, body.group);
  if (!groupCheck.ok) return fail(c, groupCheck.message);
  const statusOnly = c.req.query('status_only') ?? '';
  if (statusOnly) {
    await tokenModel.updateToken(c.env, Number(body.id), userId, {
      status: Number(body.status),
    });
  } else {
    const { id, ...raw } = body;
    const fields: Record<string, unknown> = { ...raw };
    delete fields.id;
    if (Array.isArray(fields.model_limits)) {
      fields.model_limits = (fields.model_limits as unknown[]).map(String).join(',');
    }
    await tokenModel.updateToken(c.env, Number(id), userId, fields);
  }
  const row = await tokenModel.getTokenById(c.env, Number(body.id));
  return ok(c, row ? tokenModel.toTokenResponse(row) : null, '更新成功');
}
export async function deleteToken(c: AppContext) {
  const userId = c.get('userId'); if (!userId) return unauthorized(c);
  await tokenModel.softDeleteToken(c.env, Number(c.req.param('id')), userId);
  return ok(c, true);
}
export async function deleteTokenBatch(c: AppContext) {
  const userId = c.get('userId'); if (!userId) return unauthorized(c);
  const body = await c.req.json<{ ids?: number[] }>();
  return ok(c, await tokenModel.softDeleteTokenBatch(c.env, userId, body.ids || []));
}
export async function getTokenAutoGroups(c: AppContext) {
  const opts = await loadOptions(c.env);
  let groups: Record<string, string> = { default: '默认分组' };
  try {
    groups = JSON.parse(opts.UserUsableGroups || '{}');
  } catch {
    /* */
  }
  // SPA expects { groups, max_count } (Go token.go shape)
  const maxCount = Number(opts.MaxTokenAutoGroups || 0) || Object.keys(groups).length || 10;
  return ok(c, {
    groups: Object.keys(groups),
    max_count: maxCount,
  });
}
export async function getTokenUsage(c: AppContext) {
  const tokenId = c.get('tokenId'); if (!tokenId) return fail(c, 'unauthorized');
  const row = await tokenModel.getTokenById(c.env, tokenId);
  if (!row) return fail(c, 'token not found');
  return ok(c, { name: row.name, used_quota: row.used_quota, remain_quota: row.remain_quota, unlimited_quota: !!row.unlimited_quota });
}
