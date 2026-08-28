-- Recharge links: the "Add Funds" buttons on the wallet page.
--
-- Each row is one amount button that opens an external purchase URL. This
-- deployment has no payment gateway wired up (no Stripe/Creem/epay keys), so
-- these links are the only way the wallet page can offer a top-up route, and
-- the Payment Gateway → Recharge Links settings page edits them.
--
-- The table was missing entirely, so GET /api/user/recharge-links had nothing
-- to serve; combined with the route falling through to /user/:id it surfaced as
-- "用户不存在" whenever the wallet page was opened.
CREATE TABLE IF NOT EXISTS recharge_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  amount INTEGER NOT NULL DEFAULT 0,
  amount_label TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_time INTEGER NOT NULL DEFAULT 0,
  updated_time INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_recharge_links_sort ON recharge_links(sort_order);
