import { createMiddleware } from 'hono/factory';
import type { Env, AppVariables } from '../types';
import { randomHex } from '../common/crypto';
import { VERSION } from '../constant';

export const requestId = createMiddleware<{
  Bindings: Env;
  Variables: AppVariables;
}>(async (c, next) => {
  const id = c.req.header('X-Oneapi-Request-Id') || randomHex(8);
  c.set('requestId', id);
  await next();
  c.header('X-Oneapi-Request-Id', id);
  c.header('X-New-Api-Version', VERSION);
});
