-- Seed the vendor list used by the model editor's "Vendor" dropdown.
--
-- `vendors` starts empty, and nothing in this deployment fills it: the upstream
-- "sync from official source" path is a stub here, so the dropdown had no
-- options at all and a model could never be given a vendor (its icon and the
-- model plaza's vendor filter both depend on it).
--
-- Names and icon keys match the upstream project so a model's icon resolves
-- against the same @lobehub/icons keys the dashboard bundles.
INSERT OR IGNORE INTO vendors (id, name, description, icon, status, created_time, updated_time)
VALUES
  (1,  'OpenAI',    '',  'OpenAI',       1, unixepoch(), unixepoch()),
  (2,  'Anthropic', '',  'Claude.Color', 1, unixepoch(), unixepoch()),
  (3,  'DeepSeek',  '',  'DeepSeek.Color', 1, unixepoch(), unixepoch()),
  (4,  '阿里巴巴',   '',  'Qwen.Color',   1, unixepoch(), unixepoch()),
  (5,  'xAI',       '',  'XAI',          1, unixepoch(), unixepoch()),
  (6,  '智谱',       '',  'Zhipu.Color',  1, unixepoch(), unixepoch()),
  (7,  'MiniMax',   '',  'Minimax.Color', 1, unixepoch(), unixepoch()),
  (8,  'Moonshot',  '',  'Moonshot',     1, unixepoch(), unixepoch()),
  (9,  'Google',    '',  'Gemini.Color', 1, unixepoch(), unixepoch()),
  (10, '快手',       '',  'Kling.Color',  1, unixepoch(), unixepoch()),
  (11, 'Meta',      '',  'Ollama',       1, unixepoch(), unixepoch());
