/**
 * Security helpers: origin allowlist, SSRF guards, rate limit, constant-time compare.
 */

import type { Env } from '../types';

/** Constant-time string equality (UTF-8 bytes). */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.length !== y.length) {
    // still walk to reduce length-leak timing slightly
    let acc = x.length ^ y.length;
    for (let i = 0; i < x.length; i++) acc |= x[i]! ^ (y[i % y.length] ?? 0);
    return acc === 0 && x.length === y.length;
  }
  let out = 0;
  for (let i = 0; i < x.length; i++) out |= x[i]! ^ y[i]!;
  return out === 0;
}

/** Allowed browser origins for credentialed CORS. */
export function allowedOrigins(env: Env, requestUrl: string): string[] {
  const out = new Set<string>();
  try {
    const self = new URL(requestUrl);
    out.add(self.origin);
  } catch {
    /* */
  }
  const server = (env.SERVER_ADDRESS || '').trim();
  if (server) {
    try {
      out.add(new URL(server).origin);
    } catch {
      /* */
    }
  }
  // wrangler / local
  out.add('http://127.0.0.1:8787');
  out.add('http://localhost:8787');
  out.add('http://127.0.0.1:7761');
  out.add('http://localhost:7761');

  const extra = (env.CORS_ORIGINS || '').trim();
  if (extra) {
    for (const part of extra.split(/[\s,]+/)) {
      if (!part) continue;
      try {
        out.add(new URL(part).origin);
      } catch {
        /* ignore bad entries */
      }
    }
  }
  return [...out];
}

export function isOriginAllowed(env: Env, requestUrl: string, origin: string | undefined): boolean {
  if (!origin) return true; // same-origin / non-browser
  const list = allowedOrigins(env, requestUrl);
  return list.includes(origin);
}

/**
 * Block SSRF to private/link-local/metadata endpoints for channel base_url.
 * Allows only http(s) with public hostnames (or explicitly configured hosts).
 *
 * `allowPrivate` exists solely so the local e2e suite can point a channel at a
 * fake upstream on 127.0.0.1. It is driven by ALLOW_PRIVATE_UPSTREAM, which is
 * set only in .dev.vars and must never be set on a deployed Worker: it disables
 * the guard that stops a channel from being aimed at internal infrastructure.
 * (On Cloudflare it would be pointless anyway — a Worker cannot route to
 * private address space.)
 */
export function assertSafeOutboundUrl(
  raw: string,
  opts?: { allowPrivate?: boolean }
): { ok: true; url: URL } | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: '无效的上游 URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: '上游 URL 仅允许 http/https' };
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  // Block credentials in URL
  if (u.username || u.password) {
    return { ok: false, error: '上游 URL 不允许内嵌账号密码' };
  }

  if (opts?.allowPrivate) return { ok: true, url: u };

  // localhost / loopback
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local')
  ) {
    return { ok: false, error: '禁止访问本地/内网地址（SSRF 防护）' };
  }

  // IPv4 private / link-local / metadata
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if ([a, b, Number(ipv4[3]), Number(ipv4[4])].some((n) => n > 255)) {
      return { ok: false, error: '无效 IP' };
    }
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) || // link-local / cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      a >= 224 // multicast / reserved
    ) {
      return { ok: false, error: '禁止访问内网/保留 IP（SSRF 防护）' };
    }
  }

  // IPv6 unique local / link-local
  if (host.includes(':')) {
    if (
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe80') ||
      host === '::1'
    ) {
      return { ok: false, error: '禁止访问内网 IPv6（SSRF 防护）' };
    }
  }

  // cloud metadata hostnames
  if (
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host.endsWith('.internal')
  ) {
    return { ok: false, error: '禁止访问元数据/内网主机名' };
  }

  return { ok: true, url: u };
}

/**
 * Env-aware wrapper around assertSafeOutboundUrl. Only a local dev session with
 * ALLOW_PRIVATE_UPSTREAM=1 in .dev.vars may target private addresses.
 */
export function assertSafeOutboundUrlForEnv(
  env: Env,
  raw: string
): { ok: true; url: URL } | { ok: false; error: string } {
  const flag = (env.ALLOW_PRIVATE_UPSTREAM || '').trim();
  const allowPrivate = flag === '1' || flag.toLowerCase() === 'true';
  return assertSafeOutboundUrl(raw, { allowPrivate });
}

/**
 * Simple sliding-window rate limit via KV.
 *
 * Fails CLOSED on a KV error. That matters on the Free plan: KV allows 1,000
 * writes/day, and each call spends one. Failing open would mean an attacker
 * could burn the daily write quota with a few hundred requests and then have
 * the brute-force protection silently disabled for the rest of the day. With
 * fail-closed, exhausting the quota locks the endpoint instead of opening it.
 *
 * @returns null if allowed, or retry-after seconds if blocked
 */
export async function rateLimit(
  env: Env,
  key: string,
  limit: number,
  windowSec: number
): Promise<number | null> {
  if (!env.KV) return null;
  const k = `rl:${key}`;
  try {
    const raw = await env.KV.get(k);
    const now = Math.floor(Date.now() / 1000);
    let data: { n: number; start: number } = { n: 0, start: now };
    if (raw) {
      try {
        data = JSON.parse(raw) as { n: number; start: number };
      } catch {
        data = { n: 0, start: now };
      }
    }
    if (now - data.start >= windowSec) {
      data = { n: 0, start: now };
    }
    data.n += 1;
    const ttl = Math.max(windowSec - (now - data.start), 1);
    await env.KV.put(k, JSON.stringify(data), { expirationTtl: Math.max(ttl, windowSec) });
    if (data.n > limit) {
      return Math.max(1, windowSec - (now - data.start));
    }
    return null;
  } catch {
    // Fail closed: a KV error (most likely the daily write quota) must not
    // disable the limiter. Report the full window as the retry-after.
    return windowSec;
  }
}

export function clientIpFromRequest(c: {
  req: { header: (n: string) => string | undefined };
}): string {
  return (
    c.req.header('CF-Connecting-IP') ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    c.req.header('X-Real-IP') ||
    'unknown'
  );
}
