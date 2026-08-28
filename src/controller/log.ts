import type { AppContext } from '../common/response';
import { ok, unauthorized } from '../common/response';
import { getPageQuery, pageResult } from '../common/page';
import * as logModel from '../model/log';

function parseLogQuery(c: AppContext) {
  return {
    type: c.req.query('type') ? Number(c.req.query('type')) : undefined,
    startTimestamp: c.req.query('start_timestamp') ? Number(c.req.query('start_timestamp')) : undefined,
    endTimestamp: c.req.query('end_timestamp') ? Number(c.req.query('end_timestamp')) : undefined,
    modelName: c.req.query('model_name') || undefined,
    username: c.req.query('username') || undefined,
    tokenName: c.req.query('token_name') || undefined,
    channel: c.req.query('channel') ? Number(c.req.query('channel')) : undefined,
    // The dashboard's log page sends all three of these; they used to be parsed
    // nowhere, so the filters silently returned unfiltered results.
    group: c.req.query('group') || undefined,
    requestId: c.req.query('request_id') || undefined,
    upstreamRequestId: c.req.query('upstream_request_id') || undefined,
  };
}
export async function getAllLogs(c: AppContext) {
  const { page, pageSize, startIdx } = getPageQuery(c);
  const { rows, total } = await logModel.listLogs(c.env, { ...parseLogQuery(c), start: startIdx, limit: pageSize });
  return ok(c, pageResult(page, pageSize, total, rows));
}
export async function searchAllLogs(c: AppContext) { return getAllLogs(c); }
export async function getUserLogs(c: AppContext) {
  const userId = c.get('userId'); if (!userId) return unauthorized(c);
  const { page, pageSize, startIdx } = getPageQuery(c);
  const { rows, total } = await logModel.listLogs(c.env, { ...parseLogQuery(c), userId, start: startIdx, limit: pageSize });
  return ok(c, pageResult(page, pageSize, total, rows));
}
export async function searchUserLogs(c: AppContext) { return getUserLogs(c); }
export async function getLogsStat(c: AppContext) {
  const q = parseLogQuery(c);
  return ok(c, await logModel.getLogStat(c.env, { startTimestamp: q.startTimestamp, endTimestamp: q.endTimestamp }));
}
export async function getLogsSelfStat(c: AppContext) {
  const userId = c.get('userId'); if (!userId) return unauthorized(c);
  const q = parseLogQuery(c);
  return ok(c, await logModel.getLogStat(c.env, { userId, startTimestamp: q.startTimestamp, endTimestamp: q.endTimestamp }));
}
/**
 * GET /api/log/token — the logs belonging to the API key that made the request.
 *
 * Filters go into the SQL rather than being applied to the page that came back.
 * The old version paged the whole table, kept only the matching rows of that
 * one page, and still reported the *unfiltered* `total`: the caller saw an
 * inflated page count and mostly-empty pages. It also never scoped the query to
 * the key's owner, so any valid key could page through every account's logs.
 */
export async function getLogByKey(c: AppContext) {
  const userId = c.get('userId');
  if (!userId) return unauthorized(c);
  // Logs identify a token by name (token_id is no longer written). An unnamed
  // token can only be narrowed to its owner, which is still an improvement on
  // returning everybody's rows.
  const tokenName = c.get('tokenName') || '';
  const { page, pageSize, startIdx } = getPageQuery(c);
  const { rows, total } = await logModel.listLogs(c.env, {
    ...parseLogQuery(c),
    userId,
    tokenName: tokenName || undefined,
    start: startIdx,
    limit: pageSize,
  });
  return ok(c, pageResult(page, pageSize, total, rows));
}
export async function getChannelAffinityUsageCacheStats(c: AppContext) { return ok(c, { size: 0 }); }
