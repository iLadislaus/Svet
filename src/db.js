// 🗄️ D1: пользователи, адреса, кэш, отправленные уведомления
import { fetchPage, setProxy, hasProxy } from "./dtek.js";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    chat_id INTEGER PRIMARY KEY,
    name TEXT,
    state TEXT,
    state_data TEXT,
    lead_off TEXT DEFAULT '30',
    lead_on TEXT DEFAULT '10',
    notify_emergency INTEGER DEFAULT 1,
    notify_changes INTEGER DEFAULT 1,
    quiet_from INTEGER,
    quiet_to INTEGER,
    created_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS addresses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    city TEXT NOT NULL,
    street TEXT NOT NULL,
    house TEXT NOT NULL,
    groups TEXT NOT NULL,
    watch TEXT,
    created_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_addr_chat ON addresses(chat_id)`,
  `CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS sent (key TEXT PRIMARY KEY, created_at INTEGER)`,
];

let ready = false;
export async function ensureSchema(env) {
  if (ready) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  // Миграция: выбранная очередь (NULL — следим за всеми очередями дома)
  const { results } = await env.DB.prepare("PRAGMA table_info(addresses)").all();
  if (!results.some((c) => c.name === "watch")) {
    try {
      await env.DB.prepare("ALTER TABLE addresses ADD COLUMN watch TEXT").run();
    } catch (e) {
      if (!String(e).includes("duplicate column")) throw e; // параллельный запрос уже добавил
    }
  }
  ready = true;
}

export const now = () => Math.floor(Date.now() / 1000);

export async function getCache(env, key) {
  const row = await env.DB.prepare("SELECT value, updated_at FROM cache WHERE key = ?").bind(key).first();
  return row ? { value: JSON.parse(row.value), at: row.updated_at } : null;
}

export async function setCache(env, key, value) {
  await env.DB.prepare(
    "INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  ).bind(key, JSON.stringify(value), now()).run();
}

// Свежие данные ДТЕК (кэш до maxAge секунд), с запасным старым кэшем при ошибке.
// Маршруты: напрямую и через прокси Apps Script. Если прямой запрос не прошёл, а прокси сработал —
// следующие 30 мин ходим сразу через прокси, потом снова пробуем напрямую.
// Ошибки копятся в кэше "dtek_err" ({ since, last, error }) — cron по нему предупреждает о старых данных.
const RETRY_AFTER = 120;     // при ошибке не долбим сайт чаще раза в 2 мин (иначе блокирует сильнее)
const PROXY_STICKY = 30 * 60; // сколько держимся за прокси после блокировки прямого маршрута
const ROUTE_NAME = { direct: "напрямую", proxy: "через прокси" };

// Прокси: секреты воркера DTEK_PROXY_URL / DTEK_PROXY_KEY или запись "proxy" в кэше D1
async function proxyConfig(env) {
  if (env.DTEK_PROXY_URL && env.DTEK_PROXY_KEY) return { url: env.DTEK_PROXY_URL, key: env.DTEK_PROXY_KEY };
  return (await getCache(env, "proxy"))?.value || null;
}

export async function loadDtek(env, maxAge = 540) {
  const [fact, session, streets, err, route, proxy] = await Promise.all([
    getCache(env, "fact"), getCache(env, "session"), getCache(env, "streets"), getCache(env, "dtek_err"),
    getCache(env, "dtek_route"), proxyConfig(env),
  ]);
  setProxy(proxy);
  const stale = (extra = {}) => ({ fact: fact.value, session: session?.value, streets: streets?.value, fresh: false, factAt: fact.at, ...extra });
  if (fact && session && streets && now() - fact.at < maxAge) return stale();
  if (fact && err && now() - err.value.last < RETRY_AFTER && maxAge > 0) return stale({ error: err.value.error });

  const sticky = hasProxy() && route?.value?.via === "proxy" && now() < route.value.until;
  const order = !hasProxy() ? ["direct"] : sticky ? ["proxy", "direct"] : ["direct", "proxy"];
  const errors = [];
  for (const via of order) {
    try {
      const prevCookies = session?.value?.via === via || (!session?.value?.via && via === "direct") ? session?.value?.cookies || "" : "";
      const page = await fetchPage(prevCookies, via);
      await setCache(env, "fact", page.fact);
      await setCache(env, "session", page.session);
      if (err) await env.DB.prepare("DELETE FROM cache WHERE key = 'dtek_err'").run();
      // since сохраняется, пока прямой маршрут не заработает — чтобы админ получил одно сообщение на всю блокировку
      if (via === "proxy" && !sticky) await setCache(env, "dtek_route", { via: "proxy", since: route?.value?.since || now(), until: now() + PROXY_STICKY, reason: errors.join("; ") });
      if (via === "direct" && route) await env.DB.prepare("DELETE FROM cache WHERE key = 'dtek_route'").run();
      let st = streets?.value;
      if (page.streets && (!streets || now() - streets.at > 6 * 3600)) {
        st = page.streets;
        await setCache(env, "streets", st);
      }
      return { fact: page.fact, session: page.session, streets: st || page.streets, fresh: true, prevFact: fact?.value, factAt: now(), via };
    } catch (e) {
      console.error(`DTEK fetch failed (${via})`, e);
      const msg = String(e && e.message ? e.message : e).slice(0, 200);
      errors.push(`${ROUTE_NAME[via]}: ${msg}`);
      await countFailure(env, via, msg).catch(() => {});
    }
  }
  const error = errors.join("; ") + (hasProxy() ? "" : " · прокси не настроен");
  await setCache(env, "dtek_err", { since: err?.value?.since || now(), last: now(), error }).catch(() => {});
  if (fact) return stale({ error });
  throw new Error(error);
}

// 📈 Счётчик неудачных запросов к ДТЕК за сегодня (для /status админа)
const kyivDay = (ts) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(new Date(ts * 1000));

async function countFailure(env, via, error) {
  const day = kyivDay(now());
  const cur = (await getCache(env, "dtek_stats"))?.value;
  const st = cur && cur.day === day ? cur : { day, direct: 0, proxy: 0 };
  st[via] = (st[via] || 0) + 1;
  st.last = { via, error, at: now() };
  await setCache(env, "dtek_stats", st);
}

export async function dtekStats(env) {
  const cur = (await getCache(env, "dtek_stats"))?.value;
  return cur && cur.day === kyivDay(now()) ? cur : { direct: 0, proxy: 0 };
}

export async function getUser(env, chatId) {
  return env.DB.prepare("SELECT * FROM users WHERE chat_id = ?").bind(chatId).first();
}

export async function upsertUser(env, chatId, name) {
  await env.DB.prepare(
    "INSERT INTO users (chat_id, name, created_at) VALUES (?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET name = excluded.name"
  ).bind(chatId, name, now()).run();
  return getUser(env, chatId);
}

export async function setState(env, chatId, state, data = null) {
  await env.DB.prepare("UPDATE users SET state = ?, state_data = ? WHERE chat_id = ?")
    .bind(state, data ? JSON.stringify(data) : null, chatId).run();
}

export async function updateUser(env, chatId, fields) {
  const keys = Object.keys(fields);
  await env.DB.prepare(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE chat_id = ?`)
    .bind(...keys.map((k) => fields[k]), chatId).run();
}

// groups — очереди, за которыми следим; allGroups — все очереди дома по данным ДТЕК
function toAddress(row) {
  const allGroups = JSON.parse(row.groups);
  const watch = allGroups.includes(row.watch) ? row.watch : null;
  return { ...row, allGroups, watch, groups: watch ? [watch] : allGroups };
}

export async function setWatch(env, chatId, id, watch) {
  await env.DB.prepare("UPDATE addresses SET watch = ? WHERE chat_id = ? AND id = ?").bind(watch, chatId, id).run();
}

export async function listAddresses(env, chatId) {
  const { results } = await env.DB.prepare("SELECT * FROM addresses WHERE chat_id = ? ORDER BY id").bind(chatId).all();
  return results.map(toAddress);
}

export async function getAddress(env, chatId, id) {
  const a = await env.DB.prepare("SELECT * FROM addresses WHERE chat_id = ? AND id = ?").bind(chatId, id).first();
  return a ? toAddress(a) : null;
}

export async function addAddress(env, chatId, a) {
  const r = await env.DB.prepare(
    "INSERT INTO addresses (chat_id, name, city, street, house, groups, watch, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(chatId, a.name, a.city, a.street, a.house, JSON.stringify(a.groups), a.watch || null, now()).run();
  return r.meta.last_row_id;
}

export async function deleteAddress(env, chatId, id) {
  await env.DB.prepare("DELETE FROM addresses WHERE chat_id = ? AND id = ?").bind(chatId, id).run();
}

export async function allAddressesWithUsers(env) {
  const { results } = await env.DB.prepare(
    `SELECT a.*, u.lead_off, u.lead_on, u.notify_emergency, u.notify_changes, u.quiet_from, u.quiet_to
     FROM addresses a JOIN users u ON u.chat_id = a.chat_id`
  ).all();
  return results.map(toAddress);
}

// true, если ключ новый (уведомление ещё не отправляли)
export async function markSent(env, key) {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO sent (key, created_at) VALUES (?, ?)").bind(key, now()).run();
  return r.meta.changes > 0;
}
