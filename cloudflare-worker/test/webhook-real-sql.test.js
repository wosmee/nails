// Regression tests that execute the REAL SQL of handleYooKassaWebhook against
// the production schema (node:sqlite + all migrations in prod order). The
// dbMock in payments.test.js never runs SQL, which is why the broken
// placeholder counts of F-017 stayed invisible there.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { handleYooKassaWebhook } from "../src/index.js";
import { createDb } from "./real-sql-harness.mjs";

async function seedOrder(db, { paymentId, amountMinor = 3500, productType = "package", productName = "Старт", status = "pending" }) {
  const userId = randomUUID();
  const orderId = randomUUID();
  await db.prepare("INSERT INTO users (id,telegram_id,role) VALUES (?,?,?)").bind(userId, `tg-${orderId.slice(0, 12)}`, "user").run();
  await db.prepare("INSERT INTO orders (id,user_id,product_type,product_name,amount_minor,currency,provider,idempotency_key,provider_payment_id) VALUES (?,?,?,?,?,?,?,?,?)")
    .bind(orderId, userId, productType, productName, amountMinor, "RUB", "yookassa", randomUUID(), paymentId).run();
  if (status !== "pending") await db.prepare("UPDATE orders SET status=?,paid_at=datetime('now') WHERE id=?").bind(status, orderId).run();
  return { userId, orderId };
}

function webhookRequest(event, paymentId) {
  return new Request("https://api.example/webhooks/yookassa", {
    method: "POST",
    headers: { "CF-Connecting-IP": "203.0.113.10", "content-type": "application/json" },
    body: JSON.stringify({ type: "notification", event, object: { id: paymentId } }),
  });
}

const fetcherFor = payment => async () => ({ ok: true, status: 200, json: async () => payment });
const CONFIG = { shopId: "shop-test", secretKey: "secret-test" };
const succeededPayment = (paymentId, orderId, productId = "package-starter") => ({
  id: paymentId, status: "succeeded", amount: { value: "35.00", currency: "RUB" },
  metadata: { order_id: orderId, product_id: productId },
});

describe("YooKassa webhook against the real SQL schema", () => {
  it("fulfills payment.succeeded end to end (F-017 regression)", async () => {
    const db = createDb();
    const paymentId = `pay-${randomUUID()}`;
    const { userId, orderId } = await seedOrder(db, { paymentId });

    const response = await handleYooKassaWebhook(db, webhookRequest("payment.succeeded", paymentId), {
      ...CONFIG, fetcher: fetcherFor(succeededPayment(paymentId, orderId)),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    const order = await db.prepare("SELECT status,paid_at FROM orders WHERE id=?").bind(orderId).first();
    expect(order.status).toBe("paid");
    expect(order.paid_at).toBeTruthy();
    const entitlement = await db.prepare("SELECT generations_total,generations_remaining,source,expires_at FROM entitlements WHERE order_id=?").bind(orderId).first();
    expect(entitlement.generations_total).toBe(5);
    expect(entitlement.generations_remaining).toBe(5);
    expect(entitlement.source).toBe("yookassa");
    expect(entitlement.expires_at).toBeTruthy();
    const receipt = await db.prepare("SELECT user_id FROM payment_receipts WHERE order_id=?").bind(orderId).first();
    expect(receipt.user_id).toBe(userId);
    const analytics = await db.prepare("SELECT event_type FROM analytics_events WHERE user_id=? AND event_type='payment_succeeded'").bind(userId).first();
    expect(analytics?.event_type).toBe("payment_succeeded");
  });

  it("revokes access and marks the order refunded on payment.refunded", async () => {
    const db = createDb();
    const paymentId = `pay-${randomUUID()}`;
    const { orderId } = await seedOrder(db, { paymentId });
    const payment = succeededPayment(paymentId, orderId);
    const paid = await handleYooKassaWebhook(db, webhookRequest("payment.succeeded", paymentId), { ...CONFIG, fetcher: fetcherFor(payment) });
    expect(paid.status).toBe(200);

    const response = await handleYooKassaWebhook(db, webhookRequest("payment.refunded", paymentId), {
      ...CONFIG, fetcher: fetcherFor({ ...payment, refunded_amount: { value: "35.00", currency: "RUB" } }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    const order = await db.prepare("SELECT status FROM orders WHERE id=?").bind(orderId).first();
    expect(order.status).toBe("refunded");
    const entitlement = await db.prepare("SELECT generations_remaining, expires_at <= datetime('now') AS expired FROM entitlements WHERE order_id=?").bind(orderId).first();
    expect(entitlement.generations_remaining).toBe(0);
    expect(Number(entitlement.expired)).toBe(1);
    const event = await db.prepare("SELECT event_type FROM webhook_events WHERE id=?").bind(`yookassa:refund:${paymentId}`).first();
    expect(event?.event_type).toBe("payment.refunded");
  });

  it("ignores a duplicate payment.refunded delivery", async () => {
    const db = createDb();
    const paymentId = `pay-${randomUUID()}`;
    const { orderId } = await seedOrder(db, { paymentId });
    const payment = succeededPayment(paymentId, orderId);
    await handleYooKassaWebhook(db, webhookRequest("payment.succeeded", paymentId), { ...CONFIG, fetcher: fetcherFor(payment) });
    const refunded = { ...payment, refunded_amount: { value: "35.00", currency: "RUB" } };
    const first = await handleYooKassaWebhook(db, webhookRequest("payment.refunded", paymentId), { ...CONFIG, fetcher: fetcherFor(refunded) });
    expect(first.status).toBe(200);

    const second = await handleYooKassaWebhook(db, webhookRequest("payment.refunded", paymentId), { ...CONFIG, fetcher: fetcherFor(refunded) });

    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true });
    const events = await db.prepare("SELECT COUNT(*) AS n FROM webhook_events WHERE event_type='payment.refunded'").first();
    expect(Number(events.n)).toBe(1);
    const order = await db.prepare("SELECT status FROM orders WHERE id=?").bind(orderId).first();
    expect(order.status).toBe("refunded");
  });

  it("rejects a refund for an order that was never paid", async () => {
    const db = createDb();
    const paymentId = `pay-${randomUUID()}`;
    const { orderId } = await seedOrder(db, { paymentId });

    const response = await handleYooKassaWebhook(db, webhookRequest("payment.refunded", paymentId), {
      ...CONFIG, fetcher: fetcherFor({ ...succeededPayment(paymentId, orderId), refunded_amount: { value: "35.00", currency: "RUB" } }),
    });

    expect(response.status).toBe(409);
    const order = await db.prepare("SELECT status FROM orders WHERE id=?").bind(orderId).first();
    expect(order.status).toBe("pending");
    const events = await db.prepare("SELECT COUNT(*) AS n FROM webhook_events WHERE event_type='payment.refunded'").first();
    expect(Number(events.n)).toBe(0);
  });

  it("rejects a refund the provider has not actually issued", async () => {
    const db = createDb();
    const paymentId = `pay-${randomUUID()}`;
    const { orderId } = await seedOrder(db, { paymentId, status: "paid" });

    const response = await handleYooKassaWebhook(db, webhookRequest("payment.refunded", paymentId), {
      ...CONFIG, fetcher: fetcherFor(succeededPayment(paymentId, orderId)),
    });

    expect(response.status).toBe(409);
    const order = await db.prepare("SELECT status FROM orders WHERE id=?").bind(orderId).first();
    expect(order.status).toBe("paid");
  });
});
