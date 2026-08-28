import * as jose from 'jose';
import { ACCESS_TOKEN_TTL } from '../constant';

export interface AccessClaims {
  sub: number;
  sid: string;
  role: number;
  username: string;
  group: string;
  av: number; // user auth version
  sv: number; // session version
}

function secretKey(secret: string) {
  return new TextEncoder().encode(secret);
}

export async function signAccessToken(
  sessionSecret: string,
  claims: AccessClaims,
  ttlSeconds = ACCESS_TOKEN_TTL
): Promise<{ token: string; expiresAt: number }> {
  const sec = String(sessionSecret || '').trim();
  if (!sec || sec.length < 16) {
    throw new Error('SESSION_SECRET is missing or too short (min 16 chars)');
  }
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  const token = await new jose.SignJWT({
    sid: claims.sid,
    role: claims.role,
    username: claims.username,
    group: claims.group,
    av: claims.av,
    sv: claims.sv,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(String(claims.sub))
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(secretKey(sec));
  return { token, expiresAt };
}

export async function verifyAccessToken(
  sessionSecret: string,
  token: string
): Promise<AccessClaims | null> {
  const sec = String(sessionSecret || '').trim();
  if (!sec || sec.length < 16) return null;
  try {
    const { payload } = await jose.jwtVerify(token, secretKey(sec), {
      algorithms: ['HS256'],
    });
    const sub = Number(payload.sub);
    if (!Number.isFinite(sub) || sub <= 0) return null;
    return {
      sub,
      sid: String(payload.sid || ''),
      role: Number(payload.role || 0),
      username: String(payload.username || ''),
      group: String(payload.group || 'default'),
      av: Number(payload.av || 0),
      sv: Number(payload.sv || 0),
    };
  } catch {
    return null;
  }
}
