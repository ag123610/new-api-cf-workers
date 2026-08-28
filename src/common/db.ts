import type { Env } from '../types';

export function db(env: Env): D1Database {
  return env.DB;
}

export async function all<T>(
  env: Env,
  sql: string,
  ...binds: unknown[]
): Promise<T[]> {
  const stmt = env.DB.prepare(sql);
  const { results } = await (binds.length ? stmt.bind(...binds) : stmt).all<T>();
  return (results || []) as T[];
}

export async function first<T>(
  env: Env,
  sql: string,
  ...binds: unknown[]
): Promise<T | null> {
  const stmt = env.DB.prepare(sql);
  const row = await (binds.length ? stmt.bind(...binds) : stmt).first<T>();
  return row ?? null;
}

export async function run(
  env: Env,
  sql: string,
  ...binds: unknown[]
): Promise<D1Result> {
  const stmt = env.DB.prepare(sql);
  return (binds.length ? stmt.bind(...binds) : stmt).run();
}

export async function count(
  env: Env,
  sql: string,
  ...binds: unknown[]
): Promise<number> {
  const row = await first<{ c: number }>(env, sql, ...binds);
  return Number(row?.c || 0);
}

// ---------------------------------------------------------------------------
// Spec-compatible aliases (new-api-js port model layer)
// ---------------------------------------------------------------------------

/** Alias for db() — get the D1 binding from env. */
export const getDB = db;

/** Base error for data-layer failures. */
export class DbError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DbError';
  }
}

/** Thrown when a requested row does not exist. */
export class NotFoundError extends DbError {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

/** Thrown when an operation conflicts with existing data (unique key, invalid state). */
export class ConflictError extends DbError {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

/** Unix timestamp in seconds — every table in this project stores seconds. */
export function now(): number {
  return Math.floor(Date.now() / 1000);
}

/** Alias for run(). */
export const runQuery = run;
/** Alias for all(). */
export const allQuery = all;
/** Alias for first(). */
export const firstQuery = first;

/** Normalize a user-supplied term into a SQL LIKE pattern. */
export function toSqlLike(term: string): string {
  return `%${term}%`;
}

export interface PageResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** Compute pagination bounds. page is 1-based; pageSize is capped at 100. */
export function getPage(
  page?: number,
  pageSize?: number
): { page: number; pageSize: number; offset: number } {
  const p = Math.max(1, Math.floor(page ?? 1));
  const ps = Math.min(100, Math.max(1, Math.floor(pageSize ?? 10)));
  return { page: p, pageSize: ps, offset: (p - 1) * ps };
}

/** Detect D1 UNIQUE constraint violations so callers can map them to ConflictError. */
export function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('UNIQUE constraint failed');
}

/** Map an unknown DB error to a domain error, preserving ConflictError on unique violations. */
export function mapD1Error(err: unknown, conflictMessage: string): DbError {
  if (err instanceof DbError) return err;
  if (isUniqueConstraintError(err)) return new ConflictError(conflictMessage);
  if (err instanceof Error) return new DbError(err.message);
  return new DbError(String(err));
}
