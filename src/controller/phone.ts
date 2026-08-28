/**
 * 手机号绑定：发码 / 验码
 * 对齐 sms2 + AIBridge 流程；兑换码等场景可要求先绑定。
 */
import type { AppContext } from '../common/response';
import { ok, fail, unauthorized } from '../common/response';
import { first, run } from '../common/db';
import {
  normalizePhone,
  maskPhone,
  generateSmsCode,
  sendSmsCode,
  safeEqualStr,
  isSmsConfigured,
  CODE_TTL_MS,
  COOLDOWN_MS,
} from '../service/sms';
import * as userModel from '../model/user';
import { rateLimit, clientIpFromRequest } from '../common/security';

function clientIp(c: AppContext): string {
  return (
    c.req.header('CF-Connecting-IP') ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    ''
  );
}

/** 可选 Turnstile：配置了 TURNSTILE_SECRET 时校验 */
async function verifyTurnstileIfConfigured(
  c: AppContext,
  token: string
): Promise<{ ok: true } | { ok: false; message: string; status: number }> {
  const secret = String(c.env.TURNSTILE_SECRET || '').trim();
  if (!secret) return { ok: true };
  if (!token) {
    return { ok: false, message: '请先完成人机验证', status: 400 };
  }
  try {
    const form = new URLSearchParams();
    form.set('secret', secret);
    form.set('response', token);
    const ip = clientIp(c);
    if (ip) form.set('remoteip', ip);
    const vr = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const vj = (await vr.json()) as { success?: boolean };
    if (!vj.success) {
      return { ok: false, message: '人机验证失败，请重试', status: 400 };
    }
    return { ok: true };
  } catch {
    return { ok: false, message: '人机验证服务异常', status: 502 };
  }
}

/**
 * POST /api/phone/send-code
 * body: { phone, turnstile_token? }
 */
export async function sendPhoneCode(c: AppContext) {
  const userId = c.get('userId');
  if (!userId) return unauthorized(c);

  if (!isSmsConfigured(c.env)) {
    return fail(c, '短信服务未配置');
  }

  // IP-level SMS rate limit (in addition to 60s per phone)
  const waitSms = await rateLimit(
    c.env,
    `sms:ip:${clientIpFromRequest(c)}`,
    10,
    3600
  );
  if (waitSms != null) {
    return fail(c, `发送过于频繁，请 ${waitSms} 秒后再试`, 429);
  }

  let body: { phone?: string; turnstile_token?: string; captcha_token?: string };
  try {
    body = await c.req.json();
  } catch {
    return fail(c, '参数错误');
  }

  const phone = normalizePhone(String(body.phone || ''));
  if (!phone) return fail(c, '请输入正确的中国大陆手机号');

  const ts = await verifyTurnstileIfConfigured(
    c,
    String(body.turnstile_token || body.captcha_token || '')
  );
  if (!ts.ok) return fail(c, ts.message, ts.status);

  const full = await userModel.getUserById(c.env, userId);
  if (!full) return fail(c, '用户不存在');
  if (full.phone) {
    return fail(c, '本账号已绑定手机号，每个账号只能绑定一个');
  }

  const taken = await first<{ id: number }>(
    c.env,
    `SELECT id FROM users WHERE phone = ? AND id != ? AND deleted_at IS NULL`,
    phone,
    userId
  );
  if (taken) return fail(c, '该手机号已绑定其他账号');

  // 冷却 60s（同号或同用户 bind 用途）
  const recent = await first<{ created_at: string }>(
    c.env,
    `SELECT created_at FROM sms_codes
     WHERE (phone = ? OR user_id = ?) AND purpose = 'bind'
     ORDER BY id DESC LIMIT 1`,
    phone,
    userId
  );
  if (recent?.created_at) {
    const t = Date.parse(recent.created_at.includes('T')
      ? recent.created_at
      : recent.created_at.replace(' ', 'T') + 'Z');
    if (!Number.isNaN(t) && Date.now() - t < COOLDOWN_MS) {
      const wait = Math.ceil((COOLDOWN_MS - (Date.now() - t)) / 1000);
      return c.json(
        {
          success: false,
          message: `发送太频繁，请 ${wait} 秒后再试`,
          cooldown: wait,
        },
        429
      );
    }
  }

  const code = generateSmsCode();
  const expires = new Date(Date.now() + CODE_TTL_MS).toISOString();
  await run(
    c.env,
    `INSERT INTO sms_codes (user_id, phone, code, purpose, expires_at)
     VALUES (?, ?, ?, 'bind', ?)`,
    userId,
    phone,
    code,
    expires
  );

  const send = await sendSmsCode(c.env, phone, code);
  if (!send.ok) {
    await run(
      c.env,
      `DELETE FROM sms_codes WHERE phone = ? AND purpose = 'bind' AND code = ? AND user_id = ?`,
      phone,
      code,
      userId
    );
    return fail(c, send.msg, 502);
  }

  return ok(
    c,
    {
      phone_hint: maskPhone(phone),
      cooldown: 60,
      retry_after: 60,
    },
    '验证码已发送，请查收短信'
  );
}

/**
 * POST /api/phone/bind
 * body: { phone, code }
 */
export async function bindPhone(c: AppContext) {
  const userId = c.get('userId');
  if (!userId) return unauthorized(c);

  let body: { phone?: string; code?: string };
  try {
    body = await c.req.json();
  } catch {
    return fail(c, '参数错误');
  }

  const phone = normalizePhone(String(body.phone || ''));
  const code = String(body.code || '').trim();
  if (!phone || !code) return fail(c, '请填写手机号与验证码');
  if (!/^\d{6}$/.test(code)) return fail(c, '验证码错误或已过期');

  const full = await userModel.getUserById(c.env, userId);
  if (!full) return fail(c, '用户不存在');
  if (full.phone) return fail(c, '本账号已绑定手机号');

  const taken = await first<{ id: number }>(
    c.env,
    `SELECT id FROM users WHERE phone = ? AND id != ? AND deleted_at IS NULL`,
    phone,
    userId
  );
  if (taken) return fail(c, '该手机号已绑定其他账号');

  const nowIso = new Date().toISOString();
  const row = await first<{ id: number; code: string; expires_at: string }>(
    c.env,
    `SELECT id, code, expires_at FROM sms_codes
     WHERE phone = ? AND purpose = 'bind' AND user_id = ? AND used = 0 AND expires_at > ?
     ORDER BY id DESC LIMIT 1`,
    phone,
    userId,
    nowIso
  );

  if (!row || !safeEqualStr(row.code, code)) {
    return fail(c, '验证码错误或已过期');
  }

  const marked = await run(
    c.env,
    `UPDATE sms_codes SET used = 1 WHERE id = ? AND used = 0`,
    row.id
  );
  if (!(marked.meta.changes || 0)) {
    return fail(c, '验证码错误或已过期');
  }

  await userModel.updateUserFields(c.env, userId, { phone });
  await run(
    c.env,
    `DELETE FROM sms_codes WHERE phone = ? AND purpose = 'bind' AND id != ?`,
    phone,
    row.id
  );

  return ok(
    c,
    {
      phone_bound: true,
      phone_masked: maskPhone(phone),
    },
    '手机号绑定成功'
  );
}

/**
 * GET /api/phone/status
 */
export async function phoneStatus(c: AppContext) {
  const userId = c.get('userId');
  if (!userId) return unauthorized(c);
  const full = await userModel.getUserById(c.env, userId);
  if (!full) return fail(c, '用户不存在');
  return ok(c, {
    sms_configured: isSmsConfigured(c.env),
    phone_bound: !!(full.phone && full.phone.length >= 11),
    phone_masked: maskPhone(full.phone),
  });
}
