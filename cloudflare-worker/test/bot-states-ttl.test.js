import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import { createDb } from "./real-sql-harness.mjs";

describe("bot_states TTL cleanup", () => {
  it("deletes bot_states older than 30 days in nightly cron", async () => {
    const db = createDb();
    // Вставляем старое состояние (31 день назад)
    await db.prepare(
      "INSERT INTO bot_states (bot,user_id,state_json,updated_at) VALUES ('main',12345,'{}',datetime('now','-31 days'))"
    ).run();
    // И свежее
    await db.prepare(
      "INSERT INTO bot_states (bot,user_id,state_json,updated_at) VALUES ('main',99999,'{}',datetime('now'))"
    ).run();

    await worker.scheduled({ cron: "17 3 * * *" }, { DB: db }, { waitUntil() {} });

    const old = await db.prepare("SELECT 1 FROM bot_states WHERE user_id=12345").first();
    const fresh = await db.prepare("SELECT 1 FROM bot_states WHERE user_id=99999").first();
    expect(old).toBeNull();
    expect(fresh).toBeTruthy();
  });
});
