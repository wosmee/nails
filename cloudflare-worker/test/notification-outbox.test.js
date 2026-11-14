// Retry-очередь уведомлений модераторам: провал Telegram-вызова больше не
// теряется — строка уходит в notification_outbox, минутный cron повторяет.
import { describe, expect, it } from "vitest";
import { processNotificationOutbox } from "../src/index.js";
import { enqueueReviewNotification } from "../src/bot-main.js";
import { createDb } from "./real-sql-harness.mjs";

const SUPPORT_TOKEN = "3000:TESTSUPPORT";
const MASTER_TOKEN = "2000:TESTMASTER";
const OWNER_ID = "673947355";

function makeFetcher({ supportOk = true, masterOk = true }) {
  const sends = [];
  const fetcher = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/sendMessage")) {
      const payload = JSON.parse(init.body || "{}");
      sends.push({ url: u, payload });
      if (u.includes(SUPPORT_TOKEN) && !supportOk) return new Response("boom", { status: 502 });
      if (u.includes(MASTER_TOKEN) && !masterOk) return new Response("boom", { status: 502 });
      return Response.json({ ok: true, result: { message_id: 1, chat: { id: OWNER_ID } } });
    }
    return Response.json({ ok: true, result: true });
  };
  return { fetcher, sends };
}

function envFor(db, opts = {}) {
  const { fetcher, sends } = makeFetcher(opts);
  return {
    DB: db,
    ADMIN_TELEGRAM_USER_ID: OWNER_ID,
    SUPPORT_REVIEW_BOT_TOKEN: SUPPORT_TOKEN,
    MASTER_REVIEW_BOT_TOKEN: MASTER_TOKEN,
    FETCH: fetcher,
    sends,
  };
}

describe("notification outbox", () => {
  it("enqueues a pending row and does not duplicate the same request", async () => {
    const db = createDb();
    await enqueueReviewNotification(db, "support", 51, { text: "Обращение", keyboard: null });
    await enqueueReviewNotification(db, "support", 51, { text: "Обращение повторно", keyboard: null });
    const rows = await db.prepare("SELECT COUNT(*) AS n FROM notification_outbox WHERE kind='support' AND request_id=51").first();
    expect(rows.n).toBe(1);
    const row = await db.prepare("SELECT status,attempts FROM notification_outbox WHERE request_id=51").first();
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
  });

  it("cron delivers a pending notification and marks it sent", async () => {
    const db = createDb();
    await enqueueReviewNotification(db, "support", 52, { text: "Доставь меня", keyboard: null });
    const env = envFor(db);
    await processNotificationOutbox(env);
    const row = await db.prepare("SELECT status,sent_at FROM notification_outbox WHERE request_id=52").first();
    expect(row.status).toBe("sent");
    expect(row.sent_at).toBeTruthy();
    expect(env.sends.some(c => c.url.includes(SUPPORT_TOKEN))).toBe(true);
  });

  it("keeps pending and bumps attempts when delivery fails", async () => {
    const db = createDb();
    await enqueueReviewNotification(db, "support", 53, { text: "Не доставится", keyboard: null });
    const env = envFor(db, { supportOk: false });
    await processNotificationOutbox(env);
    const row = await db.prepare("SELECT status,attempts FROM notification_outbox WHERE request_id=53").first();
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);
  });

  it("marks dead after reaching max attempts", async () => {
    const db = createDb();
    await db.prepare("INSERT INTO notification_outbox (kind,request_id,payload_json,attempts,max_attempts,status) VALUES ('master',99,'{}',9,10,'pending')").run();
    const env = envFor(db, { masterOk: false });
    await processNotificationOutbox(env);
    const row = await db.prepare("SELECT status,attempts FROM notification_outbox WHERE request_id=99").first();
    expect(row.status).toBe("dead");
    expect(row.attempts).toBe(10);
  });

  it("routes kind to the correct bot token", async () => {
    const db = createDb();
    await enqueueReviewNotification(db, "master", 60, { text: "Заявка мастера", keyboard: null });
    const env = envFor(db);
    await processNotificationOutbox(env);
    expect(env.sends.some(c => c.url.includes(MASTER_TOKEN))).toBe(true);
    expect(env.sends.some(c => c.url.includes(SUPPORT_TOKEN))).toBe(false);
  });
});
