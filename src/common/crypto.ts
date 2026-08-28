/**
 * Password hashing for Workers — Web Crypto PBKDF2 (no native bcrypt).
 * Format: pbkdf2$iterations$saltHex$hashHex
 *
 * Iteration count is tuned for the Workers Free plan, which allows 10ms CPU per
 * request. Measured in workerd: 100k iters = 44ms (over budget), 15k = 7ms,
 * 10k = 4ms. We use 10k to leave headroom for the surrounding request work.
 * Verification reads the iteration count out of the stored hash, so existing
 * 100k hashes keep validating — but they cost 44ms, so old hashes are silently
 * re-hashed at the current cost on next successful login (see needsRehash).
 * Override with the PBKDF2_ITERATIONS var if you move to a paid plan.
 */

const DEFAULT_ITERATIONS = 10_000;
const MIN_ITERATIONS = 10_000;
const MAX_ITERATIONS = 2_000_000;

function resolveIterations(configured?: string | number): number {
  const n = Number(configured);
  if (!Number.isFinite(n) || n < MIN_ITERATIONS || n > MAX_ITERATIONS) {
    return DEFAULT_ITERATIONS;
  }
  return Math.floor(n);
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  return crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    key,
    256
  );
}

export async function password2Hash(
  password: string,
  iterationsOverride?: string | number
): Promise<string> {
  const iterations = resolveIterations(iterationsOverride);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, iterations);
  return `pbkdf2$${iterations}$${toHex(salt)}$${toHex(hash)}`;
}

/**
 * True when a stored hash costs more CPU than the current setting, i.e. it was
 * written by an older build. Callers re-hash on successful login so nobody is
 * stuck paying 44ms of CPU per sign-in on the Free plan.
 */
export function needsRehash(stored: string, iterationsOverride?: string | number): boolean {
  if (!stored.startsWith('pbkdf2$')) return true;
  const parts = stored.split('$');
  if (parts.length !== 4) return true;
  const current = resolveIterations(iterationsOverride);
  const used = Number(parts[1]);
  return !Number.isFinite(used) || used > current;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) {
    out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return out === 0;
}

export async function validatePasswordAndHash(
  password: string,
  stored: string
): Promise<boolean> {
  if (!password || !stored) return false;
  // New format
  if (stored.startsWith('pbkdf2$')) {
    const parts = stored.split('$');
    if (parts.length !== 4) return false;
    const iterations = Number(parts[1]);
    if (!Number.isFinite(iterations) || iterations < 10_000 || iterations > 2_000_000) {
      return false;
    }
    const salt = fromHex(parts[2]!);
    const expected = parts[3]!;
    const hash = toHex(await pbkdf2(password, salt, iterations));
    return timingSafeEqualHex(hash, expected);
  }
  // Legacy bcryptjs hashes (if any) — reject or try dynamic import
  if (stored.startsWith('$2a$') || stored.startsWith('$2b$') || stored.startsWith('$2y$')) {
    try {
      const bcrypt = await import('bcryptjs');
      return bcrypt.compare(password, stored);
    } catch {
      return false;
    }
  }
  return false;
}

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return toHex(hash);
}

export function randomString(length = 32): string {
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
}

export function randomHex(bytes = 16): string {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/**
 * A relay token's stored secret — WITHOUT the `sk-` prefix.
 *
 * The bundled dashboard is the Go build's frontend, and the Go build stores the
 * bare secret: every place the UI shows or copies a key it prepends the prefix
 * itself (`` `sk-${key}` ``, nine call sites across the bundle). Generating the
 * key with a prefix here produced `sk-sk-...` in the UI, so every key the
 * operator copied was rejected with "Invalid API key" — the key was right, the
 * displayed value was not.
 *
 * getTokenByKey tolerates either form on the way in, so keys issued before this
 * change keep working.
 */
export function generateTokenKey(): string {
  return randomString(48);
}
