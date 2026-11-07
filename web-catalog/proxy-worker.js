// Прокси к API-воркеру: фронт зовёт относительные пути, а реальный origin
// хранится только в секрете API_ORIGIN (в git не попадает).
const API_PREFIXES = ["/catalog", "/me", "/payments", "/admin", "/img"];

function isApiPath(pathname) {
  return API_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(prefix + "/"));
}

async function proxy(request, env) {
  if (!env.API_ORIGIN) {
    return new Response(JSON.stringify({ error: "proxy not configured" }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  }
  const url = new URL(request.url);
  const target = new URL(url.pathname + url.search, env.API_ORIGIN);
  const headers = new Headers(request.headers);
  headers.delete("host");
  // Без identity Cloudflare может ответить zstd, который в fetch не разжимается.
  headers.set("accept-encoding", "identity");
  const init = { method: request.method, headers };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
  const response = await fetch(target, init);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (isApiPath(url.pathname)) return proxy(request, env);
    return env.ASSETS.fetch(request);
  },
};
