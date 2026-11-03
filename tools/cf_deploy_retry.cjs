// Деплой воркера/ассетов с автоперебором живых IP api.cloudflare.com и ретраями.
//
// Запуск: node tools/cf_deploy_retry.cjs <label> [аргументы wrangler...]
//   node tools/cf_deploy_retry.cjs worker deploy
//   node tools/cf_deploy_retry.cjs site deploy --config wrangler-site.toml   (cwd: web-catalog)
// Токен читается из env CLOUDFLARE_API_TOKEN (не из файлов: репозиторий публичный).
//
// Почему: при сетевой деградации (DNS 6 IP, живы 0–2, состав плавает ~30 с)
// одиночный wrangler-запуск падает на первом же GET. Рецепт: перед каждой
// попыткой проба всех адресов (tools/cf_ip_probe.cjs тем же кодом), пиннинг
// живого через NODE_OPTIONS preload (tools/cf_pin.cjs), ретраи с паузами.
// Идея и исходные скрипты — сессия 01.11 (deploy-wave3c.mjs), задокументировано
// в «Ловушках инструментов агента (Windows)» п. 88.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const dns = require("node:dns");

const HOST = "api.cloudflare.com";
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || "";
const MAX_ATTEMPTS = 10;
const WORKER_DIR = path.join(__dirname, "..", "cloudflare-worker");
const WRANGLER = path.join(WORKER_DIR, "node_modules", "wrangler", "bin", "wrangler.js");
const PIN_PRELOAD = path.join(__dirname, "cf_pin.cjs");

function probe(ip) {
  return new Promise((resolve) => {
    const req = https.request({
      host: ip, servername: HOST, path: "/client/v4/ips", method: "GET", timeout: 4000,
      headers: { Host: HOST, "User-Agent": "nailmood-probe/1.0" },
    }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode === 200 ? ip : null)); });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
    req.end();
  });
}

async function aliveIps() {
  const addrs = await new Promise((resolve) =>
    dns.lookup(HOST, { all: true }, (e, a) => resolve(e ? [] : a.map((x) => x.address))));
  const alive = [];
  for (const ip of addrs) {
    const found = await probe(ip);
    if (found) alive.push(found);
  }
  return alive;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function deployWithRetry(label, wranglerArgs, cwd) {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (!TOKEN) {
      console.error("CLOUDFLARE_API_TOKEN не задан в окружении");
      process.exit(2);
    }
    const alive = await aliveIps();
    if (!alive.length) {
      console.log(`${label} attempt ${attempt}: живых IP нет, пауза 15 с`);
      await sleep(15000);
      continue;
    }
    const env = {
      ...process.env,
      CF_PIN_IP: alive[0],
      NODE_OPTIONS: `--require ${PIN_PRELOAD} ` + (process.env.NODE_OPTIONS || ""),
    };
    try {
      const out = execFileSync(process.execPath, [WRANGLER, ...wranglerArgs], {
        cwd, env, encoding: "utf8", timeout: 240000, stdio: ["ignore", "pipe", "pipe"],
      });
      const version = (out.match(/Version ID:\s*([a-f0-9-]+)/) || [])[1] || "";
      console.log(`${label}: SUCCESS${version ? " Version ID: " + version : ""}`);
      return true;
    } catch (e) {
      const tail = String(e.stdout || e.stderr || e.message).slice(-400);
      console.log(`${label} attempt ${attempt} via ${alive[0]}: FAIL ${tail}`);
      await sleep(8000);
    }
  }
  console.log(`${label}: ALL FAILED после ${MAX_ATTEMPTS} попыток`);
  return false;
}

(async () => {
  const [label, ...wranglerArgs] = process.argv.slice(2);
  if (!label || !wranglerArgs.length) {
    console.log("node tools/cf_deploy_retry.cjs <label> <wrangler-аргументы...>");
    process.exit(2);
  }
  // cwd по --config: web-catalog/* и admin-webapp/* лежат в корне репо, остальное — воркер.
  // Абсолютный путь в --config уважается как есть.
  let cwd = WORKER_DIR;
  const configIndex = wranglerArgs.indexOf("--config");
  if (configIndex !== -1) {
    const config = String(wranglerArgs[configIndex + 1] || "");
    const asPath = path.resolve(config);
    if (fs.existsSync(asPath)) {
      cwd = path.dirname(asPath);
    } else if (/site|web-catalog/i.test(config)) {
      cwd = path.join(__dirname, "..", "web-catalog");
    } else if (/admin/i.test(config)) {
      cwd = path.join(__dirname, "..", "admin-webapp");
    }
  }
  const ok = await deployWithRetry(label, wranglerArgs, cwd);
  process.exit(ok ? 0 : 1);
})();
