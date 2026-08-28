import type { Env } from '../types';
import { all, count, first, run } from '../common/db';
import { LogTypeConsume, LogTypeLogin, LogTypeManage, LogTypeSystem, LogTypeTopup } from '../constant';
import { randomHex } from '../common/crypto';

export interface LogRow {
  id: number;
  user_id: number;
  created_at: number;
  type: number;
  content: string;
  username: string;
  token_name: string;
  model_name: string;
  quota: number;
  prompt_tokens: number;
  completion_tokens: number;
  use_time: number;
  is_stream: number;
  channel: number;
  /**
   * Legacy column, always 0 in new rows: nothing ever queried it, so writing it
   * only paid for an index. Logs identify a token by `token_name` instead.
   * Still read back because the column remains in the table.
   */
  token_id: number;
  group: string;
  ip: string;
  request_id: string;
  upstream_request_id: string;
  other: string;
}

/**
 * Statement that writes one log row.
 *
 * Returned rather than executed so a caller settling a request can batch it
 * with the quota updates — one D1 round trip instead of several.
 */
export function insertLogStmt(
  env: Env,
  log: Partial<LogRow> & { type: number }
): D1PreparedStatement {
  const now = Math.floor(Date.now() / 1000);
  // token_id is deliberately not written: no query ever filtered on it, so the
  // only thing it bought was an extra indexed row write per log on a plan whose
  // real ceiling is D1 rows written. Logs identify a token by token_name.
  return env.DB.prepare(
    `INSERT INTO logs (
      user_id, created_at, type, content, username, token_name, model_name,
      quota, prompt_tokens, completion_tokens, use_time, is_stream, channel,
      "group", ip, request_id, upstream_request_id, other
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    log.user_id ?? 0,
    log.created_at ?? now,
    log.type,
    log.content || '',
    log.username || '',
    log.token_name || '',
    log.model_name || '',
    log.quota ?? 0,
    log.prompt_tokens ?? 0,
    log.completion_tokens ?? 0,
    log.use_time ?? 0,
    log.is_stream ? 1 : 0,
    log.channel ?? 0,
    log.group || '',
    log.ip || '',
    log.request_id || randomHex(8),
    log.upstream_request_id || '',
    log.other || ''
  );
}

export async function insertLog(
  env: Env,
  log: Partial<LogRow> & { type: number }
): Promise<void> {
  await insertLogStmt(env, log).run();
}

export async function recordLoginLog(
  env: Env,
  userId: number,
  username: string,
  content: string,
  ip: string
): Promise<void> {
  await insertLog(env, {
    type: LogTypeLogin,
    user_id: userId,
    username,
    content,
    ip,
  });
}

export async function listLogs(
  env: Env,
  opts: {
    userId?: number;
    type?: number;
    start: number;
    limit: number;
    startTimestamp?: number;
    endTimestamp?: number;
    modelName?: string;
    username?: string;
    tokenName?: string;
    channel?: number;
    group?: string;
    requestId?: string;
    upstreamRequestId?: string;
  }
): Promise<{ rows: LogRow[]; total: number }> {
  const conds: string[] = ['1=1'];
  const binds: unknown[] = [];
  if (opts.userId != null) {
    conds.push('user_id = ?');
    binds.push(opts.userId);
  }
  if (opts.type != null && opts.type !== 0) {
    conds.push('type = ?');
    binds.push(opts.type);
  }
  if (opts.startTimestamp) {
    conds.push('created_at >= ?');
    binds.push(opts.startTimestamp);
  }
  if (opts.endTimestamp) {
    conds.push('created_at <= ?');
    binds.push(opts.endTimestamp);
  }
  if (opts.modelName) {
    conds.push('model_name = ?');
    binds.push(opts.modelName);
  }
  if (opts.username) {
    conds.push('username = ?');
    binds.push(opts.username);
  }
  if (opts.tokenName) {
    conds.push('token_name = ?');
    binds.push(opts.tokenName);
  }
  if (opts.channel) {
    conds.push('channel = ?');
    binds.push(opts.channel);
  }
  // The dashboard already sends these three; without them the query came back
  // unfiltered, so searching by request id looked like it matched everything.
  if (opts.group) {
    conds.push('"group" = ?');
    binds.push(opts.group);
  }
  if (opts.requestId) {
    conds.push('request_id = ?');
    binds.push(opts.requestId);
  }
  if (opts.upstreamRequestId) {
    conds.push('upstream_request_id = ?');
    binds.push(opts.upstreamRequestId);
  }
  const where = conds.join(' AND ');
  const total = await count(env, `SELECT COUNT(*) as c FROM logs WHERE ${where}`, ...binds);
  const rows = await all<LogRow>(
    env,
    `SELECT * FROM logs WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    ...binds,
    opts.limit,
    opts.start
  );
  return { rows, total };
}

export async function getLogStat(
  env: Env,
  opts: {
    userId?: number;
    username?: string;
    startTimestamp?: number;
    endTimestamp?: number;
  }
): Promise<{ quota: number; rpm: number; tpm: number }> {
  const conds = ['type = ?'];
  const binds: unknown[] = [LogTypeConsume];
  if (opts.userId != null) {
    conds.push('user_id = ?');
    binds.push(opts.userId);
  }
  if (opts.username) {
    conds.push('username = ?');
    binds.push(opts.username);
  }
  if (opts.startTimestamp) {
    conds.push('created_at >= ?');
    binds.push(opts.startTimestamp);
  }
  if (opts.endTimestamp) {
    conds.push('created_at <= ?');
    binds.push(opts.endTimestamp);
  }
  const where = conds.join(' AND ');
  const row = await first<{ quota: number; cnt: number; tokens: number }>(
    env,
    `SELECT COALESCE(SUM(quota),0) as quota,
            COUNT(*) as cnt,
            COALESCE(SUM(prompt_tokens+completion_tokens),0) as tokens
     FROM logs WHERE ${where}`,
    ...binds
  );
  return {
    quota: Number(row?.quota || 0),
    rpm: Number(row?.cnt || 0),
    tpm: Number(row?.tokens || 0),
  };
}

export { LogTypeConsume, LogTypeLogin, LogTypeManage, LogTypeSystem, LogTypeTopup };

// ---------------------------------------------------------------------------
// Controller-facing surface (env-first) used by controller/log.ts.
// ---------------------------------------------------------------------------

export interface LogFilters {
  logType?: number;
  startTimestamp?: number;
  endTimestamp?: number;
  username?: string;
  tokenName?: string;
  modelName?: string;
  channel?: number;
  group?: string;
  requestId?: string;
  upstreamRequestId?: string;
}

export async function getAllLogs(
  env: Env,
  filters: LogFilters,
  startIdx: number,
  pageSize: number
): Promise<{ rows: LogRow[]; total: number }> {
  return listLogs(env, {
    start: startIdx,
    limit: pageSize,
    type: filters.logType,
    startTimestamp: filters.startTimestamp,
    endTimestamp: filters.endTimestamp,
    username: filters.username,
    tokenName: filters.tokenName,
    modelName: filters.modelName,
    channel: filters.channel,
  });
}

export async function getUserLogs(
  env: Env,
  userId: number,
  filters: LogFilters,
  startIdx: number,
  pageSize: number
): Promise<{ rows: LogRow[]; total: number }> {
  return listLogs(env, {
    userId,
    start: startIdx,
    limit: pageSize,
    type: filters.logType,
    startTimestamp: filters.startTimestamp,
    endTimestamp: filters.endTimestamp,
    username: filters.username,
    tokenName: filters.tokenName,
    modelName: filters.modelName,
    channel: filters.channel,
  });
}

export async function sumUsedQuota(
  env: Env,
  filters: LogFilters
): Promise<{ quota: number; rpm: number; tpm: number }> {
  return getLogStat(env, {
    username: filters.username,
    startTimestamp: filters.startTimestamp,
    endTimestamp: filters.endTimestamp,
  });
}

// ---------------------------------------------------------------------------
// Port-spec surface
// ---------------------------------------------------------------------------

export interface LogStats {
  count: number;
  quota: number;
  promptTokens: number;
  completionTokens: number;
  useTime: number;
  topModels: Array<{ modelName: string; quota: number; count: number }>;
}

/**
 * Aggregate usage stats (request count, consumed quota, tokens, time) over the
 * matching scope, plus the top models by consumed quota.
 */
export async function getLogStats(
  env: Env,
  opts: { userId?: number; startTimestamp?: number; endTimestamp?: number } = {}
): Promise<LogStats> {
  const conds: string[] = [];
  const binds: unknown[] = [];
  if (opts.userId != null) {
    conds.push('user_id = ?');
    binds.push(opts.userId);
  }
  if (opts.startTimestamp) {
    conds.push('created_at >= ?');
    binds.push(opts.startTimestamp);
  }
  if (opts.endTimestamp) {
    conds.push('created_at <= ?');
    binds.push(opts.endTimestamp);
  }
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';

  const agg = await first<{
    c: number;
    quota: number;
    prompt_tokens: number;
    completion_tokens: number;
    use_time: number;
  }>(
    env,
    `SELECT COUNT(*) AS c,
       COALESCE(SUM(quota), 0) AS quota,
       COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
       COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
       COALESCE(SUM(use_time), 0) AS use_time
     FROM logs ${where}`,
    ...binds
  );
  const topRows = await all<{ model_name: string; quota: number; c: number }>(
    env,
    `SELECT model_name, COALESCE(SUM(quota), 0) AS quota, COUNT(*) AS c
     FROM logs ${where}
     GROUP BY model_name
     ORDER BY quota DESC
     LIMIT 10`,
    ...binds
  );

  return {
    count: Number(agg?.c ?? 0),
    quota: Number(agg?.quota ?? 0),
    promptTokens: Number(agg?.prompt_tokens ?? 0),
    completionTokens: Number(agg?.completion_tokens ?? 0),
    useTime: Number(agg?.use_time ?? 0),
    topModels: topRows.map((r) => ({
      modelName: String(r.model_name ?? ''),
      quota: Number(r.quota ?? 0),
      count: Number(r.c ?? 0),
    })),
  };
}
