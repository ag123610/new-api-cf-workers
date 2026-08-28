-- New API JS — Cloudflare D1 schema (SQLite)

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password TEXT NOT NULL DEFAULT '',
  display_name TEXT DEFAULT '',
  role INTEGER NOT NULL DEFAULT 1,
  status INTEGER NOT NULL DEFAULT 1,
  email TEXT DEFAULT '',
  github_id TEXT DEFAULT '',
  discord_id TEXT DEFAULT '',
  oidc_id TEXT DEFAULT '',
  wechat_id TEXT DEFAULT '',
  telegram_id TEXT DEFAULT '',
  linux_do_id TEXT DEFAULT '',
  access_token TEXT,
  quota INTEGER NOT NULL DEFAULT 0,
  used_quota INTEGER NOT NULL DEFAULT 0,
  request_count INTEGER NOT NULL DEFAULT 0,
  "group" TEXT NOT NULL DEFAULT 'default',
  aff_code TEXT,
  aff_count INTEGER NOT NULL DEFAULT 0,
  aff_quota INTEGER NOT NULL DEFAULT 0,
  aff_history INTEGER NOT NULL DEFAULT 0,
  inviter_id INTEGER NOT NULL DEFAULT 0,
  setting TEXT DEFAULT '',
  remark TEXT DEFAULT '',
  stripe_customer TEXT DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  last_login_at INTEGER NOT NULL DEFAULT 0,
  auth_version INTEGER NOT NULL DEFAULT 1,
  deleted_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_aff_code ON users(aff_code);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_access_token ON users(access_token) WHERE access_token IS NOT NULL;

CREATE TABLE IF NOT EXISTS user_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sid TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  user_auth_version INTEGER NOT NULL DEFAULT 1,
  status INTEGER NOT NULL DEFAULT 1,
  refresh_hash TEXT NOT NULL,
  login_method TEXT DEFAULT 'password',
  ip TEXT DEFAULT '',
  user_agent TEXT DEFAULT '',
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoke_reason TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_status ON user_sessions(status);

CREATE TABLE IF NOT EXISTS tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  "key" TEXT NOT NULL UNIQUE,
  status INTEGER NOT NULL DEFAULT 1,
  name TEXT DEFAULT '',
  created_time INTEGER NOT NULL DEFAULT 0,
  accessed_time INTEGER NOT NULL DEFAULT 0,
  expired_time INTEGER NOT NULL DEFAULT -1,
  remain_quota INTEGER NOT NULL DEFAULT 0,
  unlimited_quota INTEGER NOT NULL DEFAULT 0,
  model_limits_enabled INTEGER NOT NULL DEFAULT 0,
  model_limits TEXT DEFAULT '',
  allow_ips TEXT DEFAULT '',
  used_quota INTEGER NOT NULL DEFAULT 0,
  "group" TEXT DEFAULT '',
  cross_group_retry INTEGER NOT NULL DEFAULT 0,
  auto_groups TEXT DEFAULT '',
  deleted_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_tokens_user_id ON tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_tokens_name ON tokens(name);

CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type INTEGER NOT NULL DEFAULT 0,
  "key" TEXT NOT NULL DEFAULT '',
  openai_organization TEXT,
  test_model TEXT,
  status INTEGER NOT NULL DEFAULT 1,
  name TEXT DEFAULT '',
  weight INTEGER DEFAULT 0,
  created_time INTEGER NOT NULL DEFAULT 0,
  test_time INTEGER NOT NULL DEFAULT 0,
  response_time INTEGER NOT NULL DEFAULT 0,
  base_url TEXT DEFAULT '',
  other TEXT DEFAULT '',
  balance REAL NOT NULL DEFAULT 0,
  balance_updated_time INTEGER NOT NULL DEFAULT 0,
  models TEXT DEFAULT '',
  "group" TEXT NOT NULL DEFAULT 'default',
  used_quota INTEGER NOT NULL DEFAULT 0,
  model_mapping TEXT,
  status_code_mapping TEXT DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 0,
  auto_ban INTEGER NOT NULL DEFAULT 1,
  other_info TEXT DEFAULT '',
  tag TEXT,
  setting TEXT,
  param_override TEXT,
  header_override TEXT,
  remark TEXT,
  channel_info TEXT DEFAULT '{}',
  settings TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_channels_name ON channels(name);
CREATE INDEX IF NOT EXISTS idx_channels_tag ON channels(tag);
CREATE INDEX IF NOT EXISTS idx_channels_status ON channels(status);

CREATE TABLE IF NOT EXISTS abilities (
  "group" TEXT NOT NULL,
  model TEXT NOT NULL,
  channel_id INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 0,
  weight INTEGER NOT NULL DEFAULT 0,
  tag TEXT,
  PRIMARY KEY ("group", model, channel_id)
);

CREATE INDEX IF NOT EXISTS idx_abilities_channel ON abilities(channel_id);
CREATE INDEX IF NOT EXISTS idx_abilities_enabled ON abilities(enabled);

CREATE TABLE IF NOT EXISTS options (
  "key" TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS setups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version TEXT NOT NULL DEFAULT '',
  initialized_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  type INTEGER NOT NULL DEFAULT 0,
  content TEXT DEFAULT '',
  username TEXT DEFAULT '',
  token_name TEXT DEFAULT '',
  model_name TEXT DEFAULT '',
  quota INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  use_time INTEGER NOT NULL DEFAULT 0,
  is_stream INTEGER NOT NULL DEFAULT 0,
  channel INTEGER NOT NULL DEFAULT 0,
  token_id INTEGER NOT NULL DEFAULT 0,
  "group" TEXT DEFAULT '',
  ip TEXT DEFAULT '',
  request_id TEXT DEFAULT '',
  upstream_request_id TEXT DEFAULT '',
  other TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_logs_user_id ON logs(user_id);
CREATE INDEX IF NOT EXISTS idx_logs_created_at ON logs(created_at);
CREATE INDEX IF NOT EXISTS idx_logs_type ON logs(type);
CREATE INDEX IF NOT EXISTS idx_logs_model_name ON logs(model_name);
CREATE INDEX IF NOT EXISTS idx_logs_token_id ON logs(token_id);
CREATE INDEX IF NOT EXISTS idx_logs_channel ON logs(channel);

CREATE TABLE IF NOT EXISTS redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL DEFAULT 0,
  "key" TEXT NOT NULL UNIQUE,
  status INTEGER NOT NULL DEFAULT 1,
  name TEXT DEFAULT '',
  quota INTEGER NOT NULL DEFAULT 100,
  created_time INTEGER NOT NULL DEFAULT 0,
  redeemed_time INTEGER NOT NULL DEFAULT 0,
  used_user_id INTEGER NOT NULL DEFAULT 0,
  expired_time INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER
);

CREATE TABLE IF NOT EXISTS quota_data (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL DEFAULT 0,
  username TEXT DEFAULT '',
  model_name TEXT DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  token_used INTEGER NOT NULL DEFAULT 0,
  count INTEGER NOT NULL DEFAULT 0,
  quota INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_quota_data_user ON quota_data(user_id);
CREATE INDEX IF NOT EXISTS idx_quota_data_created ON quota_data(created_at);

CREATE TABLE IF NOT EXISTS vendors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT '',
  description TEXT DEFAULT '',
  icon TEXT DEFAULT '',
  status INTEGER NOT NULL DEFAULT 1,
  created_time INTEGER NOT NULL DEFAULT 0,
  updated_time INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS models (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model_name TEXT NOT NULL DEFAULT '',
  description TEXT DEFAULT '',
  icon TEXT DEFAULT '',
  tags TEXT DEFAULT '',
  vendor_id INTEGER NOT NULL DEFAULT 0,
  endpoints TEXT DEFAULT '',
  status INTEGER NOT NULL DEFAULT 1,
  name_rule INTEGER NOT NULL DEFAULT 0,
  sync_official INTEGER NOT NULL DEFAULT 0,
  created_time INTEGER NOT NULL DEFAULT 0,
  updated_time INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_models_name ON models(model_name);

CREATE TABLE IF NOT EXISTS prefill_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT '',
  description TEXT DEFAULT '',
  items TEXT DEFAULT '[]',
  type TEXT DEFAULT '',
  created_time INTEGER NOT NULL DEFAULT 0,
  updated_time INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS two_fas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE,
  secret TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 0,
  backup_codes TEXT DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS auth_flows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL,
  user_id INTEGER NOT NULL DEFAULT 0,
  payload TEXT DEFAULT '',
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS midjourneys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code INTEGER DEFAULT 0,
  user_id INTEGER DEFAULT 0,
  action TEXT DEFAULT '',
  mj_id TEXT DEFAULT '',
  prompt TEXT DEFAULT '',
  prompt_en TEXT DEFAULT '',
  description TEXT DEFAULT '',
  state TEXT DEFAULT '',
  submit_time INTEGER DEFAULT 0,
  start_time INTEGER DEFAULT 0,
  finish_time INTEGER DEFAULT 0,
  image_url TEXT DEFAULT '',
  status TEXT DEFAULT '',
  progress TEXT DEFAULT '',
  fail_reason TEXT DEFAULT '',
  channel_id INTEGER DEFAULT 0,
  quota INTEGER DEFAULT 0,
  buttons TEXT DEFAULT '',
  properties TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER DEFAULT 0,
  updated_at INTEGER DEFAULT 0,
  task_id TEXT DEFAULT '',
  platform TEXT DEFAULT '',
  user_id INTEGER DEFAULT 0,
  "group" TEXT DEFAULT '',
  channel_id INTEGER DEFAULT 0,
  quota INTEGER DEFAULT 0,
  action TEXT DEFAULT '',
  status TEXT DEFAULT '',
  fail_reason TEXT DEFAULT '',
  submit_time INTEGER DEFAULT 0,
  start_time INTEGER DEFAULT 0,
  finish_time INTEGER DEFAULT 0,
  progress TEXT DEFAULT '',
  properties TEXT DEFAULT '',
  data TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id);
CREATE INDEX IF NOT EXISTS idx_tasks_task_id ON tasks(task_id);

CREATE TABLE IF NOT EXISTS topups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL DEFAULT 0,
  amount INTEGER NOT NULL DEFAULT 0,
  money REAL NOT NULL DEFAULT 0,
  trade_no TEXT DEFAULT '',
  payment_method TEXT DEFAULT '',
  create_time INTEGER NOT NULL DEFAULT 0,
  complete_time INTEGER NOT NULL DEFAULT 0,
  status TEXT DEFAULT 'pending'
);

CREATE INDEX IF NOT EXISTS idx_topups_user ON topups(user_id);
CREATE INDEX IF NOT EXISTS idx_topups_trade ON topups(trade_no);

CREATE TABLE IF NOT EXISTS checkins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  checkin_date TEXT NOT NULL,
  quota INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE(user_id, checkin_date)
);

CREATE TABLE IF NOT EXISTS subscription_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT DEFAULT '',
  price REAL DEFAULT 0,
  currency TEXT DEFAULT 'USD',
  duration_unit TEXT DEFAULT 'month',
  duration_value INTEGER DEFAULT 1,
  total_amount INTEGER DEFAULT 0,
  upgrade_group TEXT DEFAULT '',
  status INTEGER DEFAULT 1,
  sort_order INTEGER DEFAULT 0,
  metadata TEXT DEFAULT '',
  created_at INTEGER DEFAULT 0,
  updated_at INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  plan_id INTEGER NOT NULL,
  amount INTEGER DEFAULT 0,
  amount_used INTEGER DEFAULT 0,
  start_time INTEGER DEFAULT 0,
  end_time INTEGER DEFAULT 0,
  status INTEGER DEFAULT 1,
  created_at INTEGER DEFAULT 0,
  updated_at INTEGER DEFAULT 0
);
