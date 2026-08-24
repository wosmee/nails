# NailMood Cloudflare API

## Local checks

```sh
npm install
npm test
npx wrangler deploy --dry-run
```

## Robokassa setup

1. Apply D1 migrations: `npx wrangler d1 migrations apply nailmood --remote`.
2. Store these values only as Worker secrets. Do not add them to Git, Pages assets, the Telegram bot, or chat:

```sh
npx wrangler secret put ROBOKASSA_MERCHANT_LOGIN
npx wrangler secret put ROBOKASSA_PASSWORD_1
npx wrangler secret put ROBOKASSA_PASSWORD_2
```

3. Deploy the Worker: `npx wrangler deploy`.
4. In the Robokassa merchant settings select `SHA-256` and configure:

```text
ResultURL:  https://nailmood-api.vinogradrossii.workers.dev/webhooks/robokassa
Result method: POST
SuccessURL: https://nailmood-site.vinogradrossii.workers.dev/?payment=success
Success method: GET
FailURL:    https://nailmood-site.vinogradrossii.workers.dev/?payment=fail
Fail method: GET
```

5. Enable test mode, make one test payment, and confirm that the callback returns exactly `OK<InvId>`. Only then request/enable production payments and make one real low-value payment.

The browser sends only a `productId`. The Worker selects the product, price, discount, expiry and generation count; writes the pending order; generates a hosted Robokassa URL signed with Password #1; and returns that URL. The browser never receives a password.

`POST /webhooks/robokassa` validates `OutSum`, `InvId`, `SignatureValue` and all sorted `Shp_*` parameters with Password #2. It validates the local pending order and exact amount, atomically marks it paid and grants one entitlement, then returns plain text `OK<InvId>`. Repeated callbacks return the same success acknowledgement without granting access again. Browser redirects do not grant access.

## Product mapping

- `Старт`: 5 generations, 3 days, 35 RUB; master price 20 RUB.
- `Любитель`: 10 generations, 3 days, 50 RUB; master price 35 RUB.
- `Start`: 5 generations/day, 30 days, 149 RUB; master price 110 RUB.
- `Pro`: 8 generations/day, 30 days, 199 RUB; master price 149 RUB.
- `Premium`: 11 generations/day, 30 days, 259 RUB; master price 205 RUB.

The 30-day products are one-time purchases with no automatic renewal.
