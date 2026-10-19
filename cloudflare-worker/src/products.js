// Каталог продуктов (пакеты и подписки) — единый источник для сайта
// (/payments, /internal/generation-entitlement) и owner-грантов клиентского
// бота (/grant_package, /grant_subscription) с фазы 3 миграции.
export const PRODUCTS = {
  "package-starter": { type: "package", name: "Старт", amountMinor: 3500, masterAmountMinor: 2500, generations: 5, durationDays: 3 },
  "package-fan": { type: "package", name: "Любитель", amountMinor: 5000, masterAmountMinor: 3500, generations: 10, durationDays: 3 },
  "subscription-start": { type: "subscription", name: "Start", amountMinor: 14900, masterAmountMinor: 9900, generations: 5, durationDays: 30 },
  "subscription-pro": { type: "subscription", name: "Pro", amountMinor: 19900, masterAmountMinor: 13900, generations: 8, durationDays: 30 },
  "subscription-premium": { type: "subscription", name: "Premium", amountMinor: 25900, masterAmountMinor: 17900, generations: 11, durationDays: 30 },
};

// Соответствие русских имён из команд бота (PACKAGE_PRODUCTS из app/bot.py)
// и идентификаторов продуктов сайта.
export const PACKAGE_PRODUCTS = { "Старт": "package-starter", "Любитель": "package-fan" };

// Подписки бота: /grant_subscription ID Start|Pro|Premium (app/billing.py SUBSCRIPTIONS).
export const SUBSCRIPTION_PRODUCTS = { "Start": "subscription-start", "Pro": "subscription-pro", "Premium": "subscription-premium" };
