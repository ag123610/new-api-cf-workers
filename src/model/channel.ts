import type { Env, ChannelRow } from '../types';
import { all, count, first, run } from '../common/db';
import { ChannelStatusEnabled } from '../constant';
import * as abilityModel from './ability';

export function parseChannelInfo(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export function toChannelResponse(ch: ChannelRow, hideKey = true) {
  return {
    id: ch.id,
    type: ch.type,
    key: hideKey ? '' : ch.key,
    openai_organization: ch.openai_organization,
    test_model: ch.test_model,
    status: ch.status,
    name: ch.name || '',
    weight: ch.weight ?? 0,
    created_time: ch.created_time,
    test_time: ch.test_time,
    response_time: ch.response_time,
    base_url: ch.base_url || '',
    other: ch.other || '',
    balance: ch.balance,
    balance_updated_time: ch.balance_updated_time,
    models: ch.models || '',
    group: ch.group || 'default',
    used_quota: ch.used_quota,
    model_mapping: ch.model_mapping,
    status_code_mapping: ch.status_code_mapping || '',
    priority: ch.priority ?? 0,
    auto_ban: ch.auto_ban ?? 1,
    other_info: ch.other_info || '',
    tag: ch.tag,
    setting: ch.setting,
    param_override: ch.param_override,
    header_override: ch.header_override,
    remark: ch.remark,
    channel_info: parseChannelInfo(ch.channel_info),
    settings: ch.settings || '',
  };
}

export async function getChannelById(env: Env, id: number): Promise<ChannelRow | null> {
  return first<ChannelRow>(env, 'SELECT * FROM channels WHERE id = ?', id);
}

export async function listChannels(
  env: Env,
  start: number,
  limit: number,
  idSort = false
): Promise<{ rows: ChannelRow[]; total: number }> {
  const total = await count(env, 'SELECT COUNT(*) as c FROM channels');
  const order = idSort ? 'id DESC' : 'priority DESC, id DESC';
  const rows = await all<ChannelRow>(
    env,
    `SELECT * FROM channels ORDER BY ${order} LIMIT ? OFFSET ?`,
    limit,
    start
  );
  return { rows, total };
}

export async function searchChannels(
  env: Env,
  keyword: string,
  group: string,
  model: string,
  start: number,
  limit: number
): Promise<{ rows: ChannelRow[]; total: number }> {
  const conds: string[] = ['1=1'];
  const binds: unknown[] = [];
  if (keyword) {
    conds.push('(name LIKE ? OR CAST(id AS TEXT) = ? OR tag LIKE ?)');
    binds.push(`%${keyword}%`, keyword, `%${keyword}%`);
  }
  if (group) {
    conds.push('"," || "group" || "," LIKE ?');
    binds.push(`%,${group},%`);
  }
  if (model) {
    conds.push('models LIKE ?');
    binds.push(`%${model}%`);
  }
  const where = conds.join(' AND ');
  const total = await count(env, `SELECT COUNT(*) as c FROM channels WHERE ${where}`, ...binds);
  const rows = await all<ChannelRow>(
    env,
    `SELECT * FROM channels WHERE ${where} ORDER BY priority DESC, id DESC LIMIT ? OFFSET ?`,
    ...binds,
    limit,
    start
  );
  return { rows, total };
}

export async function createChannel(
  env: Env,
  input: Partial<ChannelRow> & { type: number; key: string }
): Promise<ChannelRow> {
  const now = Math.floor(Date.now() / 1000);
  const r = await run(
    env,
    `INSERT INTO channels (
      type, "key", openai_organization, test_model, status, name, weight, created_time,
      test_time, response_time, base_url, other, balance, balance_updated_time, models,
      "group", used_quota, model_mapping, status_code_mapping, priority, auto_ban,
      other_info, tag, setting, param_override, header_override, remark, channel_info, settings
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0, 0, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.type,
    input.key,
    input.openai_organization ?? null,
    input.test_model ?? null,
    input.status ?? ChannelStatusEnabled,
    input.name || '',
    input.weight ?? 0,
    now,
    input.base_url || '',
    input.other || '',
    input.models || '',
    input.group || 'default',
    input.model_mapping ?? null,
    input.status_code_mapping || '',
    input.priority ?? 0,
    input.auto_ban ?? 1,
    input.other_info || '',
    input.tag ?? null,
    input.setting ?? null,
    input.param_override ?? null,
    input.header_override ?? null,
    input.remark ?? null,
    input.channel_info || '{}',
    input.settings || ''
  );
  const id = Number(r.meta.last_row_id);
  const ch = await getChannelById(env, id);
  if (!ch) throw new Error('failed to create channel');
  await abilityModel.rebuildAbilitiesForChannel(env, ch);
  return ch;
}

export async function updateChannel(
  env: Env,
  id: number,
  fields: Record<string, unknown>
): Promise<ChannelRow | null> {
  const map: Record<string, string> = {
    type: 'type',
    key: '"key"',
    openai_organization: 'openai_organization',
    test_model: 'test_model',
    status: 'status',
    name: 'name',
    weight: 'weight',
    base_url: 'base_url',
    other: 'other',
    models: 'models',
    group: '"group"',
    model_mapping: 'model_mapping',
    status_code_mapping: 'status_code_mapping',
    priority: 'priority',
    auto_ban: 'auto_ban',
    other_info: 'other_info',
    tag: 'tag',
    setting: 'setting',
    param_override: 'param_override',
    header_override: 'header_override',
    remark: 'remark',
    channel_info: 'channel_info',
    settings: 'settings',
    balance: 'balance',
    balance_updated_time: 'balance_updated_time',
    test_time: 'test_time',
    response_time: 'response_time',
  };
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (!(k in map) || v === undefined) continue;
    sets.push(`${map[k]} = ?`);
    binds.push(typeof v === 'object' && v !== null ? JSON.stringify(v) : v);
  }
  if (!sets.length) return getChannelById(env, id);
  binds.push(id);
  await run(env, `UPDATE channels SET ${sets.join(', ')} WHERE id = ?`, ...binds);
  const ch = await getChannelById(env, id);
  if (ch && (fields.models !== undefined || fields.group !== undefined || fields.status !== undefined || fields.priority !== undefined || fields.weight !== undefined || fields.tag !== undefined)) {
    await abilityModel.rebuildAbilitiesForChannel(env, ch);
  }
  return ch;
}

export async function deleteChannel(env: Env, id: number): Promise<boolean> {
  await abilityModel.deleteAbilitiesForChannel(env, id);
  const r = await run(env, 'DELETE FROM channels WHERE id = ?', id);
  return (r.meta.changes || 0) > 0;
}

export async function deleteChannelBatch(env: Env, ids: number[]): Promise<number> {
  let n = 0;
  for (const id of ids) {
    if (await deleteChannel(env, id)) n++;
  }
  return n;
}

export async function updateChannelStatus(
  env: Env,
  id: number,
  status: number,
  _reason = ''
): Promise<boolean> {
  const r = await run(env, 'UPDATE channels SET status = ? WHERE id = ?', status, id);
  const ch = await getChannelById(env, id);
  if (ch) await abilityModel.rebuildAbilitiesForChannel(env, ch);
  return (r.meta.changes || 0) > 0;
}

export function firstKey(key: string): string {
  const lines = key.split(/[\n\r]+/).map((s) => s.trim()).filter(Boolean);
  return lines[0] || key;
}

export function resolveBaseUrl(ch: ChannelRow, defaultMap: Record<number, string>): string {
  const base = (ch.base_url || '').trim() || defaultMap[ch.type] || '';
  return base.replace(/\/+$/, '');
}

/**
 * Join upstream base + path without producing /v1/v1 when base already ends with /v1.
 * Also collapses accidental double slashes after scheme.
 */
export function joinUpstreamUrl(base: string, path: string): string {
  let b = (base || '').trim().replace(/\/+$/, '');
  let p = path.startsWith('/') ? path : `/${path}`;
  // base ends with /v1 (or /v1beta) and path restarts with same prefix
  if (/\/v1$/i.test(b) && /^\/v1(\/|$)/i.test(p)) {
    p = p.replace(/^\/v1/i, '');
    if (!p.startsWith('/')) p = `/${p}`;
  }
  if (/\/v1beta$/i.test(b) && /^\/v1beta(\/|$)/i.test(p)) {
    p = p.replace(/^\/v1beta/i, '');
    if (!p.startsWith('/')) p = `/${p}`;
  }
  return `${b}${p}`;
}

// ---------------------------------------------------------------------------
// Controller-facing surface (Go-style names, env-first) used by controller/channel.ts.
// ---------------------------------------------------------------------------

export async function getEnabledModels(env: Env): Promise<string[]> {
  return abilityModel.getEnabledModels(env);
}

export async function getAllChannels(
  env: Env,
  start: number,
  limit: number,
  group = '',
  status = -1,
  type = -1,
  idSort = false,
  sortBy = '',
  sortOrder = ''
): Promise<{ rows: ChannelRow[]; total: number }> {
  const conds: string[] = ['1=1'];
  const binds: unknown[] = [];
  if (group) {
    conds.push('"," || "group" || "," LIKE ?');
    binds.push(`%,${group},%`);
  }
  if (status === 1 || status === 0) {
    conds.push(status === 1 ? 'status = 1' : 'status != 1');
  }
  if (type >= 0) {
    conds.push('type = ?');
    binds.push(type);
  }
  const where = conds.join(' AND ');
  const total = await count(env, `SELECT COUNT(*) as c FROM channels WHERE ${where}`, ...binds);
  const cols: Record<string, string> = {
    id: 'id',
    name: 'name',
    type: 'type',
    status: 'status',
    group: '"group"',
    created_time: 'created_time',
  };
  const col = cols[sortBy] || (idSort ? 'id' : 'priority');
  const order = sortOrder === 'asc' ? 'ASC' : 'DESC';
  const rows = await all<ChannelRow>(
    env,
    `SELECT * FROM channels WHERE ${where} ORDER BY ${col} ${order}, id DESC LIMIT ? OFFSET ?`,
    ...binds,
    limit,
    start
  );
  return { rows, total };
}

export async function getPaginatedChannelTags(
  env: Env,
  start: number,
  limit: number,
  group = '',
  status = -1
): Promise<{ tags: string[]; total: number }> {
  const conds: string[] = ['tag IS NOT NULL AND tag != ""'];
  const binds: unknown[] = [];
  if (group) {
    conds.push('"," || "group" || "," LIKE ?');
    binds.push(`%,${group},%`);
  }
  if (status === 1 || status === 0) {
    conds.push(status === 1 ? 'status = 1' : 'status != 1');
  }
  const where = conds.join(' AND ');
  const total = await count(
    env,
    `SELECT COUNT(DISTINCT tag) as c FROM channels WHERE ${where}`,
    ...binds
  );
  const rows = await all<{ tag: string }>(
    env,
    `SELECT DISTINCT tag FROM channels WHERE ${where} ORDER BY tag LIMIT ? OFFSET ?`,
    ...binds,
    limit,
    start
  );
  return { tags: rows.map((r) => r.tag), total };
}

export async function getChannelTagsLike(
  env: Env,
  keyword: string,
  group = '',
  model = ''
): Promise<(string | null)[]> {
  const conds: string[] = ['tag IS NOT NULL AND tag != ""'];
  const binds: unknown[] = [];
  if (keyword) {
    conds.push('tag LIKE ?');
    binds.push(`%${keyword}%`);
  }
  if (group) {
    conds.push('"," || "group" || "," LIKE ?');
    binds.push(`%,${group},%`);
  }
  if (model) {
    conds.push('models LIKE ?');
    binds.push(`%${model}%`);
  }
  const rows = await all<{ tag: string }>(
    env,
    `SELECT DISTINCT tag FROM channels WHERE ${conds.join(' AND ')} ORDER BY tag`,
    ...binds
  );
  return rows.map((r) => r.tag);
}

export async function getChannelsByTag(
  env: Env,
  tag: string,
  group = '',
  status = -1,
  idSort = false,
  sortBy = '',
  sortOrder = ''
): Promise<ChannelRow[]> {
  const conds: string[] = ['tag = ?'];
  const binds: unknown[] = [tag];
  if (group) {
    conds.push('"," || "group" || "," LIKE ?');
    binds.push(`%,${group},%`);
  }
  if (status === 1 || status === 0) {
    conds.push(status === 1 ? 'status = 1' : 'status != 1');
  }
  const cols: Record<string, string> = {
    id: 'id',
    name: 'name',
    type: 'type',
    status: 'status',
    group: '"group"',
    created_time: 'created_time',
  };
  const col = cols[sortBy] || (idSort ? 'id' : 'priority');
  const order = sortOrder === 'asc' ? 'ASC' : 'DESC';
  return all<ChannelRow>(
    env,
    `SELECT * FROM channels WHERE ${conds.join(' AND ')} ORDER BY ${col} ${order}, id DESC`,
    ...binds
  );
}

export async function countChannelsGroupByType(
  env: Env,
  group = '',
  status = -1
): Promise<Record<number, number>> {
  const conds: string[] = ['1=1'];
  const binds: unknown[] = [];
  if (group) {
    conds.push('"," || "group" || "," LIKE ?');
    binds.push(`%,${group},%`);
  }
  if (status === 1 || status === 0) {
    conds.push(status === 1 ? 'status = 1' : 'status != 1');
  }
  const rows = await all<{ type: number; c: number }>(
    env,
    `SELECT type, COUNT(*) as c FROM channels WHERE ${conds.join(' AND ')} GROUP BY type`,
    ...binds
  );
  const out: Record<number, number> = {};
  for (const r of rows) out[r.type] = Number(r.c);
  return out;
}

export async function batchCreateChannels(env: Env, channels: ChannelRow[]): Promise<void> {
  for (const ch of channels) {
    await createChannel(env, ch);
  }
}

export async function batchDeleteChannels(env: Env, ids: number[]): Promise<number> {
  return deleteChannelBatch(env, ids);
}

export async function fixAbilities(env: Env): Promise<{ success: number; fails: number }> {
  const result = await abilityModel.fixAllAbilities(env);
  return { success: result.channels, fails: 0 };
}

/**
 * Port-spec name for updateChannelStatus. Enables / disables a channel and
 * rebuilds its ability rows so the picker reflects the new state.
 */
export async function updateStatus(
  env: Env,
  channelId: number,
  status: number
): Promise<boolean> {
  const r = await run(
    env,
    'UPDATE channels SET status = ? WHERE id = ?',
    status,
    channelId
  );
  if ((r.meta.changes || 0) > 0) {
    const ch = await getChannelById(env, channelId);
    if (ch) await abilityModel.rebuildAbilitiesForChannel(env, ch);
  }
  return (r.meta.changes || 0) > 0;
}
