// Сухой прогон экспорта SQLite -> D1: реальная схема D1 (harness проекта,
// прод-порядок миграций) + tmp/export/*.sql. Сверяет счётчики с локальной БД,
// нормализацию ролей M-02, маппинг favorites и идемпотентность второго прогона.
// Запуск: node tools/verify_d1_export.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDb } from "../cloudflare-worker/test/real-sql-harness.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXP = path.join(ROOT, "tmp", "export");
const db = createDb().sqlite;

const report = JSON.parse(fs.readFileSync(path.join(EXP, "report.json"), "utf8"));
const apply = () => {
  for (const f of report.files) db.exec(fs.readFileSync(path.join(EXP, f), "utf8"));
};
apply();

const expected = {
  designs: 245, master_requests: 8, bot_support_requests: 17, user_roles: 5,
  user_starts: 22, news_deliveries: 17, bot_menu_messages: 14, favorites: 10,
};
let fail = 0;
const check = (ok, label) => { console.log(`${ok ? "OK " : "FAIL"} ${label}`); if (!ok) fail++; };
for (const [table, want] of Object.entries(expected)) {
  const { c } = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
  check(Number(c) === want, `${table}: ${c} (ожидалось ${want})`);
}
const bad = db.prepare("SELECT COUNT(*) AS c FROM user_roles WHERE role NOT IN ('владелец','администратор','мастер','пользователь')").get();
check(bad.c === 0, `user_roles: все роли в модели M-02 (нарушений ${bad.c})`);
const orphan = db.prepare("SELECT COUNT(*) AS c FROM favorites f LEFT JOIN users u ON u.id=f.user_id WHERE u.id IS NULL").get();
check(orphan.c === 0, `favorites: сирот по users.id нет (${orphan.c})`);
apply(); // идемпотентность: второй прогон ничего не ломает и не дублирует
const d2 = db.prepare("SELECT COUNT(*) AS c FROM designs").get();
const f2 = db.prepare("SELECT COUNT(*) AS c FROM favorites").get();
check(d2.c === 245 && f2.c === 10, `идемпотентность второго прогона: designs=${d2.c}, favorites=${f2.c}`);
const row = db.prepare("SELECT id,title,ai_image_hash,catalog_kind,status FROM designs WHERE id=1").get();
console.log("sample designs id=1:", JSON.stringify(row));
process.exit(fail ? 1 : 0);
