import type { Env } from '../types';
import { all, first, run } from '../common/db';
import { getOption, setOption } from '../common/options';

/** All rows from the options table as a plain key -> value map. */
export async function getAllOptions(env: Env): Promise<Record<string, string>> {
  const rows = await all<{ key: string; value: string }>(
    env,
    'SELECT key, value FROM options'
  );
  const map: Record<string, string> = {};
  for (const row of rows) {
    if (row.key) map[row.key] = row.value ?? '';
  }
  return map;
}

/** Read a single option value (falls back to in-memory defaults). */
export async function getOptionValue(env: Env, key: string): Promise<string> {
  return getOption(env, key);
}

/**
 * Upsert a single option. Delegates to the shared options module so the
 * in-request cache is invalidated.
 */
export async function updateOption(env: Env, key: string, value: string): Promise<void> {
  await setOption(env, key, value);
}

/** Remove an option; returns false when it did not exist. */
export async function deleteOption(env: Env, key: string): Promise<boolean> {
  const result = await run(env, 'DELETE FROM options WHERE key = ?', key);
  return result.meta.changes > 0;
}

/** Convenience for reading a numeric option with a fallback. */
export async function getNumberOption(env: Env, key: string, fallback = 0): Promise<number> {
  const value = await getOptionValue(env, key);
  const parsed = Number(value);
  return Number.isFinite(parsed) && value !== '' ? parsed : fallback;
}

/** Check whether a boolean-ish option is truthy. */
export async function getBooleanOption(env: Env, key: string, fallback = false): Promise<boolean> {
  const value = await getOptionValue(env, key);
  if (value === '' || value == null) return fallback;
  return value === 'true' || value === '1';
}

/** Read the single `setups` row if it exists. */
export async function getSetupRow(env: Env): Promise<{ id: number; version: string; initialized_at: number } | null> {
  return first<{ id: number; version: string; initialized_at: number }>(
    env,
    'SELECT id, version, initialized_at FROM setups LIMIT 1'
  );
}
