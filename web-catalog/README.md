# NailMood website

The public NailMood catalogue is built from the working SQLite database and deployed as Cloudflare Worker Assets.

## Local check

```bash
cd E:/nails/web-catalog
E:/nails/.venv311/Scripts/python.exe build_catalog.py
node --check dist/app.js
```

## Deploy

```bash
cd E:/nails/web-catalog
npx wrangler deploy --config wrangler-site.toml
```

The public address is `https://nailmood-site.vinogradrossii.workers.dev/`.

The static website contains no AI, Telegram, or payment secrets. When opened through Telegram Web App it calls the API Worker to create an order using only a server-validated product ID; the API returns a signed hosted Robokassa payment URL. Payment confirmation and access fulfilment are handled only by the API Worker's Robokassa callback.

Public documents on the same resource:

- `offer.html`: digital-service offer, seller details, current RUB tariffs and payment terms.
- `terms.html`: access period, technical failure handling, cancellation and refund procedure.
- `privacy.html`: personal-data processing and payment-data boundary.
