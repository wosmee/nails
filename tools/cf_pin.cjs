// Пиннинг api.cloudflare.com на один IP для процесса wrangler (preload для NODE_OPTIONS).
//
// Сеть к api.cloudflare.com из этой машины периодически деградирует: DNS отдаёт
// ~6 адресов, из них в каждый момент живы 0–2, состав меняется каждые ~30 секунд.
// undici (fetch внутри wrangler) выбирает адрес наугад — деплой флапает.
//
// Использование: задать CF_PIN_IP живым адресом из tools/cf_ip_probe.cjs и
// включить этот файл через NODE_OPTIONS:
//   NODE_OPTIONS="--require E:/nails/tools/cf_pin.cjs" CF_PIN_IP=104.19.x.x wrangler deploy
// Для чужих хостов поведение прежнее (обычный dns.lookup).
const dns = require("node:dns");
const path = require("node:path");

// undici живёт в node_modules воркера (tools/ своих пакетов не имеет).
const undici = require(path.join(__dirname, "..", "cloudflare-worker", "node_modules", "undici"));

const PINNED_HOST = "api.cloudflare.com";
const WORKING_IP = process.env.CF_PIN_IP || "";

if (!WORKING_IP) {
  console.error("cf_pin: CF_PIN_IP не задан — пиннинг не активен, обычный DNS");
} else {
  const { Agent, setGlobalDispatcher } = undici;
  setGlobalDispatcher(new Agent({
    connect: {
      lookup: (hostname, options, callback) => {
        if (hostname === PINNED_HOST) {
          callback(null, [{ address: WORKING_IP, family: 4 }]);
          return;
        }
        dns.lookup(hostname, options, callback);
      },
    },
  }));
}
