/**
 * Data-dashboard endpoints — port of controller/usedata.go.
 *
 * The aggregates come from `logs` rather than the Go project's pre-aggregated
 * `quota_data` table; see model/usedata.ts for why, and for how the shape stays
 * the one the dashboard expects.
 */
import type { AppContext } from '../common/response';
import { fail, ok, unauthorized } from '../common/response';
import * as useData from '../model/usedata';
import { RoleCommonUser } from '../constant';

/** One month, the span the Go controller caps a self-scoped query at. */
const MAX_SELF_RANGE_SECONDS = 2592000;

/**
 * Read the window out of the query string.
 *
 * The dashboard sends seconds. A missing or unparseable bound is treated as
 * "unbounded" the way the Go controller's ignored ParseInt error is — 0 for the
 * start, now for the end, so a request with no range still returns something
 * rather than nothing.
 */
function timeRange(c: AppContext): { start: number; end: number } {
  const num = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  return {
    start: num(c.req.query('start_timestamp'), 0),
    end: num(c.req.query('end_timestamp'), Math.floor(Date.now() / 1000)),
  };
}

/**
 * The stricter parse the two flow endpoints use, which reject rather than
 * default: a flow chart over an unbounded window would scan the whole table.
 */
function strictTimeRange(c: AppContext): { start: number; end: number } | string {
  const start = Number(c.req.query('start_timestamp'));
  if (!Number.isFinite(start) || start <= 0) return 'invalid start_timestamp';
  const end = Number(c.req.query('end_timestamp'));
  if (!Number.isFinite(end) || end <= 0) return 'invalid end_timestamp';
  if (end < start) return 'invalid time range';
  return { start: Math.floor(start), end: Math.floor(end) };
}

/** GET /api/data — per-model, per-hour totals for everyone (admin). */
export async function getAllQuotaDates(c: AppContext) {
  const { start, end } = timeRange(c);
  const username = c.req.query('username') || undefined;
  return ok(c, await useData.getAllQuotaDates(c.env, start, end, username));
}

/** GET /api/data/users — per-user, per-hour totals (admin). */
export async function getQuotaDatesByUser(c: AppContext) {
  const { start, end } = timeRange(c);
  return ok(c, await useData.getQuotaDataGroupByUser(c.env, start, end));
}

/** GET /api/data/self — the caller's own per-model, per-hour totals. */
export async function getUserQuotaDates(c: AppContext) {
  const userId = c.get('userId');
  if (!userId) return unauthorized(c);
  const { start, end } = timeRange(c);
  if (end - start > MAX_SELF_RANGE_SECONDS) {
    return fail(c, '时间跨度不能超过 1 个月');
  }
  return ok(c, await useData.getQuotaDataByUserId(c.env, userId, start, end));
}

/** GET /api/data/flow — the flow view, at the caller's privilege level. */
export async function getAllFlowQuotaDates(c: AppContext) {
  const range = strictTimeRange(c);
  if (typeof range === 'string') return fail(c, range);
  return ok(
    c,
    await useData.getFlowQuotaData(c.env, range.start, range.end, {
      username: c.req.query('username') || undefined,
      role: c.get('userRole') || 0,
    })
  );
}

/** GET /api/data/flow/self — the same view, scoped to the caller. */
export async function getUserFlowQuotaDates(c: AppContext) {
  const userId = c.get('userId');
  if (!userId) return unauthorized(c);
  const range = strictTimeRange(c);
  if (typeof range === 'string') return fail(c, range);
  if (range.end - range.start > MAX_SELF_RANGE_SECONDS) {
    return fail(c, '时间跨度不能超过 1 个月');
  }
  // Forced to the common-user level regardless of who is asking, exactly as the
  // Go controller passes RoleCommonUser here: this is the "my own usage" view,
  // so an admin looking at it sees it the way their users do.
  return ok(
    c,
    await useData.getFlowQuotaData(c.env, range.start, range.end, {
      userId,
      role: RoleCommonUser,
    })
  );
}
