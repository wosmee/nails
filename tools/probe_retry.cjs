// Живые HTTP-пробы воркеров с ретраями по всем адресам хоста.
//
// Запуск: node tools/probe_retry.cjs <host> <path> [METHOD] [BODY-файл]
//   node tools/probe_retry.cjs nailmood-api.vinogradrossii.workers.dev /catalog
// Токен (если нужен) — env AUTH: Bearer-заголовок. Тело запроса — из ФАЙЛА
// (аргументы PowerShell ломают кириллицу и кавычки).
//
// Почему: те же сетевые флюктуации, что у api.cloudflare.com, но на хостах
// *.workers.dev — fetch плавает сам по себе, перебор адресов + ретраи
// стабилизируют диагностику. Прототип — probe-retry.mjs из сессии 01.11.
const dns = require("node:dns");
const fs = require("node:fs");
const path = require("node:path");
const { Agent, setGlobalDispatcher } = require(path.join(__dirname, "..", "cloudflare-worker", "node_modules", "undici"));

const HOST = process.argv[2] || "";
const PATH = process.argv[3] || "/";
const METHOD = process.argv[4] || "GET";
const BODY_FILE = process.argv[5] || "";

const HEADERS = { "content-type": "application/json", "User-Agent": "nailmood-probe/1.0" };
if (process.env.AUTH) HEADERS.Authorization = "Bearer " + process.env.AUTH;
const BODY = BODY_FILE ? fs.readFileSync(BODY_FILE, "utf8") : undefined;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!HOST) {
    console.log("node tools/probe_retry.cjs <host> <path> [METHOD] [body-file]");
    process.exit(2);
  }
  const addrs = await new Promise((r) => dns.lookup(HOST, { all: true }, (e, a) => r(e ? [] : a)));
  if (!addrs.length) {
    console.log("DNS не отдал адресов для " + HOST);
    process.exit(1);
  }
  const list = [...addrs, ...addrs].map((a) => a.address);
  for (let i = 0; i < 12; i++) {
    const address = list[i % list.length];
    setGlobalDispatcher(new Agent({
      connect: {
        lookup: (hostname, options, callback) => {
          if (hostname === HOST) return callback(null, [{ address, family: 4 }]);
          dns.lookup(hostname, options, callback);
        },
      },
    }));
    try {
      const res = await fetch(`https://${HOST}${PATH}`, {
        method: METHOD, headers: HEADERS, body: BODY, signal: AbortSignal.timeout(6000),
      });
      const text = await res.text();
      console.log(`attempt ${i} via ${address}: HTTP ${res.status} ${text.slice(0, 250)}`);
      process.exit(0);
    } catch (e) {
      console.log(`attempt ${i} via ${address}: ${e.cause?.code || e.name}`);
    }
    await sleep(3000);
  }
  console.log("ALL FAILED");
  process.exit(1);
})();
