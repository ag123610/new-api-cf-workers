import type { AppContext } from '../common/response';
import { ok } from '../common/response';
import type { Context } from 'hono';
import type { Env } from '../types';

/**
 * Shared helpers for dashboard controllers.
 *
 * Pagination follows the original Go `common.GetPageQuery` behaviour:
 *   - `p`            page number, 1-based (default 1)
 *   - `page_size`    (also accepted: `ps`, `size`) page size (default 10, max 100)
 *
 * List endpoints reply with the Go `PageInfo` shape under `data`:
 *   `{ success, message: String(total), data: { items, total, page, page_size } }`
 * The `message` field carries the total count for compatibility with older
 * frontends that read `parseInt(message)`.
 */

/** Service cookie helpers take `Context<{ Bindings: Env }>`; adapt the app context. */
export type CookieCtx = Context<{ Bindings: Env }>;
export function asCookieCtx(c: AppContext): CookieCtx {
  return c as unknown as CookieCtx;
}

export interface PageQuery {
  page: number;
  pageSize: number;
  startIdx: number;
  page_size: number;
}

export function getPageQuery(c: AppContext): PageQuery {
  const rawPage = Number(c.req.query('p'));
  const rawPageSize = Number(
    c.req.query('page_size') ?? c.req.query('ps') ?? c.req.query('size')
  );
  let page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
  let pageSize =
    Number.isFinite(rawPageSize) && rawPageSize > 0 ? Math.floor(rawPageSize) : 10;
  if (pageSize > 100) pageSize = 100;
  return { page, pageSize, startIdx: (page - 1) * pageSize, page_size: pageSize };
}

export function okPage(
  c: AppContext,
  items: unknown,
  total: number,
  page: number,
  pageSize: number
) {
  return ok(c, { items, total, page, page_size: pageSize }, String(total));
}

export function getClientIp(c: AppContext): string {
  return (
    c.req.header('CF-Connecting-IP')?.trim() ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    c.req.header('X-Real-IP')?.trim() ||
    'unknown'
  );
}

export function boolToString(b: boolean): string {
  return b ? 'true' : 'false';
}

export function safeJsonParse<T = any>(raw: string | null | undefined, fallback: T): T {
  if (raw == null || raw === '') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseGroupRatio(opts: Record<string, string>): Record<string, number> {
  const parsed = safeJsonParse<Record<string, number>>(opts.GroupRatio, {});
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed;
  }
  return { default: 1 };
}

export function getUserUsableGroups(
  opts: Record<string, string>,
  userGroup: string
): Record<string, string> {
  const groups = safeJsonParse<Record<string, string>>(opts.UserUsableGroups, {});
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) {
    return { default: '默认分组' };
  }
  if (userGroup && !(userGroup in groups)) {
    groups[userGroup] = '用户分组';
  }
  return groups;
}

export function isUserSelectableGroup(
  opts: Record<string, string>,
  userGroup: string,
  groupName: string
): boolean {
  if (!groupName || groupName === 'auto') return false;
  const usable = getUserUsableGroups(opts, userGroup);
  const ratios = parseGroupRatio(opts);
  return groupName in usable && groupName in ratios;
}

export function getUserAutoGroup(
  opts: Record<string, string>,
  userGroup: string
): string[] {
  const autoGroups = safeJsonParse<string[]>(opts.AutoGroups, ['default']);
  const out: string[] = [];
  for (const group of Array.isArray(autoGroups) ? autoGroups : []) {
    if (isUserSelectableGroup(opts, userGroup, group) && !out.includes(group)) {
      out.push(group);
    }
  }
  return out;
}

export function getMaxTokenAutoGroups(opts: Record<string, string>): number {
  const v = Number(opts.MaxTokenAutoGroups);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 5;
}

export function maskTokenKey(key: string | null | undefined): string {
  if (!key) return '';
  if (key.length <= 4) return '*'.repeat(key.length);
  if (key.length <= 8) return key.slice(0, 2) + '****' + key.slice(-2);
  return key.slice(0, 4) + '**********' + key.slice(-4);
}

export function normalizeEmail(email: string): string {
  return (email || '').trim().toLowerCase();
}

export function safeNumber(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}
