import { describe, expect, it } from "vitest";
import { verifyTelegramInitData } from "../src/index.js";

describe("Telegram Web App authentication", () => {
  it("rejects missing Telegram init data", async () => {
    await expect(verifyTelegramInitData("", "bot-token")).rejects.toThrow("Invalid Telegram init data");
  });
});
