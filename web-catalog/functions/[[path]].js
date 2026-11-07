// Pages Functions catch-all: API-пути уходят в API-воркер service binding'ом
// API (wrangler.toml Pages-проекта), всё остальное отдаёт статика ASSETS.
// Реальный адрес API не светится ни в репозитории, ни в браузере.
const API_PREFIXES = ["/catalog", "/me", "/payments", "/admin", "/img"];

function isApiPath(pathname) {
  return API_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(prefix + "/"));
}

export async function onRequest(context) {
  const url = new URL(context.request.url);
  // OPTIONS-префлайты к API-путям тоже проксируем: CORS-заголовки даёт сам API-воркер.
  if (!isApiPath(url.pathname)) return context.env.ASSETS.fetch(context.request);

  const { env, request } = context;
  if (!env.API) {
    return new Response(JSON.stringify({ error: "proxy not configured" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  }
  const headers = new Headers(request.headers);
  headers.delete("host");
  // Без identity Cloudflare может ответить zstd, который в fetch не разжимается.
  headers.set("accept-encoding", "identity");
  const init = { method: request.method, headers };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
  const upstream = new Request("https://api.internal" + url.pathname + url.search, init);
  return env.API.fetch(upstream);
}
