-- Phone bind + SMS verification codes (sms2)

ALTER TABLE users ADD COLUMN phone TEXT DEFAULT '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone
  ON users(phone)
  WHERE phone IS NOT NULL AND phone != '' AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS sms_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  phone TEXT NOT NULL,
  code TEXT NOT NULL,
  purpose TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sms_codes_phone ON sms_codes(phone);
CREATE INDEX IF NOT EXISTS idx_sms_codes_user ON sms_codes(user_id);
CREATE INDEX IF NOT EXISTS idx_sms_codes_lookup
  ON sms_codes(phone, purpose, used, expires_at);
