import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyTelegramInitData } from "../src/index.js";

function signedInitData(telegramId, botToken, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams({ user: JSON.stringify({ id: telegramId }), auth_date: String(authDate) });
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const checkString = [...params.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${key}=${value}`).join("\n");
  params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
  return params.toString();
}

describe("Telegram Web App authentication", () => {
  const botToken = "bot-token";

  it("rejects missing Telegram init data", async () => {
    await expect(verifyTelegramInitData("", botToken)).rejects.toThrow("Invalid Telegram init data");
  });

  it("accepts freshly signed init data", async () => {
    const user = await verifyTelegramInitData(signedInitData(42, botToken), botToken);
    expect(user.id).toBe(42);
  });

  it("rejects init data signed with a stale auth_date beyond 15 minutes", async () => {
    const staleAuthDate = Math.floor(Date.now() / 1000) - 901;
    await expect(verifyTelegramInitData(signedInitData(42, botToken, staleAuthDate), botToken)).rejects.toThrow("Invalid Telegram init data");
  });

  it("rejects init data without auth_date", async () => {
    const params = new URLSearchParams({ user: JSON.stringify({ id: 42 }) });
    const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
    const checkString = [...params.entries()].sort().map(([key, value]) => `${key}=${value}`).join("\n");
    params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
    await expect(verifyTelegramInitData(params.toString(), botToken)).rejects.toThrow("Invalid Telegram init data");
  });
});
