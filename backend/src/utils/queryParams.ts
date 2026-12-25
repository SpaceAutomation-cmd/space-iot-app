/**
 * Safe handling of list-endpoint query parameters (audit P2-8).
 *
 * - escapeRegex: user text used inside a MongoDB $regex matches literally, so "Crew (" is a search
 *   for those characters instead of an invalid pattern (500) or a catastrophic one.
 * - queryText: a query value only when it is a plain string (Express parses `?a[$ne]=x` into an
 *   object and `?a=1&a=2` into an array, which must never reach a filter), trimmed and length-capped.
 * - pageParams: page / limit as positive integers, limit clamped to a maximum.
 */

/** Escape the characters that have a meaning in a regular expression. */
export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Longest free-text search accepted (longer input is cut). */
export const MAX_SEARCH_LENGTH = 100;

/** A query parameter as trimmed text, or undefined when absent, empty or not a plain string. */
export function queryText(value: unknown, maxLength = MAX_SEARCH_LENGTH): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().slice(0, maxLength);
  return text.length > 0 ? text : undefined;
}

/** Case-insensitive "contains" filter for user text (escaped). */
export const containsText = (text: string) => ({ $regex: escapeRegex(text), $options: 'i' });

/** Case-insensitive exact-match filter for user text (escaped). */
export const equalsText = (text: string) => ({ $regex: `^${escapeRegex(text)}$`, $options: 'i' });

/** Largest page any list endpoint returns. */
export const MAX_PAGE_LIMIT = 200;

/**
 * page (1-based) and limit from the query: positive integers, limit at most `maxLimit`. Missing or
 * invalid values fall back to page 1 and `defaultLimit`.
 */
export function pageParams(
  query: { page?: unknown; limit?: unknown },
  defaultLimit: number,
  maxLimit = MAX_PAGE_LIMIT,
): { page: number; limit: number; skip: number } {
  const int = (v: unknown): number | null => {
    const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : typeof v === 'number' ? v : NaN;
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  const page = int(query.page) ?? 1;
  const limit = Math.min(int(query.limit) ?? defaultLimit, maxLimit);
  return { page, limit, skip: (page - 1) * limit };
}

/**
 * Owner-scoped inventory lists (devices, network devices, TTN applications; audit L-06). The body
 * stays a plain array (every screen reads it that way); `?page=&limit=` page through it, at most
 * OWNER_LIST_MAX_LIMIT per page, and the response headers carry the totals:
 *   X-Total-Count, X-Page, X-Limit
 * Without parameters the first OWNER_LIST_MAX_LIMIT items are returned (larger than any fleet
 * today), so existing clients see no change.
 */
export const OWNER_LIST_MAX_LIMIT = 1000;

export function ownerListParams(query: { page?: unknown; limit?: unknown }): { page: number; limit: number; skip: number } {
  return pageParams(query, OWNER_LIST_MAX_LIMIT, OWNER_LIST_MAX_LIMIT);
}

export function setListHeaders(
  res: { setHeader(name: string, value: string): unknown },
  total: number, page: number, limit: number,
): void {
  res.setHeader('X-Total-Count', String(total));
  res.setHeader('X-Page', String(page));
  res.setHeader('X-Limit', String(limit));
}
