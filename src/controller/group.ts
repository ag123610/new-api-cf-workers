import type { AppContext } from '../common/response';
import { ok } from '../common/response';
import { loadOptions } from '../common/options';
import {
  getUserUsableGroups,
  parseGroupRatio,
  safeNumber,
} from './helpers';

/**
 * Group endpoints. Mirrors controller/group.go.
 */

export async function getGroups(c: AppContext) {
  const opts = await loadOptions(c.env);
  const groupNames = Object.keys(parseGroupRatio(opts));
  if (!groupNames.includes('default')) {
    groupNames.unshift('default');
  }
  return ok(c, groupNames);
}

/**
 * GET /api/user/groups and /api/user/self/groups
 * Returns the groups usable by the current user with ratio + description.
 */
export async function getUserGroups(c: AppContext) {
  const opts = await loadOptions(c.env);
  const userGroup = (c.get('userGroup') as string | undefined) || 'default';

  const groupRatio = parseGroupRatio(opts);
  const usableGroups = getUserUsableGroups(opts, userGroup);

  const result: Record<string, { ratio: number | string; desc: string }> = {};
  for (const groupName of Object.keys(groupRatio)) {
    const desc = usableGroups[groupName];
    if (desc !== undefined) {
      result[groupName] = {
        ratio: safeNumber(groupRatio[groupName], 1),
        desc,
      };
    }
  }
  if (usableGroups.auto !== undefined) {
    result.auto = { ratio: '自动', desc: usableGroups.auto };
  }
  return ok(c, result);
}
