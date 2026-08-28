/**
 * Port of controller.calculateUserPermissions + authz.Capabilities for root/admin/user.
 * Super admin (role 100) gets full matrix and frontend hasPermission short-circuits.
 */
import { RoleAdminUser, RoleRootUser } from '../constant';

export type PermissionsMap = Record<string, Record<string, boolean>>;

const CHANNEL_ACTIONS = [
  'read',
  'operate',
  'write',
  'sensitive_write',
  'secret_view',
] as const;

/** Mirrors service/authz resource registry (channel is primary in current Go). */
export function authzCatalogResources() {
  // Label keys match Go service/authz/resources_channel.go strings
  return [
    {
      resource: 'channel',
      label_key: 'Channel Management',
      actions: [
        {
          action: 'read',
          label_key: 'Read channels',
          description_key: 'View channel lists and details without secrets.',
        },
        {
          action: 'operate',
          label_key: 'Operate channels',
          description_key:
            'Test channels, refresh balances, and enable/disable individual, batch, or tagged channels.',
        },
        {
          action: 'write',
          label_key: 'Edit channel routing',
          description_key:
            'Edit non-sensitive settings such as models, groups, and routing rules.',
        },
        {
          action: 'sensitive_write',
          label_key: 'Edit sensitive channel settings',
          description_key: 'Create channels or edit keys, base URLs, and overrides.',
        },
        {
          action: 'secret_view',
          label_key: 'View channel secrets',
          description_key:
            'Reserved for viewing complete channel keys after secure verification.',
        },
      ],
    },
  ];
}

export function authzRoles() {
  const fullChannel: Record<string, boolean> = {};
  for (const a of CHANNEL_ACTIONS) fullChannel[a] = true;
  const adminChannel: Record<string, boolean> = {
    read: true,
    operate: true,
    write: true,
    sensitive_write: false,
    secret_view: false,
  };
  return [
    {
      key: 'root',
      name: 'Root',
      built_in: true,
      superuser: true,
      grants: { channel: fullChannel },
    },
    {
      key: 'admin',
      name: 'Admin',
      built_in: true,
      superuser: false,
      grants: { channel: adminChannel },
    },
    {
      key: 'user',
      name: 'User',
      built_in: true,
      superuser: false,
      grants: { channel: { read: false, operate: false, write: false, sensitive_write: false, secret_view: false } },
    },
  ];
}

/** Full capability matrix for a subject (root = all true). */
export function capabilities(userId: number, role: number): PermissionsMap {
  void userId;
  const full: PermissionsMap = { channel: {} };
  for (const a of CHANNEL_ACTIONS) {
    full.channel![a] = role >= RoleRootUser || (role >= RoleAdminUser && a !== 'sensitive_write' && a !== 'secret_view');
  }
  if (role >= RoleRootUser) {
    for (const a of CHANNEL_ACTIONS) full.channel![a] = true;
  }
  return full;
}

/** Mirrors controller.calculateUserPermissions */
export function calculateUserPermissions(userRole: number): Record<string, unknown> {
  if (userRole === RoleRootUser) {
    return {
      sidebar_settings: false,
      sidebar_modules: {},
    };
  }
  if (userRole === RoleAdminUser) {
    return {
      sidebar_settings: true,
      sidebar_modules: {
        admin: { setting: false },
      },
    };
  }
  return {
    sidebar_settings: true,
    sidebar_modules: {
      admin: false,
    },
  };
}

/** Mirrors controller.buildSelfUserData */
export function buildSelfUserData(user: {
  id: number;
  username: string;
  display_name?: string | null;
  role: number;
  status: number;
  email?: string | null;
  github_id?: string | null;
  discord_id?: string | null;
  oidc_id?: string | null;
  wechat_id?: string | null;
  telegram_id?: string | null;
  linux_do_id?: string | null;
  group?: string | null;
  quota: number;
  used_quota: number;
  request_count: number;
  aff_code?: string | null;
  aff_count: number;
  aff_quota: number;
  aff_history: number;
  inviter_id: number;
  setting?: string | null;
  stripe_customer?: string | null;
  phone?: string | null;
}): Record<string, unknown> {
  let sidebarModules = '';
  try {
    if (user.setting) {
      const s = JSON.parse(user.setting) as { sidebar_modules?: string };
      if (typeof s.sidebar_modules === 'string') sidebarModules = s.sidebar_modules;
      else if (s.sidebar_modules != null) sidebarModules = JSON.stringify(s.sidebar_modules);
    }
  } catch {
    /* ignore */
  }
  const permissions = calculateUserPermissions(user.role);
  permissions.admin_permissions = capabilities(user.id, user.role);
  return {
    id: user.id,
    username: user.username,
    display_name: user.display_name || '',
    role: user.role,
    status: user.status,
    email: user.email || '',
    github_id: user.github_id || '',
    discord_id: user.discord_id || '',
    oidc_id: user.oidc_id || '',
    wechat_id: user.wechat_id || '',
    telegram_id: user.telegram_id || '',
    group: user.group || 'default',
    quota: user.quota,
    used_quota: user.used_quota,
    request_count: user.request_count,
    aff_code: user.aff_code || '',
    aff_count: user.aff_count,
    aff_quota: user.aff_quota,
    aff_history_quota: user.aff_history,
    inviter_id: user.inviter_id,
    linux_do_id: user.linux_do_id || '',
    setting: user.setting || '',
    stripe_customer: user.stripe_customer || '',
    sidebar_modules: sidebarModules,
    permissions,
    phone_bound: !!(user.phone && user.phone.length >= 11),
    phone_masked:
      user.phone && user.phone.length >= 7
        ? `${user.phone.slice(0, 3)}****${user.phone.slice(-4)}`
        : '',
  };
}
