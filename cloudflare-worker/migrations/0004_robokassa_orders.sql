PRAGMA defer_foreign_keys = ON;

CREATE TABLE orders_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  product_type TEXT NOT NULL CHECK (product_type IN ('package', 'subscription')),
  product_name TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL DEFAULT 'RUB',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'cancelled', 'failed')),
  provider TEXT NOT NULL DEFAULT 'robokassa',
  provider_payment_id TEXT UNIQUE,
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT
);

INSERT INTO orders_new (id, user_id, product_type, product_name, amount_minor, currency, status, provider, provider_payment_id, idempotency_key, created_at, paid_at)
SELECT id, user_id, product_type, product_name, amount_minor, currency, status, provider, provider_payment_id, idempotency_key, created_at, paid_at
FROM orders;

DROP TABLE orders;
ALTER TABLE orders_new RENAME TO orders;
