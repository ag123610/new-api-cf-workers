/**
 * 短信验证码（sms2 / 智灵界兼容接口）
 *
 * 配置见项目旁 sms2/sms.txt：
 *   POST {SMS_API_BASE}/send.php
 *   body: api_key, api_secret, phone, template_code, template_params: { code }
 *
 * Secrets / env:
 *   SMS_API_KEY, SMS_API_SECRET  （必填）
 *   SMS_API_BASE                 默认 https://iajlz.terribly.cn/api
 *   SMS_TEMPLATE_CODE            默认 SMS_511520290（名称 gsorg_login，须用编号）
 *   SMS_SIGN_NAME                可选
 */
import type { Env } from '../types';

const DEFAULT_API_BASE = 'https://iajlz.terribly.cn/api';
/** 平台模板编号；sms2 示例里的 gsorg_login 是名称，发送须用编号 */
const DEFAULT_TEMPLATE = 'SMS_511520290';
const CODE_TTL_MS = 10 * 60 * 1000;
const COOLDOWN_MS = 60 * 1000;

function smsApiBase(env: Env): string {
  let base = String(env.SMS_API_BASE || DEFAULT_API_BASE)
    .trim()
    .replace(/\/+$/, '');
  if (base && !/\/api$/i.test(base)) base = `${base}/api`;
  return base || DEFAULT_API_BASE;
}

export function normalizePhone(phone: string): string | null {
  const p = String(phone || '')
    .trim()
    .replace(/[\s\-]/g, '');
  // 中国大陆 11 位：1[3-9] 开头
  if (!/^1[3-9]\d{9}$/.test(p)) return null;
  return p;
}

export function maskPhone(phone: string | null | undefined): string {
  if (!phone || phone.length < 7) return '';
  return `${phone.slice(0, 3)}****${phone.slice(-4)}`;
}

export function isSmsConfigured(env: Env): boolean {
  return !!(String(env.SMS_API_KEY || '').trim() && String(env.SMS_API_SECRET || '').trim());
}

/** 6 位数字验证码（Web Crypto） */
export function generateSmsCode(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1_000_000).padStart(6, '0');
}

/** 定长字符串比较，降低时序攻击风险 */
export function safeEqualStr(a: string, b: string): boolean {
  const x = String(a ?? '');
  const y = String(b ?? '');
  if (x.length !== y.length) return false;
  let out = 0;
  for (let i = 0; i < x.length; i++) out |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return out === 0;
}

export async function sendSmsCode(
  env: Env,
  phone: string,
  code: string
): Promise<{ ok: boolean; msg: string; log_id?: string }> {
  const apiKey = String(env.SMS_API_KEY || '').trim();
  const apiSecret = String(env.SMS_API_SECRET || '').trim();
  if (!apiKey || !apiSecret) {
    return { ok: false, msg: '短信服务未配置' };
  }

  const base = smsApiBase(env);
  const template = String(env.SMS_TEMPLATE_CODE || DEFAULT_TEMPLATE).trim() || DEFAULT_TEMPLATE;
  const payload: Record<string, unknown> = {
    api_key: apiKey,
    api_secret: apiSecret,
    phone,
    template_code: template,
    template_params: { code: String(code) },
  };
  if (env.SMS_SIGN_NAME) payload.sign_name = env.SMS_SIGN_NAME;

  try {
    const url = `${base}/send.php`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let data: {
      code?: number;
      msg?: string;
      message?: string;
      data?: {
        success_count?: number;
        fail_count?: number;
        biz_id?: string;
        details?: Array<{ status?: string; error?: string; log_id?: string }>;
      };
    };
    try {
      data = JSON.parse(text) as typeof data;
    } catch {
      return {
        ok: false,
        msg: `短信接口返回非 JSON (HTTP ${res.status}): ${text.slice(0, 120)}`,
      };
    }

    // 平台：顶层 code === 0 为成功
    if (Number(data.code) !== 0) {
      return {
        ok: false,
        msg: data.msg || data.message || `短信发送失败 (code=${data.code})`,
      };
    }

    const detail = data.data?.details?.[0];
    if (detail && detail.status && detail.status !== 'success') {
      return { ok: false, msg: detail.error || data.msg || '短信发送失败' };
    }
    if (
      data.data?.success_count != null &&
      Number(data.data.success_count) <= 0
    ) {
      return { ok: false, msg: data.msg || data.message || '短信发送失败' };
    }

    return {
      ok: true,
      msg: data.msg || data.message || '验证码已发送',
      log_id: detail?.log_id || data.data?.biz_id,
    };
  } catch (e) {
    return {
      ok: false,
      msg: '短信接口异常: ' + (e instanceof Error ? e.message : String(e)),
    };
  }
}

export { CODE_TTL_MS, COOLDOWN_MS, DEFAULT_TEMPLATE };
