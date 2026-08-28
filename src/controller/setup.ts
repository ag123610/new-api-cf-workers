import type { AppContext } from '../common/response';
import { fail, ok } from '../common/response';
import { isSetupDone, setOption } from '../common/options';
import { RoleRootUser, UserStatusEnabled, VERSION } from '../constant';
import * as userModel from '../model/user';
import { boolToString } from './helpers';

/**
 * GET  /api/setup
 * POST /api/setup
 *
 * Mirrors controller/setup.go. When setup is not done yet the response carries
 * `root_init` (whether the root account already exists) and `database_type`.
 */

export async function getSetup(c: AppContext) {
  const done = await isSetupDone(c.env);
  const rootInit = await userModel.rootUserExists(c.env);
  return ok(c, {
    status: done,
    root_init: rootInit,
    database_type: 'sqlite',
  });
}

export async function postSetup(c: AppContext) {
  if (await isSetupDone(c.env)) {
    return fail(c, '系统已经初始化完成');
  }

  const rootExists = await userModel.rootUserExists(c.env);

  let body: Record<string, unknown>;
  try {
    body = await c.req.json<Record<string, unknown>>();
  } catch {
    return fail(c, '请求参数有误');
  }

  if (!rootExists) {
    const username = String(body.username ?? '').trim();
    const password = String(body.password ?? '');
    const confirmPassword = String(body.confirmPassword ?? '');
    if (username.length > 12) {
      return fail(c, '用户名长度不能超过12个字符');
    }
    if (password !== confirmPassword) {
      return fail(c, '两次输入的密码不一致');
    }
    if (password.length < 8) {
      return fail(c, '密码长度至少为8个字符');
    }
    await userModel.createUser(c.env, {
      username,
      password,
      role: RoleRootUser,
      status: UserStatusEnabled,
      display_name: 'Root User',
      quota: 100000000,
      group: 'default',
    });
  }

  await setOption(
    c.env,
    'SelfUseModeEnabled',
    boolToString(Boolean(body.SelfUseModeEnabled))
  );
  await setOption(c.env, 'DemoSiteEnabled', boolToString(Boolean(body.DemoSiteEnabled)));

  try {
    await c.env.DB.prepare(
      'INSERT INTO setups (version, initialized_at) VALUES (?, ?)'
    )
      .bind(VERSION, Math.floor(Date.now() / 1000))
      .run();
  } catch (err) {
    return fail(c, '系统初始化失败: ' + (err as Error).message);
  }

  return ok(c, null, '系统初始化成功');
}
