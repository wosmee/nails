// Shared real-SQL harness: node:sqlite executing the REAL migration files in
// production order behind a D1-compatible facade. Used by tests that must
// prove SQL behaviour (placeholder counts, changes() gates, CHECK
// constraints), which the non-executing dbMock cannot catch (audit F-N3-04).
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
// 0007_website_support_requests.sql was applied in prod after 0012; keep the
// audited order (tmp/audit-2026-10-18/repro/billing-harness.mjs) and append any
// future migration files alphabetically so the harness does not silently skip them.
export const PROD_ORDER = [
  "0001_init.sql", "0002_favorites_collections.sql", "0003_free_generations.sql",
  "0004_robokassa_orders.sql", "0005_payment_receipts.sql", "0006_admin_catalog.sql",
  "0007_public_catalog.sql", "0008_request_rate_limits.sql", "0009_analytics_events.sql",
  "0010_admin_users.sql", "0011_critical_alerts.sql", "0012_idempotent_operations.sql",
  "0007_website_support_requests.sql", "0013_rate_limits_cleanup.sql",
  "0014_remove_collections.sql", "0015_subscription_daily_allowance.sql",
  "0016_orders_refunded_status.sql",
];

export function migrationFiles() {
  const present = fs.readdirSync(MIGRATIONS_DIR).filter(name => name.endsWith(".sql"));
  const unknown = PROD_ORDER.filter(name => !present.includes(name));
  if (unknown.length) throw new Error(`Migrations removed but still listed in PROD_ORDER: ${unknown.join(", ")}`);
  const extra = present.filter(name => !PROD_ORDER.includes(name)).sort();
  return [...PROD_ORDER, ...extra];
}

const normalize = value => (value === undefined ? null : value);

class BoundStatement {
  constructor(sqlite, sql, args) {
    this.sqlite = sqlite;
    this.sql = sql;
    this.args = args.map(normalize);
  }
  runSync() {
    const result = this.sqlite.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
  }
  async run() { return this.runSync(); }
  async first() {
    const row = this.sqlite.prepare(this.sql).get(...this.args);
    return row === undefined ? null : row;
  }
  async all() { return { results: this.sqlite.prepare(this.sql).all(...this.args), success: true }; }
}

// D1-compatible facade over node:sqlite: batch is one transaction, meta.changes
// comes from real execution, and any statement error rolls the whole batch back.
export class RealSqlD1 {
  constructor(sqlite) { this.sqlite = sqlite; }
  prepare(sql) {
    const statement = new BoundStatement(this.sqlite, sql, []);
    statement.bind = (...args) => new BoundStatement(this.sqlite, sql, args);
    return statement;
  }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try {
      const results = statements.map(statement => statement.runSync());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

export function createDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of migrationFiles()) sqlite.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
  return new RealSqlD1(sqlite);
}
