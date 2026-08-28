import type { AppContext } from '../common/response';
import { ok, fail, unauthorized, safeErrorMessage } from '../common/response';
import { getPageQuery, pageResult } from '../common/page';
import { loadOptions, parseBool } from '../common/options';
import { randomString } from '../common/crypto';
import * as userModel from '../model/user';
import * as abilityModel from '../model/ability';
import * as logModel from '../model/log';
import * as authService from '../service/auth';
import {
  RoleAdminUser,
  RoleCommonUser,
  RoleRootUser,
  UserStatusEnabled,
  UserStatusDisabled,
} from '../constant';
import { first } from '../common/db';
import { rateLimit, clientIpFromRequest } from '../common/security';

function clientIp(c: AppContext): string {
  return clientIpFromRequest(c);
}

function setNoStore(c: AppContext) {
  c.header('Cache-Control', 'no-store');
}

export async function login(c: AppContext) {
  const opts = await loadOptions(c.env);
  if (!parseBool(opts.PasswordLoginEnabled, true)) {
    return fail(c, '管理员关闭了密码登录');
  }
  const body = await c.req.json<{ username?: string; password?: string }>();
  const username = (body.username || '').trim();
  const password = body.password || '';
  if (!username || !password) return fail(c, '参数错误');

  // Rate limit: 20 attempts / 15 min per IP; 10 / 15 min per username
  const ip = clientIp(c) || 'unknown';
  const waitIp = await rateLimit(c.env, `login:ip:${ip}`, 20, 900);
  if (waitIp != null) {
    return fail(c, `登录过于频繁，请 ${waitIp} 秒后再试`, 429);
  }
  const waitUser = await rateLimit(c.env, `login:user:${username.toLowerCase()}`, 10, 900);
  if (waitUser != null) {
    return fail(c, `该账号尝试次数过多，请 ${waitUser} 秒后再试`, 429);
  }

  const user = await userModel.validateAndFill(c.env, username, password);
  if (!user) return fail(c, '用户名或密码错误');

  const twoFA = await first<{ enabled: number }>(
    c.env,
    'SELECT enabled FROM two_fas WHERE user_id = ?',
    user.id
  );
  if (twoFA?.enabled) {
    const flowToken = randomString(32);
    const expiresAt = Math.floor(Date.now() / 1000) + 300;
    const { sha256Hex } = await import('../common/crypto');
    const tokenHash = await sha256Hex(flowToken);
    await c.env.DB.prepare(
      `INSERT INTO auth_flows (token_hash, purpose, user_id, payload, expires_at, created_at)
       VALUES (?, '2fa_login', ?, ?, ?, ?)`
    )
      .bind(tokenHash, user.id, JSON.stringify({ auth_version: user.auth_version }), expiresAt, Math.floor(Date.now() / 1000))
      .run();
    return ok(c, { require_2fa: true, flow_token: flowToken, expires_at: expiresAt }, '需要两步验证');
  }

  try {
    const bundle = await authService.createLoginSession(
      c.env, user.id, 'password', clientIp(c), c.req.header('User-Agent') || ''
    );
    await userModel.updateLastLogin(c.env, user.id);
    await logModel.recordLoginLog(c.env, user.id, user.username, 'Logged in successfully via password', clientIp(c));
    authService.writeRefreshCookie(c, bundle.refresh_token, bundle.session.expires_at);
    setNoStore(c);
    const { refresh_token: _, ...data } = bundle;
    return ok(c, data);
  } catch (e) {
    return fail(c, safeErrorMessage(e));
  }
}

export async function register(c: AppContext) {
  const opts = await loadOptions(c.env, true);
  if (!parseBool(opts.RegisterEnabled, true)) return fail(c, '管理员关闭了新用户注册');
  if (!parseBool(opts.PasswordRegisterEnabled, true)) return fail(c, '管理员关闭了密码注册');
  let body: {
    username?: string;
    password?: string;
    email?: string;
    aff_code?: string;
    verification_code?: string;
  };
  try {
    body = await c.req.json();
  } catch {
    return fail(c, '参数错误');
  }
  const username = (body.username || '').trim();
  const password = body.password || '';
  // Align with Go model.User validate: username max 20, password min 8 max 20
  if (!username || username.length > 20) return fail(c, '用户名长度错误');
  if (!password || password.length < 8 || password.length > 20) {
    return fail(c, '密码长度必须在 8-20 之间');
  }
  // Rate limit registration by IP
  const waitReg = await rateLimit(c.env, `register:ip:${clientIp(c) || 'unknown'}`, 5, 3600);
  if (waitReg != null) {
    return fail(c, `注册过于频繁，请 ${waitReg} 秒后再试`, 429);
  }
  if (await userModel.getUserByUsername(c.env, username)) return fail(c, '用户名已存在');

  if (parseBool(opts.EmailVerificationEnabled)) {
    if (!body.email || !body.verification_code) {
      return fail(c, '需要邮箱验证');
    }
  }

  let inviterId = 0;
  if (body.aff_code) {
    const inv = await first<{ id: number }>(
      c.env,
      'SELECT id FROM users WHERE aff_code = ? AND deleted_at IS NULL',
      body.aff_code
    );
    if (inv) inviterId = inv.id;
  }
  try {
    const user = await userModel.createUser(c.env, {
      username,
      password,
      email: body.email,
      role: RoleCommonUser,
      quota: Number(c.env.DEFAULT_QUOTA || 0),
      inviter_id: inviterId,
    });
    if (inviterId) {
      const inviter = await userModel.getUserById(c.env, inviterId);
      if (inviter) {
        await userModel.updateUserFields(c.env, inviterId, {
          aff_count: inviter.aff_count + 1,
        });
      }
    }
    // Go returns success without auto-login; frontend redirects to sign-in
    return ok(c, { id: user.id, username: user.username });
  } catch (e) {
    return fail(c, safeErrorMessage(e));
  }
}

export async function getSelf(c: AppContext) {
  const id = c.get('userId');
  if (!id) return unauthorized(c);
  const user = await userModel.getUserById(c.env, id);
  if (!user) return fail(c, '用户不存在');
  const { buildSelfUserData } = await import('../service/permissions');
  // Mirror Go GetSelf: use request role for capabilities when present
  const data = buildSelfUserData(user);
  const role = c.get('userRole') ?? user.role;
  const { calculateUserPermissions, capabilities } = await import('../service/permissions');
  const permissions = calculateUserPermissions(role);
  permissions.admin_permissions = capabilities(user.id, role);
  data.permissions = permissions;
  data.role = role;
  return ok(c, data);
}

export async function updateSelf(c: AppContext) {
  const id = c.get('userId');
  if (!id) return unauthorized(c);
  const body = await c.req.json<{
    display_name?: string;
    password?: string;
    original_password?: string;
    language?: string;
  }>();
  const fields: Record<string, unknown> = {};
  if (body.display_name != null) fields.display_name = body.display_name;
  if (body.password) {
    if (!body.original_password) return fail(c, '请输入原密码');
    const user = await userModel.getUserById(c.env, id);
    if (!user) return fail(c, '用户不存在');
    const { validatePasswordAndHash, password2Hash } = await import('../common/crypto');
    if (!(await validatePasswordAndHash(body.original_password, user.password))) return fail(c, '原密码错误');
    fields.password = await password2Hash(body.password, c.env.PBKDF2_ITERATIONS);
    await userModel.bumpAuthVersion(c.env, id);
  }
  // language lives in users.setting JSON
  if (body.language != null) {
    const user = await userModel.getUserById(c.env, id);
    if (!user) return fail(c, '用户不存在');
    let setting: Record<string, unknown> = {};
    try {
      setting = user.setting ? JSON.parse(user.setting) : {};
    } catch {
      setting = {};
    }
    setting.language = String(body.language);
    fields.setting = JSON.stringify(setting);
  }
  await userModel.updateUserFields(c.env, id, fields);
  const user = await userModel.getUserById(c.env, id);
  return ok(c, user ? userModel.toPublicUser(user) : null);
}

export async function deleteSelf(c: AppContext) {
  const id = c.get('userId');
  const role = c.get('userRole') || 0;
  if (!id) return unauthorized(c);
  if (role >= RoleRootUser) return fail(c, '不能删除超级管理员账户');
  await userModel.softDeleteUser(c.env, id);
  return ok(c, null, '删除成功');
}

export async function generateAccessToken(c: AppContext) {
  const id = c.get('userId');
  if (!id) return unauthorized(c);
  const token = randomString(32);
  await userModel.setAccessToken(c.env, id, token);
  setNoStore(c);
  return ok(c, token);
}

export async function getUserModels(c: AppContext) {
  return ok(c, await abilityModel.getGroupEnabledModels(c.env, c.get('userGroup') || 'default'));
}

export async function getUserGroups(c: AppContext) {
  // Mirrors Go controller.GetUserGroups:
  // data: { [groupName]: { ratio, desc } }
  const opts = await loadOptions(c.env);
  let usable: Record<string, string> = { default: '默认分组' };
  try {
    usable = JSON.parse(opts.UserUsableGroups || '{"default":"默认分组"}');
  } catch {
    /* */
  }
  let groupRatio: Record<string, number> = { default: 1 };
  try {
    groupRatio = JSON.parse(opts.GroupRatio || '{"default":1}');
  } catch {
    /* */
  }
  const userGroup = c.get('userGroup') || 'default';
  // Ensure current user group appears even if not in usable map
  if (userGroup && !(userGroup in usable)) {
    usable[userGroup] = '用户分组';
  }
  const result: Record<string, { ratio: number | string; desc: string }> = {};
  for (const [name, desc] of Object.entries(usable)) {
    // Only expose groups that also exist in GroupRatio (Go behavior), plus "auto"
    if (name === 'auto') {
      result.auto = { ratio: '自动', desc: String(desc) };
      continue;
    }
    if (!(name in groupRatio) && name !== userGroup) continue;
    const ratio = groupRatio[name] ?? groupRatio[userGroup] ?? 1;
    result[name] = { ratio, desc: String(desc) };
  }
  if ('auto' in usable && !('auto' in result)) {
    result.auto = { ratio: '自动', desc: String(usable.auto) };
  }
  return ok(c, result);
}

export async function updateUserSetting(c: AppContext) {
  const id = c.get('userId');
  if (!id) return unauthorized(c);
  const body = await c.req.json<Record<string, unknown>>();
  await userModel.updateUserFields(c.env, id, { setting: JSON.stringify(body) });
  return ok(c, true);
}

/** GET counterpart of updateUserSetting — the profile page reads it on open. */
export async function getUserSetting(c: AppContext) {
  const id = c.get('userId');
  if (!id) return unauthorized(c);
  const user = await userModel.getUserById(c.env, id);
  if (!user) return fail(c, '用户不存在');
  let setting: Record<string, unknown> = {};
  try {
    setting = user.setting ? JSON.parse(user.setting) : {};
  } catch {
    setting = {};
  }
  return ok(c, setting);
}

export async function getAffCode(c: AppContext) {
  const id = c.get('userId');
  if (!id) return unauthorized(c);
  const user = await userModel.getUserById(c.env, id);
  return ok(c, user?.aff_code || '');
}

export async function transferAffQuota(c: AppContext) {
  const id = c.get('userId');
  if (!id) return unauthorized(c);
  const body = await c.req.json<{ quota?: number }>();
  const quota = Number(body.quota || 0);
  if (quota <= 0) return fail(c, '额度无效');
  const user = await userModel.getUserById(c.env, id);
  if (!user || user.aff_quota < quota) return fail(c, '邀请额度不足');
  await userModel.updateUserFields(c.env, id, { aff_quota: user.aff_quota - quota, quota: user.quota + quota });
  return ok(c, true);
}

export async function getAllUsers(c: AppContext) {
  const { page, pageSize, startIdx } = getPageQuery(c);
  const { rows, total } = await userModel.listUsers(c.env, startIdx, pageSize, c.req.query('sort_by') || 'id', c.req.query('sort_order') || 'desc');
  return ok(c, pageResult(page, pageSize, total, rows.map(userModel.toAdminUser)));
}

export async function searchUsers(c: AppContext) {
  const { page, pageSize, startIdx } = getPageQuery(c);
  const { rows, total } = await userModel.searchUsers(c.env, c.req.query('keyword') || '', startIdx, pageSize);
  return ok(c, pageResult(page, pageSize, total, rows.map(userModel.toAdminUser)));
}

export async function getUser(c: AppContext) {
  const user = await userModel.getUserById(c.env, Number(c.req.param('id')));
  if (!user) return fail(c, '用户不存在');
  return ok(c, userModel.toAdminUser(user));
}

export async function createUser(c: AppContext) {
  const body = await c.req.json<{
    username?: string; password?: string; display_name?: string; role?: number; group?: string; quota?: number;
  }>();
  const actorRole = c.get('userRole') || 0;
  if ((body.role || 0) >= actorRole) return fail(c, '不能创建权限不低于自己的用户');
  const username = (body.username || '').trim();
  if (!username) return fail(c, '用户名不能为空');
  // Check explicitly so a duplicate reports itself instead of surfacing as a
  // generic failure (the raw D1 UNIQUE-constraint text is no longer echoed).
  if (await userModel.getUserByUsername(c.env, username)) return fail(c, '用户名已存在');
  try {
    const user = await userModel.createUser(c.env, {
      username,
      password: body.password || randomString(12),
      display_name: body.display_name,
      role: body.role ?? RoleCommonUser,
      group: body.group,
      quota: body.quota,
    });
    return ok(c, userModel.toAdminUser(user));
  } catch (e) {
    return fail(c, safeErrorMessage(e, '创建用户失败'));
  }
}

export async function updateUser(c: AppContext) {
  const body = await c.req.json<{
    id?: number; username?: string; password?: string; display_name?: string;
    role?: number; status?: number; group?: string; quota?: number; remark?: string;
  }>();
  if (!body.id) return fail(c, '参数错误');
  const actorRole = c.get('userRole') || 0;
  const target = await userModel.getUserById(c.env, body.id);
  if (!target) return fail(c, '用户不存在');
  if (target.role >= actorRole && target.id !== c.get('userId')) return fail(c, '权限不足');
  const fields: Record<string, unknown> = {};
  if (body.username != null) fields.username = body.username;
  if (body.display_name != null) fields.display_name = body.display_name;
  if (body.role != null && body.role < actorRole) fields.role = body.role;
  if (body.status != null) fields.status = body.status;
  if (body.group != null) fields.group = body.group;
  if (body.quota != null) fields.quota = body.quota;
  if (body.remark != null) fields.remark = body.remark;
  if (body.password) {
    const { password2Hash } = await import('../common/crypto');
    fields.password = await password2Hash(body.password, c.env.PBKDF2_ITERATIONS);
    await userModel.bumpAuthVersion(c.env, body.id);
  }
  await userModel.updateUserFields(c.env, body.id, fields);
  const user = await userModel.getUserById(c.env, body.id);
  return ok(c, user ? userModel.toAdminUser(user) : null);
}

export async function deleteUser(c: AppContext) {
  const id = Number(c.req.param('id'));
  const actorRole = c.get('userRole') || 0;
  const target = await userModel.getUserById(c.env, id);
  if (!target) return fail(c, '用户不存在');
  if (target.role >= actorRole) return fail(c, '权限不足');
  await userModel.softDeleteUser(c.env, id);
  // Tear down everything that could still authenticate as this account. The
  // soft delete alone only sets deleted_at, and while every lookup filters on
  // it, leaving live sessions and usable relay keys behind for a deleted user is
  // the kind of gap that survives a later refactor. Revoke explicitly instead.
  const sessionModel = await import('../model/session');
  await sessionModel.revokeAllUserSessions(c.env, id, 'user_deleted');
  await userModel.bumpAuthVersion(c.env, id);
  const tokenModel = await import('../model/token');
  const tokens = await tokenModel.listUserTokens(c.env, id, 0, 1000);
  await tokenModel.softDeleteTokenBatch(
    c.env,
    id,
    tokens.map((t) => t.id)
  );
  return ok(c, true);
}

export async function manageUser(c: AppContext) {
  const body = await c.req.json<{
    id?: number;
    action?: string;
    mode?: string;
    value?: number;
    quota?: number;
  }>();
  if (!body.id || !body.action) return fail(c, '参数错误');
  const target = await userModel.getUserById(c.env, body.id);
  if (!target) return fail(c, '用户不存在');
  const actorRole = c.get('userRole') || 0;
  const isSelf = target.id === c.get('userId');
  // Quota is the one action an admin may run on their own account: the balance
  // is a spending cap, and on a single-operator deployment there is nobody else
  // who could top it up (`updateUser` already permits editing your own row).
  // Everything else — enable/disable, promote/demote, delete — still requires a
  // strictly lower role so nobody can lock themselves out or self-promote.
  if (target.role >= actorRole && !(isSelf && body.action === 'add_quota')) {
    return fail(c, '权限不足');
  }

  if (body.action === 'add_quota') {
    const value = Number(body.value ?? body.quota ?? 0);
    if (!Number.isFinite(value)) return fail(c, '额度无效');
    const mode = String(body.mode || 'add');
    let next = target.quota;
    if (mode === 'override' || mode === 'set') next = value;
    else if (mode === 'subtract' || mode === 'sub') next = target.quota - Math.abs(value);
    else next = target.quota + value;
    if (next < 0) next = 0;
    await userModel.updateUserFields(c.env, body.id, { quota: next });
    const user = await userModel.getUserById(c.env, body.id);
    return ok(c, user ? userModel.toAdminUser(user) : null, '额度已更新');
  }

  switch (body.action) {
    case 'enable':
      await userModel.updateUserFields(c.env, body.id, { status: UserStatusEnabled });
      break;
    case 'disable':
      await userModel.updateUserFields(c.env, body.id, { status: UserStatusDisabled });
      await userModel.bumpAuthVersion(c.env, body.id);
      break;
    case 'promote':
      if (target.role >= RoleAdminUser) return fail(c, '已是管理员');
      if (RoleAdminUser >= actorRole) return fail(c, '权限不足');
      await userModel.updateUserFields(c.env, body.id, { role: RoleAdminUser });
      break;
    case 'demote':
      await userModel.updateUserFields(c.env, body.id, { role: RoleCommonUser });
      break;
    default:
      return fail(c, '未知操作');
  }
  const user = await userModel.getUserById(c.env, body.id);
  return ok(c, user ? userModel.toAdminUser(user) : null);
}

export async function dashboardListModels(c: AppContext) {
  return ok(c, await abilityModel.getGroupEnabledModels(c.env, c.get('userGroup') || 'default'));
}
