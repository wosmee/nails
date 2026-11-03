// Проба всех адресов api.cloudflare.com: какие живы прямо сейчас.
//
// Запуск: node tools/cf_ip_probe.cjs
// Вывод: строка «ip <адрес> → <код/ошибка>» на каждый DNS-адрес; в конце строка
// ALIVE: <адрес>,… — кандидаты для CF_PIN_IP. Устойчиво к деградации: каждый
// адрес опрашивается независимо с таймаутом.
//
// Причина существования: api.cloudflare.com резолвится в ~6 IP, из них живы
// 0–2, и состав плавает каждые ~30 секунд (см. Ловушки инструментов, п. 88).
// https.request с servername имитирует честный TLS без подмены DNS.
const https = require("node:https");
const dns = require("node:dns");

const HOST = "api.cloudflare.com";
const PATH = "/client/v4/ips";

function probe(ip) {
  return new Promise((resolve) => {
    const req = https.request({
      host: ip,
      servername: HOST,
      path: PATH,
      method: "GET",
      timeout: 5000,
      headers: { Host: HOST, "User-Agent": "nailmood-probe/1.0" },
    }, (res) => {
      res.resume();
      res.on("end", () => resolve({ ip, ok: res.statusCode === 200, note: String(res.statusCode) }));
    });
    req.on("timeout", () => { req.destroy(); resolve({ ip, ok: false, note: "TIMEOUT" }); });
    req.on("error", (e) => resolve({ ip, ok: false, note: e.code || e.message }));
    req.end();
  });
}

(async () => {
  const addrs = await new Promise((resolve) =>
    dns.lookup(HOST, { all: true }, (e, a) => resolve(e ? [] : a.map((x) => x.address))));
  if (!addrs.length) {
    console.log("DNS не отдал адресов для " + HOST);
    process.exit(1);
  }
  const results = [];
  for (const ip of addrs) {
    const result = await probe(ip);
    results.push(result);
    console.log(`ip ${ip} → ${result.note}`);
  }
  const alive = results.filter((r) => r.ok).map((r) => r.ip);
  console.log("ALIVE: " + (alive.join(",") || "(нет живых — повторить через ~30 с)"));
  process.exit(alive.length ? 0 : 2);
})();
