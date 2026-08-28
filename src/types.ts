export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  ASSETS?: Fetcher;
  SESSION_SECRET: string;
  CRYPTO_SECRET: string;
  SYSTEM_NAME?: string;
  QUOTA_PER_UNIT?: string;
  DEFAULT_QUOTA?: string;
  /** Public site URL for CORS allowlist (e.g. https://apits.tanstudio.me) */
  SERVER_ADDRESS?: string;
  /** Extra CORS origins, comma/space separated */
  CORS_ORIGINS?: string;
  /**
   * PBKDF2 iterations for password hashing. Defaults to 10000, which fits the
   * Workers Free 10ms CPU budget. Raise it on a paid plan (Cloudflare caps
   * PBKDF2 at 100000).
   */
  PBKDF2_ITERATIONS?: string;
  /**
   * Local-development escape hatch: "1" lets a channel base_url point at a
   * private/loopback address so the e2e suite can use a fake upstream. Set it
   * only in .dev.vars — never on a deployed Worker.
   */
  ALLOW_PRIVATE_UPSTREAM?: string;
  /** sms2 短信平台 */
  SMS_API_KEY?: string;
  SMS_API_SECRET?: string;
  SMS_API_BASE?: string;
  SMS_TEMPLATE_CODE?: string;
  SMS_SIGN_NAME?: string;
  /** 可选：发码前人机验证 */
  TURNSTILE_SECRET?: string;
  TURNSTILE_SITE_KEY?: string;
}

export interface AppVariables {
  requestId: string;
  userId?: number;
  userRole?: number;
  username?: string;
  userGroup?: string;
  userQuota?: number;
  userEmail?: string;
  userStatus?: number;
  authVersion?: number;
  sessionId?: string;
  sessionVersion?: number;
  useAccessToken?: boolean;
  tokenId?: number;
  tokenName?: string;
  tokenKey?: string;
  tokenGroup?: string;
  tokenUnlimited?: boolean;
  tokenRemainQuota?: number;
  tokenModelLimitEnabled?: boolean;
  tokenModelLimit?: Record<string, boolean>;
  tokenAutoGroups?: string[];
  channelId?: number;
  channelType?: number;
  channelName?: string;
  channelKey?: string;
  channelBaseUrl?: string;
  channelModelMapping?: string;
  channelOther?: string;
  originalModel?: string;
  usingGroup?: string;
  autoGroup?: string;
  specificChannelId?: number;
  requestStartTime?: number;
  requestRawBody?: ArrayBuffer;
  requestBodyText?: string;
  isStream?: boolean;
  promptTokens?: number;
  completionTokens?: number;
}

export interface AuthUser {
  id: number;
  username: string;
  display_name?: string;
  email?: string;
  role: number;
  status?: number;
  group?: string;
  quota?: number;
  used_quota?: number;
  request_count?: number;
  aff_code?: string;
  aff_count?: number;
  aff_quota?: number;
  aff_history_quota?: number;
  inviter_id?: number;
  setting?: string;
  github_id?: string;
  discord_id?: string;
  oidc_id?: string;
  wechat_id?: string;
  telegram_id?: string;
  linux_do_id?: string;
  sidebar_modules?: string;
  permissions?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface LoginSessionView {
  sid: string;
  current: boolean;
  login_method: string;
  ip: string;
  user_agent: string;
  created_at: number;
  last_active_at: number;
  expires_at: number;
}

export interface AuthBundle {
  access_token: string;
  token_type: string;
  access_expires_at: number;
  user: AuthUser;
  session: LoginSessionView;
}

export interface UserRow {
  id: number;
  username: string;
  password: string;
  display_name: string | null;
  role: number;
  status: number;
  email: string | null;
  github_id: string | null;
  discord_id: string | null;
  oidc_id: string | null;
  wechat_id: string | null;
  telegram_id: string | null;
  linux_do_id: string | null;
  access_token: string | null;
  quota: number;
  used_quota: number;
  request_count: number;
  group: string;
  aff_code: string | null;
  aff_count: number;
  aff_quota: number;
  aff_history: number;
  inviter_id: number;
  setting: string | null;
  remark: string | null;
  stripe_customer: string | null;
  /** 绑定的大陆手机号，空字符串表示未绑定 */
  phone: string | null;
  created_at: number;
  last_login_at: number;
  auth_version: number;
  deleted_at: number | null;
}

export interface TokenRow {
  id: number;
  user_id: number;
  key: string;
  status: number;
  name: string | null;
  created_time: number;
  accessed_time: number;
  expired_time: number;
  remain_quota: number;
  unlimited_quota: number;
  model_limits_enabled: number;
  model_limits: string | null;
  allow_ips: string | null;
  used_quota: number;
  group: string | null;
  cross_group_retry: number;
  auto_groups: string | null;
  deleted_at: number | null;
}

export interface ChannelRow {
  id: number;
  type: number;
  key: string;
  openai_organization: string | null;
  test_model: string | null;
  status: number;
  name: string | null;
  weight: number | null;
  created_time: number;
  test_time: number;
  response_time: number;
  base_url: string | null;
  other: string | null;
  balance: number;
  balance_updated_time: number;
  models: string | null;
  group: string;
  used_quota: number;
  model_mapping: string | null;
  status_code_mapping: string | null;
  priority: number | null;
  auto_ban: number | null;
  other_info: string | null;
  tag: string | null;
  setting: string | null;
  param_override: string | null;
  header_override: string | null;
  remark: string | null;
  channel_info: string | null;
  settings: string | null;
}

export interface SessionRow {
  id: number;
  sid: string;
  user_id: number;
  version: number;
  user_auth_version: number;
  status: number;
  refresh_hash: string;
  login_method: string;
  ip: string;
  user_agent: string;
  created_at: number;
  last_active_at: number;
  expires_at: number;
  revoked_at: number | null;
  revoke_reason: string | null;
}
