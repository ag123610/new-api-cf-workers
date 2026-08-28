/**
 * Client IP extraction and IP/CIDR matching for token IP allow-lists.
 *
 * The Go build calls net.ParseCIDR / net.IP.Equal for this. Workers have no
 * node:net, so the matching is done here by hand — for IPv4 and IPv6 both,
 * because a half-supported allow-list is worse than none: an entry this code
 * cannot parse never matches, which does not loosen the restriction, it locks
 * the token out of every address the operator meant to permit.
 */
import type { AppContext } from './response';

export function getClientIp(c: AppContext): string {
  const cf = c.req.header('CF-Connecting-IP');
  if (cf) return cf.split(',')[0]!.trim();
  const xff = c.req.header('X-Forwarded-For');
  if (xff) return xff.split(',')[0]!.trim();
  const realIp = c.req.header('X-Real-IP');
  if (realIp) return realIp.split(',')[0]!.trim();
  return 'unknown';
}

/** Parse an IPv4 dotted-quad into its four bytes, or null if malformed. */
function parseIpv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    // Leading zeros are rejected: "010" is octal in some resolvers and decimal
    // in others, so treating it as either would make the rule ambiguous.
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/**
 * Parse an address into its bytes: 4 for IPv4, 16 for IPv6.
 *
 * An IPv4-mapped IPv6 address (`::ffff:1.2.3.4`) comes back as its 16 bytes;
 * see toComparable for how it is reconciled with the plain IPv4 form, which is
 * what Cloudflare actually puts in CF-Connecting-IP.
 */
function parseIp(ip: string): number[] | null {
  const addr = ip.trim();
  if (!addr) return null;
  if (!addr.includes(':')) return parseIpv4(addr);

  // IPv6, optionally ending in dotted-quad notation.
  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const expand = (segment: string): number[] | null => {
    if (!segment) return [];
    const groups: number[] = [];
    const pieces = segment.split(':');
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      if (piece.includes('.')) {
        // Only legal as the final element, where it stands for two groups.
        if (i !== pieces.length - 1) return null;
        const v4 = parseIpv4(piece);
        if (!v4) return null;
        groups.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
      groups.push(parseInt(piece, 16));
    }
    return groups;
  };

  const head = expand(halves[0] ?? '');
  const tail = halves.length === 2 ? expand(halves[1] ?? '') : [];
  if (head === null || tail === null) return null;

  let groups: number[];
  if (halves.length === 2) {
    const gap = 8 - head.length - tail.length;
    if (gap < 1) return null; // "::" must stand for at least one zero group
    groups = [...head, ...new Array<number>(gap).fill(0), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;

  const bytes: number[] = [];
  for (const g of groups) bytes.push(g >> 8, g & 0xff);
  return bytes;
}

const V4_MAPPED_PREFIX = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff];

/**
 * Reduce an IPv4-mapped IPv6 address to its 4 bytes.
 *
 * Cloudflare reports an IPv4 client as a dotted quad, but an allow-list entry
 * may have been written in either form; net.IP.Equal treats them as the same
 * address, so this does too.
 */
function toComparable(bytes: number[]): number[] {
  if (bytes.length === 16 && V4_MAPPED_PREFIX.every((b, i) => bytes[i] === b)) {
    return bytes.slice(12);
  }
  return bytes;
}

/** Do two byte arrays agree on their first `bits` bits? */
function prefixEquals(a: number[], b: number[], bits: number): boolean {
  const fullBytes = bits >> 3;
  for (let i = 0; i < fullBytes; i++) {
    if (a[i] !== b[i]) return false;
  }
  const rest = bits & 7;
  if (rest === 0) return true;
  const mask = (0xff << (8 - rest)) & 0xff;
  return ((a[fullBytes] ?? 0) & mask) === ((b[fullBytes] ?? 0) & mask);
}

/**
 * Does `ip` match one allow-list entry — a plain address or a CIDR block?
 *
 * An entry that cannot be parsed matches nothing, so a typo denies rather than
 * silently admitting everyone. Comparing an IPv4 address against an IPv6 rule
 * (or the reverse) is likewise no match: different families cannot overlap.
 */
export function ipMatches(ip: string, entry: string): boolean {
  const rule = entry.trim();
  if (!rule) return false;

  const slash = rule.lastIndexOf('/');
  const addrPart = slash >= 0 ? rule.slice(0, slash) : rule;
  const bitsPart = slash >= 0 ? rule.slice(slash + 1) : '';

  const target = parseIp(ip);
  const network = parseIp(addrPart);
  if (!target || !network) return false;

  const a = toComparable(target);
  const b = toComparable(network);
  if (a.length !== b.length) return false;

  if (slash < 0) {
    return a.every((byte, i) => byte === b[i]);
  }
  if (!/^\d{1,3}$/.test(bitsPart)) return false;
  const bits = Number(bitsPart);
  // The prefix is validated against the family the RULE was written in, so
  // `10.0.0.0/8` cannot be reinterpreted as a /8 of a v4-mapped v6 address.
  const maxBits = network.length * 8;
  if (bits > maxBits) return false;
  // A v4-mapped rule with a v6-length prefix has already been shortened to 4
  // bytes, so shift the prefix by the 96 bits that were dropped.
  const effectiveBits = network.length === 16 && b.length === 4 ? Math.max(0, bits - 96) : bits;
  return prefixEquals(a, b, effectiveBits);
}
