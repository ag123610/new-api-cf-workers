/**
 * Data-dashboard aggregates — port of model/usedata.go + model/usedata_flow.go.
 *
 * The Go project keeps a second table, `quota_data`: every settled request is
 * folded into an in-memory map keyed by (hour, user, model, group, token,
 * channel, node), and a background goroutine flushes that map to the table every
 * DataExportInterval minutes. The dashboard then reads the pre-aggregated table.
 *
 * That design does not port. Workers has no long-lived process to run the
 * flusher, so the fold would have to be written per request — one row plus its
 * indexes on top of the eleven a relay call already writes, on a plan whose
 * binding limit is D1 rows written (it would cut the daily ceiling by about a
 * fifth). And an in-memory map cannot be the buffer: isolates are per-colo and
 * short-lived, so most of what it held would be lost.
 *
 * So the same aggregates are computed from `logs` on demand instead. Every
 * column `quota_data` holds is already there — the consume log carries
 * user_id/username/model_name/created_at/quota/prompt+completion tokens/group/
 * channel — and the hour bucket the Go writer applies at insert time
 * (`created_at - created_at % 3600`) is applied in the GROUP BY here. Cost moves
 * from every relay call to the moment someone opens the dashboard, which is the
 * right trade on this plan: writes are the scarce resource, reads are not
 * (5,000,000/day), and `idx_logs_created_at` bounds the scan to the window asked
 * for.
 *
 * Two fields cannot come from the log and are reported the way the frontend's
 * own fallbacks expect:
 *  - `token_id` — no longer written to `logs` (see model/log.ts), and token names
 *    are not unique, so it cannot be recovered. Emitted as 0 with `token_name`
 *    filled in, which is the path the dashboard already takes for a deleted
 *    token.
 *  - `node_name` — one Worker is one node. Left empty; the dashboard renders
 *    "default-node".
 */
import type { Env } from '../types';
import { all } from '../common/db';
import { LogTypeConsume, RoleAdminUser, RoleRootUser } from '../constant';

/** One bar of the dashboard's charts. Field names are the frontend's. */
export interface QuotaDataRow {
  user_id?: number;
  username?: string;
  model_name?: string;
  created_at?: number;
  token_used: number;
  count: number;
  quota: number;
}

/** A row of the flow ("sankey") view, which groups by dimension rather than time. */
export interface FlowQuotaDataRow {
  user_id?: number;
  username?: string;
  node_name?: string;
  token_id?: number;
  token_name?: string;
  use_group: string;
  channel_id?: number;
  channel_name?: string;
  model_name: string;
  token_used: number;
  count: number;
  quota: number;
}

/**
 * The hour bucket, as SQL.
 *
 * Mirrors LogQuotaData's `createdAt - (createdAt % 3600)`. Repeated verbatim in
 * GROUP BY rather than referenced by its alias: the alias is also the name of a
 * real column, which SQLite resolves in preference to the output name.
 */
const HOUR_BUCKET = 'created_at - (created_at % 3600)';

/**
 * Consume rows inside the window.
 *
 * `+type` deliberately defeats `idx_logs_type`. Left to itself SQLite picks that
 * index — type has three distinct values across the whole table, so it narrows
 * almost nothing and every candidate row then gets its timestamp checked.
 * Driving off `idx_logs_created_at` instead is what makes the window the thing
 * that bounds the scan; measured on the live table, 338 rows read against 529
 * for the same one-day query, and the gap widens as the table grows while the
 * window stays the same size.
 */
const CONSUME_WINDOW = '+type = ? AND created_at >= ? AND created_at <= ?';

const TOKENS_USED = 'COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS token_used';

function windowBinds(startTime: number, endTime: number): unknown[] {
  return [LogTypeConsume, startTime, endTime];
}

/** Per-model, per-hour totals across every user. */
export async function getAllQuotaDates(
  env: Env,
  startTime: number,
  endTime: number,
  username?: string
): Promise<QuotaDataRow[]> {
  if (username) return getQuotaDataByUsername(env, username, startTime, endTime);
  return all<QuotaDataRow>(
    env,
    `SELECT model_name,
            ${HOUR_BUCKET} AS created_at,
            COUNT(*) AS count,
            COALESCE(SUM(quota), 0) AS quota,
            ${TOKENS_USED}
       FROM logs
      WHERE ${CONSUME_WINDOW}
      GROUP BY model_name, ${HOUR_BUCKET}`,
    ...windowBinds(startTime, endTime)
  );
}

/** Per-model, per-hour totals for one named user. */
export async function getQuotaDataByUsername(
  env: Env,
  username: string,
  startTime: number,
  endTime: number
): Promise<QuotaDataRow[]> {
  return all<QuotaDataRow>(
    env,
    `SELECT user_id, username, model_name,
            ${HOUR_BUCKET} AS created_at,
            COUNT(*) AS count,
            COALESCE(SUM(quota), 0) AS quota,
            ${TOKENS_USED}
       FROM logs
      WHERE ${CONSUME_WINDOW} AND username = ?
      GROUP BY user_id, username, model_name, ${HOUR_BUCKET}`,
    ...windowBinds(startTime, endTime),
    username
  );
}

/** Per-model, per-hour totals for one user id — what /api/data/self serves. */
export async function getQuotaDataByUserId(
  env: Env,
  userId: number,
  startTime: number,
  endTime: number
): Promise<QuotaDataRow[]> {
  return all<QuotaDataRow>(
    env,
    `SELECT user_id, username, model_name,
            ${HOUR_BUCKET} AS created_at,
            COUNT(*) AS count,
            COALESCE(SUM(quota), 0) AS quota,
            ${TOKENS_USED}
       FROM logs
      WHERE ${CONSUME_WINDOW} AND user_id = ?
      GROUP BY user_id, username, model_name, ${HOUR_BUCKET}`,
    ...windowBinds(startTime, endTime),
    userId
  );
}

/** Per-user, per-hour totals — the "by user" comparison chart. */
export async function getQuotaDataGroupByUser(
  env: Env,
  startTime: number,
  endTime: number
): Promise<QuotaDataRow[]> {
  return all<QuotaDataRow>(
    env,
    `SELECT username,
            ${HOUR_BUCKET} AS created_at,
            COUNT(*) AS count,
            COALESCE(SUM(quota), 0) AS quota,
            ${TOKENS_USED}
       FROM logs
      WHERE ${CONSUME_WINDOW}
      GROUP BY username, ${HOUR_BUCKET}`,
    ...windowBinds(startTime, endTime)
  );
}

/**
 * The flow view's rows, at the level of detail the caller's role allows.
 *
 * Mirrors GetFlowQuotaData: a common user sees only their own traffic and no
 * channel attribution, an admin sees every user but not the node or token
 * breakdown, and root sees everything. The Go version also filters
 * `use_group <> ''`, which is kept — a row with no group cannot be placed in the
 * group→model flow the chart draws.
 *
 * Unlike the time-series queries this one has no hour bucket: the chart sums the
 * whole window per dimension.
 */
export async function getFlowQuotaData(
  env: Env,
  startTime: number,
  endTime: number,
  opts: { username?: string; userId?: number; role: number }
): Promise<FlowQuotaDataRow[]> {
  const binds = windowBinds(startTime, endTime);
  const conds = [CONSUME_WINDOW, '"group" <> \'\''];
  let select: string;
  let groupBy: string;

  if (opts.role >= RoleRootUser) {
    select = 'user_id, username, token_name, "group" AS use_group, channel AS channel_id, model_name';
    groupBy = 'user_id, username, token_name, "group", channel, model_name';
    if (opts.username) {
      conds.push('username = ?');
      binds.push(opts.username);
    }
  } else if (opts.role >= RoleAdminUser) {
    select = 'user_id, username, "group" AS use_group, channel AS channel_id, model_name';
    groupBy = 'user_id, username, "group", channel, model_name';
    if (opts.username) {
      conds.push('username = ?');
      binds.push(opts.username);
    }
  } else {
    // A common user gets no channel column: which upstream served them is
    // operational detail, and the Go port withholds it here too.
    select = 'token_name, "group" AS use_group, model_name';
    groupBy = 'token_name, "group", model_name';
    conds.push('user_id = ?');
    binds.push(opts.userId ?? 0);
  }

  const rows = await all<FlowQuotaDataRow>(
    env,
    `SELECT ${select},
            COUNT(*) AS count,
            COALESCE(SUM(quota), 0) AS quota,
            ${TOKENS_USED}
       FROM logs
      WHERE ${conds.join(' AND ')}
      GROUP BY ${groupBy}
      ORDER BY quota DESC`,
    ...binds
  );

  await fillChannelNames(env, rows);
  return rows;
}

/**
 * Resolve channel ids to names, the way fillFlowChannelNames does.
 *
 * One query for every id in the result rather than one per row, and a channel
 * that no longer exists falls back to `channel-<id>` so the chart still has a
 * label for it.
 */
async function fillChannelNames(env: Env, rows: FlowQuotaDataRow[]): Promise<void> {
  const ids = [...new Set(rows.map((r) => r.channel_id ?? 0).filter((id) => id > 0))];
  if (!ids.length) return;
  const names = new Map<number, string>();
  try {
    const found = await all<{ id: number; name: string }>(
      env,
      `SELECT id, name FROM channels WHERE id IN (${ids.map(() => '?').join(',')})`,
      ...ids
    );
    for (const ch of found) names.set(Number(ch.id), String(ch.name ?? ''));
  } catch {
    /* a failed lookup only costs the labels, not the numbers */
  }
  for (const row of rows) {
    const id = row.channel_id ?? 0;
    if (id <= 0) continue;
    row.channel_name = names.get(id) || `channel-${id}`;
  }
}

