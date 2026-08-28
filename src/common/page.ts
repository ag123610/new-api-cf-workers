import type { AppContext } from './response';

/** Mirrors Go common.PageInfo / GetPageQuery */
export interface PageInfo<T = unknown> {
  page: number;
  page_size: number;
  total: number;
  items: T;
}

export function getPageQuery(c: AppContext, defaultSize = 10, maxSize = 100): {
  page: number;
  pageSize: number;
  startIdx: number;
} {
  const p = Number(c.req.query('p') || c.req.query('page') || 1);
  const page = Number.isFinite(p) && p > 0 ? Math.floor(p) : 1;
  let pageSize = Number(c.req.query('page_size') || c.req.query('size') || defaultSize);
  if (!Number.isFinite(pageSize) || pageSize <= 0) pageSize = defaultSize;
  if (pageSize > maxSize) pageSize = maxSize;
  return { page, pageSize, startIdx: (page - 1) * pageSize };
}

export function pageResult<T>(
  page: number,
  pageSize: number,
  total: number,
  items: T
): PageInfo<T> {
  return { page, page_size: pageSize, total, items };
}
