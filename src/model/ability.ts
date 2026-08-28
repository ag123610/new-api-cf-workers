import type { Env, ChannelRow } from '../types';
import { all, run } from '../common/db';
import { ChannelStatusEnabled } from '../constant';

export interface AbilityRow {
  group: string;
  model: string;
  channel_id: number;
  enabled: number;
  priority: number;
  weight: number;
  tag: string | null;
}

export async function deleteAbilitiesForChannel(env: Env, channelId: number): Promise<void> {
  await run(env, 'DELETE FROM abilities WHERE channel_id = ?', channelId);
}

export async function rebuildAbilitiesForChannel(env: Env, ch: ChannelRow): Promise<void> {
  await deleteAbilitiesForChannel(env, ch.id);
  const enabled = ch.status === ChannelStatusEnabled ? 1 : 0;
  const groups = (ch.group || 'default')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const models = (ch.models || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!groups.length || !models.length) return;
  const stmts: D1PreparedStatement[] = [];
  for (const g of groups) {
    for (const m of models) {
      stmts.push(
        env.DB.prepare(
          `INSERT OR REPLACE INTO abilities ("group", model, channel_id, enabled, priority, weight, tag)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).bind(g, m, ch.id, enabled, ch.priority ?? 0, ch.weight ?? 0, ch.tag)
      );
    }
  }
  // D1 batch limit ~1000
  for (let i = 0; i < stmts.length; i += 200) {
    await env.DB.batch(stmts.slice(i, i + 200));
  }
}

export async function fixAllAbilities(env: Env): Promise<{ channels: number }> {
  const channels = await all<ChannelRow>(env, 'SELECT * FROM channels');
  for (const ch of channels) {
    await rebuildAbilitiesForChannel(env, ch);
  }
  return { channels: channels.length };
}

export async function getEnabledModels(env: Env): Promise<string[]> {
  const rows = await all<{ model: string }>(
    env,
    `SELECT DISTINCT a.model AS model FROM abilities a
     JOIN channels c ON c.id = a.channel_id
     WHERE a.enabled = 1 AND c.status = ?
     ORDER BY a.model`,
    ChannelStatusEnabled
  );
  return rows.map((r) => r.model);
}

/**
 * Enabled (group, model, channel type) triples, joined against live channels.
 *
 * The model plaza needs the channel type to work out which protocols a model
 * can be called through, and the group so a model shows under the right group
 * filter. Joining here also means an ability row left behind by a deleted
 * channel can never surface a model that cannot actually be served.
 */
export async function getEnabledModelAbilities(
  env: Env
): Promise<Array<{ group: string; model: string; channel_id: number; channel_type: number }>> {
  return all<{ group: string; model: string; channel_id: number; channel_type: number }>(
    env,
    `SELECT a."group" AS "group", a.model AS model, a.channel_id AS channel_id,
            c.type AS channel_type
     FROM abilities a
     JOIN channels c ON c.id = a.channel_id
     WHERE a.enabled = 1 AND c.status = ?
     ORDER BY a.model`,
    ChannelStatusEnabled
  );
}

export async function getGroupEnabledModels(env: Env, group: string): Promise<string[]> {
  const rows = await all<{ model: string }>(
    env,
    `SELECT DISTINCT a.model AS model FROM abilities a
     JOIN channels c ON c.id = a.channel_id
     WHERE a.enabled = 1 AND a."group" = ? AND c.status = ?
     ORDER BY a.model`,
    group,
    ChannelStatusEnabled
  );
  return rows.map((r) => r.model);
}

export async function getAllGroups(env: Env): Promise<string[]> {
  const rows = await all<{ group: string }>(
    env,
    'SELECT DISTINCT "group" as "group" FROM abilities ORDER BY "group"'
  );
  return rows.map((r) => r.group);
}

/**
 * Pick a channel for group+model: highest priority first, then weighted random
 * among the channels sharing that priority.
 *
 * One query, not two. Joining against channels serves two purposes: an ability
 * row whose channel is gone or disabled can never be picked (selecting an
 * ability at random and only THEN loading its channel meant a single stale row
 * made the relay answer 503 "no available channel" at random, even with a
 * healthy channel for that model), and the winning channel's columns come back
 * in the same round trip instead of costing a second D1 read on every relay
 * request. Abilities normally track channels (rebuildAbilitiesForChannel), but
 * they are separate tables and any direct DB edit desynchronises them.
 *
 * Returns every candidate, ordered so the caller can walk them: the weighted
 * winner first, then the rest of its priority tier, then lower tiers. A caller
 * retrying a failed upstream can therefore try the next channel without going
 * back to D1 (see relayRequest).
 */
export async function pickChannelCandidates(
  env: Env,
  group: string,
  model: string
): Promise<ChannelRow[]> {
  const rows = await all<ChannelRow & { ability_priority: number; ability_weight: number }>(
    env,
    `SELECT c.*, a.priority AS ability_priority, a.weight AS ability_weight
       FROM abilities a
       JOIN channels c ON c.id = a.channel_id
      WHERE a.enabled = 1 AND a."group" = ? AND a.model = ? AND c.status = ?`,
    group,
    model,
    ChannelStatusEnabled
  );
  if (!rows.length) return [];

  // Highest priority tier first; within a tier, order by a weighted draw so the
  // first element is the pick and the remainder is a usable fallback order.
  const tiers = [...new Set(rows.map((r) => r.ability_priority ?? 0))].sort((x, y) => y - x);
  const out: ChannelRow[] = [];
  for (const priority of tiers) {
    const tier = rows.filter((r) => (r.ability_priority ?? 0) === priority);
    while (tier.length) {
      const totalWeight = tier.reduce((s, r) => s + Math.max(r.ability_weight || 0, 1), 0);
      let roll = Math.random() * totalWeight;
      let idx = 0;
      for (let i = 0; i < tier.length; i++) {
        roll -= Math.max(tier[i]!.ability_weight || 0, 1);
        if (roll <= 0) {
          idx = i;
          break;
        }
      }
      out.push(tier.splice(idx, 1)[0]!);
    }
  }
  return out;
}

/** Single best channel for group+model. */
export async function pickChannelForModel(
  env: Env,
  group: string,
  model: string,
  retry = 0
): Promise<ChannelRow | null> {
  const candidates = await pickChannelCandidates(env, group, model);
  return candidates[Math.min(retry, Math.max(0, candidates.length - 1))] ?? null;
}

export async function getAbilityChannelIds(
  env: Env,
  group: string,
  model: string
): Promise<number[]> {
  const rows = await all<{ channel_id: number }>(
    env,
    `SELECT channel_id FROM abilities WHERE enabled = 1 AND "group" = ? AND model = ?`,
    group,
    model
  );
  return rows.map((r) => r.channel_id);
}

export interface AbilityWithChannel {
  group: string;
  model: string;
  channel_id: number;
  channel_type: number;
}

/** All enabled abilities joined with their channel type (used by pricing). */
export async function getAllEnableAbilityWithChannels(
  env: Env
): Promise<AbilityWithChannel[]> {
  return all<AbilityWithChannel>(
    env,
    `SELECT a."group" AS "group", a.model AS model, a.channel_id AS channel_id, c.type AS channel_type
     FROM abilities a
     JOIN channels c ON c.id = a.channel_id
     WHERE a.enabled = 1`
  );
}

/** Port-spec name for getGroupEnabledModels. */
export const getGroupModels = getGroupEnabledModels;
