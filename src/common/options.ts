import type { Env } from '../types';
import { VERSION } from '../constant';

/** In-request option defaults; DB options override these. */
export function defaultOptions(env: Env): Record<string, string> {
  return {
    // Match deploy branding (1.jpg uses TanStudio API); override via options table
    SystemName: env.SYSTEM_NAME || 'TanStudio API',
    Logo: '',
    Footer: '',
    Notice: '',
    About: '',
    HomePageContent: '',
    ServerAddress: '',
    PasswordLoginEnabled: 'true',
    PasswordRegisterEnabled: 'true',
    EmailVerificationEnabled: 'false',
    GitHubOAuthEnabled: 'false',
    LinuxDOOAuthEnabled: 'false',
    TelegramOAuthEnabled: 'false',
    WeChatAuthEnabled: 'false',
    TurnstileCheckEnabled: 'false',
    RegisterEnabled: 'true',
    DisplayInCurrencyEnabled: 'true',
    DisplayTokenStatEnabled: 'true',
    DrawingEnabled: 'true',
    TaskEnabled: 'true',
    DataExportEnabled: 'true',
    DataExportDefaultTime: 'hour',
    DefaultCollapseSidebar: 'false',
    QuotaPerUnit: env.QUOTA_PER_UNIT || '500000',
    Price: '7.3',
    USDExchangeRate: '7.3',
    MinTopUp: '1',
    SelfUseModeEnabled: 'false',
    DemoSiteEnabled: 'false',
    TopUpLink: '',
    ChatLink: '',
    ChatLink2: '',
    DocsLink: 'https://docs.newapi.pro',
    QuotaDisplayType: 'USD',
    CustomCurrencySymbol: '¥',
    CustomCurrencyExchangeRate: '7.3',
    HeaderNavModules: '',
    SidebarModulesAdmin: '',
    ModelRatio: '{}',
    CompletionRatio: '{}',
    ModelPrice: '{}',
    // The model editor diffs all seven ratio maps against these values on every
    // save and PUTs each one that differs — and each PUT pops its own "setting
    // updated" toast. When a key is absent from this map the dashboard falls
    // back to "" for it, which never equals the "{}" it computes, so saving one
    // model fired six or seven writes and as many toasts. Defining them all as
    // "{}" makes the comparison a no-op unless a price really changed.
    CacheRatio: '{}',
    CreateCacheRatio: '{}',
    ImageRatio: '{}',
    AudioRatio: '{}',
    AudioCompletionRatio: '{}',
    GroupRatio: '{"default":1}',
    UserUsableGroups: '{"default":"默认分组"}',
    // Read by the subscription page to decide whether plan editing is unlocked.
    // Must be exactly these keys with terms version "v1" — see
    // confirmPaymentCompliance in controller/option.ts.
    'payment_setting.compliance_confirmed': 'false',
    'payment_setting.compliance_terms_version': '',
    'payment_setting.compliance_confirmed_at': '0',
    'payment_setting.compliance_confirmed_by': '0',
    'payment_setting.compliance_confirmed_ip': '',
    // A channel whose own API key the provider rejects (401, or a 403 that is
    // not an edge interstitial) is taken out of rotation, so the weighted pick
    // stops landing on it. Without this a revoked key fails a fraction of
    // requests at random for as long as nobody notices. See
    // disableChannelOnAuthFailure in relay/handler.ts.
    AutomaticDisableChannelEnabled: 'true',
    AutomaticEnableChannelEnabled: 'false',
    LogConsumeEnabled: 'true',
    ChannelDisableThreshold: '5',
    // How many other channels a failed request may fall back to. 1 means a dead
    // channel costs the caller one wasted upstream call rather than a failed
    // request, which is the point of configuring several channels for a model.
    // Each retry is another upstream round trip inside the same Worker
    // invocation, so this stays low by default; the settings form allows 0-10.
    RetryTimes: '1',
    MjNotifyEnabled: 'false',
    DefaultUseAutoGroup: 'false',
    CheckinEnabled: 'false',
    // Keys the dashboard's settings pages read. Without an entry here the
    // frontend sees "" instead of the typed default it expects, which makes
    // toggles look dirty and triggers spurious PUTs (see the ratio note above).
    ExposeRatioEnabled: 'false',
    TopupGroupRatio: '{}',
    GroupGroupRatio: '{}',
    AutoGroups: '[]',
    AutomaticDisableKeywords: '',
    AutomaticDisableStatusCodes: '',
    AutomaticRetryStatusCodes: '',
    'group_ratio_setting.group_special_usable_group': '{}',
    'billing_setting.billing_mode': '',
    'billing_setting.billing_expr': '',
    'tool_price_setting.prices': '{}',
    'general_setting.ping_interval_enabled': 'false',
    'general_setting.ping_interval_seconds': '60',
    'global.pass_through_request_enabled': 'false',
    'global.thinking_model_blacklist': '[]',
    'global.chat_completions_to_responses_policy': '{}',
    'monitor_setting.auto_test_channel_enabled': 'false',
    'monitor_setting.auto_test_channel_minutes': '30',
    'monitor_setting.channel_test_mode': '',
    'channel_affinity_setting.enabled': 'false',
    'channel_affinity_setting.default_ttl_seconds': '0',
    'channel_affinity_setting.max_entries': '0',
    'channel_affinity_setting.switch_on_success': 'false',
    'channel_affinity_setting.keep_on_channel_disabled': 'false',
    'channel_affinity_setting.rules': '[]',
    'claude.model_headers_settings': '',
    'claude.default_max_tokens': '',
    'claude.thinking_adapter_enabled': 'true',
    'claude.thinking_adapter_budget_tokens_percentage': '0.8',
    'gemini.safety_settings': '',
    'gemini.version_settings': '',
    'gemini.supported_imagine_models': '',
    'gemini.thinking_adapter_enabled': 'false',
    'gemini.thinking_adapter_budget_tokens_percentage': '0.6',
    'gemini.function_call_thought_signature_enabled': 'false',
    'gemini.remove_function_response_id_enabled': 'true',
    'grok.violation_deduction_enabled': 'false',
    'grok.violation_deduction_amount': '0',
    'model_deployment.ionet.enabled': 'false',
    'model_deployment.ionet.api_key': '',
  };
}

let cachedOptions: Record<string, string> | null = null;
let cacheAt = 0;

export async function loadOptions(env: Env, force = false): Promise<Record<string, string>> {
  const now = Date.now();
  // Short TTL so admin option changes / D1 seeds show up quickly in local dev
  if (!force && cachedOptions && now - cacheAt < 3_000) {
    return cachedOptions;
  }
  const map = defaultOptions(env);
  try {
    const { results } = await env.DB.prepare('SELECT key, value FROM options').all<{
      key: string;
      value: string;
    }>();
    for (const row of results || []) {
      map[row.key] = row.value ?? '';
    }
  } catch {
    // table may not exist yet during first boot
  }
  cachedOptions = map;
  cacheAt = now;
  return map;
}

export function invalidateOptionsCache() {
  cachedOptions = null;
  cacheAt = 0;
}

export async function getOption(env: Env, key: string): Promise<string> {
  const opts = await loadOptions(env);
  return opts[key] ?? '';
}

export async function setOption(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO options (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  )
    .bind(key, value)
    .run();
  invalidateOptionsCache();
}

export async function isSetupDone(env: Env): Promise<boolean> {
  try {
    const row = await env.DB.prepare('SELECT id FROM setups LIMIT 1').first();
    return !!row;
  } catch {
    return false;
  }
}

export function parseBool(v: unknown, fallback = false): boolean {
  if (v == null || v === '') return fallback;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  return fallback;
}

export function buildStatusData(
  env: Env,
  opts: Record<string, string>,
  setup: boolean,
  startTime: number
) {
  const smsConfigured = !!(
    String(env.SMS_API_KEY || '').trim() && String(env.SMS_API_SECRET || '').trim()
  );
  return {
    version: VERSION,
    start_time: startTime,
    email_verification: parseBool(opts.EmailVerificationEnabled),
    /** 是否已配置 sms2 短信（发码/绑手机） */
    phone_verification: smsConfigured,
    phone_sms_enabled: smsConfigured,
    github_oauth: parseBool(opts.GitHubOAuthEnabled),
    github_client_id: opts.GitHubClientId || '',
    discord_oauth: parseBool(opts.DiscordOAuthEnabled),
    discord_client_id: opts.DiscordClientId || '',
    linuxdo_oauth: parseBool(opts.LinuxDOOAuthEnabled),
    linuxdo_client_id: opts.LinuxDOClientId || '',
    linuxdo_minimum_trust_level: Number(opts.LinuxDOMinimumTrustLevel || 0),
    telegram_oauth: parseBool(opts.TelegramOAuthEnabled),
    telegram_bot_name: opts.TelegramBotName || '',
    theme: 'default',
    system_name: opts.SystemName || env.SYSTEM_NAME || 'New API',
    logo: opts.Logo || '',
    footer_html: opts.Footer || '',
    wechat_qrcode: opts.WeChatAccountQRCodeImageURL || '',
    wechat_login: parseBool(opts.WeChatAuthEnabled),
    server_address: opts.ServerAddress || '',
    turnstile_check: parseBool(opts.TurnstileCheckEnabled),
    turnstile_site_key: opts.TurnstileSiteKey || '',
    docs_link: opts.DocsLink || 'https://docs.newapi.pro',
    quota_per_unit: Number(opts.QuotaPerUnit || 500000),
    display_in_currency: parseBool(opts.DisplayInCurrencyEnabled, true),
    quota_display_type: opts.QuotaDisplayType || 'USD',
    custom_currency_symbol: opts.CustomCurrencySymbol || '¥',
    custom_currency_exchange_rate: Number(opts.CustomCurrencyExchangeRate || 7.3),
    enable_batch_update: false,
    enable_drawing: parseBool(opts.DrawingEnabled, true),
    enable_task: parseBool(opts.TaskEnabled, true),
    enable_data_export: parseBool(opts.DataExportEnabled, true),
    data_export_default_time: opts.DataExportDefaultTime || 'hour',
    default_collapse_sidebar: parseBool(opts.DefaultCollapseSidebar),
    mj_notify_enabled: parseBool(opts.MjNotifyEnabled),
    chats: [],
    demo_site_enabled: parseBool(opts.DemoSiteEnabled),
    self_use_mode_enabled: parseBool(opts.SelfUseModeEnabled),
    register_enabled: parseBool(opts.RegisterEnabled, true),
    password_login_enabled: parseBool(opts.PasswordLoginEnabled, true),
    password_register_enabled: parseBool(opts.PasswordRegisterEnabled, true),
    default_use_auto_group: parseBool(opts.DefaultUseAutoGroup),
    usd_exchange_rate: Number(opts.USDExchangeRate || 7.3),
    price: Number(opts.Price || 7.3),
    stripe_unit_price: Number(opts.StripeUnitPrice || 0.002),
    api_info_enabled: parseBool(opts.ApiInfoEnabled),
    uptime_kuma_enabled: parseBool(opts.UptimeKumaEnabled),
    announcements_enabled: parseBool(opts.AnnouncementsEnabled),
    faq_enabled: parseBool(opts.FAQEnabled),
    HeaderNavModules: opts.HeaderNavModules || '',
    SidebarModulesAdmin: opts.SidebarModulesAdmin || '',
    oidc_enabled: parseBool(opts.OIDCEnabled),
    oidc_client_id: opts.OIDCClientId || '',
    oidc_authorization_endpoint: opts.OIDCAuthorizationEndpoint || '',
    oidc_display_name: opts.OIDCDisplayName || 'OIDC',
    passkey_login: parseBool(opts.PasskeyEnabled),
    passkey_display_name: opts.PasskeyDisplayName || '',
    passkey_rp_id: opts.PasskeyRPID || '',
    passkey_origins: opts.PasskeyOrigins || '',
    passkey_allow_insecure: parseBool(opts.PasskeyAllowInsecure),
    passkey_user_verification: opts.PasskeyUserVerification || 'preferred',
    passkey_attachment: opts.PasskeyAttachment || '',
    setup,
    user_agreement_enabled: !!(opts.UserAgreement || ''),
    privacy_policy_enabled: !!(opts.PrivacyPolicy || ''),
    checkin_enabled: parseBool(opts.CheckinEnabled),
  };
}
