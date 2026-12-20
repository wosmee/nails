// Каталог продуктов (пакеты и подписки) — единый источник для сайта
// (/payments, /internal/generation-entitlement) и owner-грантов клиентского
// бота (/pkg, /sub; длинные /grant_* — алиасы) с фазы 3 миграции.
// Пересчёт 20.12.2026: себестоимость генерации ~3 ₽ (tooken /images/generations,
// 3 картинки на «генерацию»), у старых цен мастеров пакеты уходили в минус.
// Принцип: цена пакета = себестоимость + маржа, у мастера маржа меньше (скидка
// ~30%), у подписок цена за 30 дней = 5× плановых генераций в день.
export const PRODUCTS = {
  "package-starter": { type: "package", name: "Старт", amountMinor: 4900, masterAmountMinor: 3500, generations: 5, durationDays: 3 },
  "package-fan": { type: "package", name: "Любитель", amountMinor: 7900, masterAmountMinor: 5500, generations: 10, durationDays: 3 },
  "subscription-start": { type: "subscription", name: "Start", amountMinor: 24900, masterAmountMinor: 16900, generations: 5, durationDays: 30 },
  "subscription-pro": { type: "subscription", name: "Pro", amountMinor: 35900, masterAmountMinor: 23900, generations: 8, durationDays: 30 },
  "subscription-premium": { type: "subscription", name: "Premium", amountMinor: 45900, masterAmountMinor: 29900, generations: 11, durationDays: 30 },
};

// Соответствие русских имён из команд бота (PACKAGE_PRODUCTS из app/bot.py)
// и идентификаторов продуктов сайта.
export const PACKAGE_PRODUCTS = { "Старт": "package-starter", "Любитель": "package-fan" };

// Подписки бота: /sub ID Start|Pro|Premium (алиас /grant_subscription).
export const SUBSCRIPTION_PRODUCTS = { "Start": "subscription-start", "Pro": "subscription-pro", "Premium": "subscription-premium" };
