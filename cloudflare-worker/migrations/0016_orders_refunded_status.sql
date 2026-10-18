-- Refund support (F-011): orders.status must accept 'refunded'. SQLite cannot
-- edit a CHECK constraint in place, so the table is rebuilt.
--
-- Rebuild shape: copy to a backup, drop, recreate with the SAME name, copy
-- back (SQLite's 12-step procedure for foreign-key-enabled databases). The
-- 0004-style orders_new/rename pattern is NOT safe here: prod rows in
-- payment_receipts.order_id and entitlements.order_id reference orders, and a
-- deferred DROP violation is only cleared when rows return to a table with
-- the original name — renaming orders_new leaves the violations pending and
-- the migration transaction fails at COMMIT with FOREIGN KEY constraint
-- failed (verified locally on node:sqlite with foreign_keys=ON).
--
-- Column order matches the current prod schema exactly (checkout_url was
-- appended last by 0012), so `SELECT *` copies cleanly.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE orders_backup AS SELECT * FROM orders;

DROP TABLE orders;

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  product_type TEXT NOT NULL CHECK (product_type IN ('package', 'subscription')),
  product_name TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL DEFAULT 'RUB',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'cancelled', 'failed', 'refunded')),
  provider TEXT NOT NULL DEFAULT 'yookassa',
  provider_payment_id TEXT UNIQUE,
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT,
  checkout_url TEXT
);

INSERT INTO orders SELECT * FROM orders_backup;

DROP TABLE orders_backup;

-- Recreated after the rebuild: the unique partial index from 0012. Inline
-- constraints (PK, provider_payment_id UNIQUE, idempotency_key UNIQUE) are
-- part of the table definition above.
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_one_pending_checkout
  ON orders(user_id, product_type, product_name, provider)
  WHERE status = 'pending';
