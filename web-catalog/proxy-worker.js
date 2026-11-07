// Прокси к API-воркеру: фронт зовёт относительные пути, а реальный origin
// в репозитории не светится. Апстрим — service binding API (nailmood-api,
// вызов внутри аккаунта Cloudflare); внешний fetch к workers.dev другого
// воркера того же аккаунта невозможен (error 1042), поэтому только binding.
const API_PREFIXES = ["/catalog", "/me", "/payments", "/admin", "/img"];

function isApiPath(pathname) {
  return API_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(prefix + "/"));
}

async function proxy(request, env) {
  if (!env.API) {
    return new Response(JSON.stringify({ error: "proxy not configured" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  }
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.delete("host");
  // Без identity Cloudflare может ответить zstd, который в fetch не разжимается.
  headers.set("accept-encoding", "identity");
  const init = { method: request.method, headers };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
  const upstream = new Request("https://api.internal" + url.pathname + url.search, init);
  return env.API.fetch(upstream);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (isApiPath(url.pathname)) return proxy(request, env);
    return env.ASSETS.fetch(request);
  },
};
