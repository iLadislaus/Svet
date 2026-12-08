// ⚡ Работа с сайтом ДТЕК Одеські електромережі
// Два маршрута: напрямую из Cloudflare и через прокси на Google Apps Script (apps-script/Code.gs).
// Сайт иногда блокирует IP Cloudflare (Incapsula / HTTP 403) — тогда ходим через прокси.
const BASE = "https://www.dtek-oem.com.ua";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const TIMEOUT = 20000; // мс на один запрос

export const DEFAULT_CITY = "м. Одеса";

// Прокси выставляет loadDtek (db.js) перед каждым использованием: { url, key } или null
let PROXY = null;
export const setProxy = (p) => { PROXY = p && p.url && p.key ? p : null; };
export const hasProxy = () => !!PROXY;

const PAGE_HEADERS = {
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "uk-UA,uk;q=0.9,ru;q=0.8,en;q=0.7",
  "Cache-Control": "no-cache",
  "Upgrade-Insecure-Requests": "1",
};

// Загружает страницу графиков: fact (график), streets (улицы), csrf + cookies для AJAX.
// via: "direct" | "proxy". prevCookies — куки прошлой сессии этого же маршрута.
export async function fetchPage(prevCookies = "", via = "direct") {
  const r = via === "proxy"
    ? await proxyCall({ action: "page", cookies: prevCookies })
    : await directPage(prevCookies);
  const html = r.body;
  if (r.status !== 200) throw new Error(`HTTP ${r.status}${!html.includes("DisconSchedule.fact") && isBlocked(html) ? " (блокировка Incapsula)" : ""}`);
  const fact = extractJson(html, "DisconSchedule.fact");
  if (!fact || !fact.data) throw new Error(isBlocked(html) ? "блокировка Incapsula" : "DisconSchedule.fact не найден");
  const streets = extractJson(html, "DisconSchedule.streets");
  const m = html.match(/<meta\s+name="csrf-token"\s+content="([^"]+)"/i);
  const cookies = mergeCookies(prevCookies, r.setCookie);
  return { fact, streets, session: { csrf: m ? m[1] : "", cookies, update: fact.update || "", via } };
}

// Дома улицы: { "3": { sub_type, start_date, end_date, type, sub_type_reason: ["GPV4.2"] }, ... }
// Идёт тем же маршрутом, которым получена сессия (куки Incapsula привязаны к IP).
export async function fetchHouses(session, city, street) {
  const body = new URLSearchParams();
  body.set("method", "getHomeNum");
  body.set("data[0][name]", "city");
  body.set("data[0][value]", city);
  body.set("data[1][name]", "street");
  body.set("data[1][value]", street);
  body.set("data[2][name]", "updateFact");
  body.set("data[2][value]", session.update || "");
  let r;
  if (session.via === "proxy") {
    if (!PROXY) throw new Error("DTEK ajax: сессия через прокси, но прокси не настроен");
    r = await proxyCall({ action: "ajax", body: body.toString(), csrf: session.csrf, cookies: session.cookies });
  } else {
    const res = await timedFetch(`${BASE}/ua/ajax`, {
      method: "POST",
      headers: {
        "User-Agent": UA,
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
        "X-CSRF-Token": session.csrf,
        Referer: `${BASE}/ua/shutdowns`,
        Origin: BASE,
        Cookie: session.cookies,
      },
      body,
    });
    r = { status: res.status, body: await res.text() };
  }
  if (r.status !== 200) throw new Error(`DTEK ajax HTTP ${r.status}`);
  let json;
  try { json = JSON.parse(r.body); } catch { throw new Error("DTEK ajax: ответ не JSON"); }
  return json && json.data ? json.data : {};
}

// Проверка прокси для /status: жив ли и пускает ли его ДТЕК
export async function pingProxy() {
  if (!PROXY) return { configured: false };
  try {
    const r = await proxyCall({ action: "page", cookies: "" });
    const hasFact = r.body.includes("DisconSchedule.fact");
    return { configured: true, status: r.status, hasFact, blocked: !hasFact && isBlocked(r.body) };
  } catch (e) {
    return { configured: true, error: String(e.message || e) };
  }
}

async function directPage(cookies) {
  const res = await timedFetch(`${BASE}/ua/shutdowns`, {
    headers: { "User-Agent": UA, ...PAGE_HEADERS, "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "none", ...(cookies ? { Cookie: cookies } : {}) },
  });
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") || ""];
  return { status: res.status, body: await res.text(), setCookie: list.map((c) => c.split(";")[0]).filter(Boolean) };
}

// Вызов прокси Apps Script. Ответ: { ok, status, body, setCookie: [...] } или { ok: false, error }
async function proxyCall(payload) {
  if (!PROXY) throw new Error("прокси не настроен");
  const res = await timedFetch(PROXY.url, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" }, // text/plain — без лишних заголовков, Apps Script читает postData.contents
    body: JSON.stringify({ ...payload, key: PROXY.key }),
    redirect: "follow", // /exec отвечает 302 на googleusercontent.com
  }, 30000);
  const text = await res.text();
  let j;
  try { j = JSON.parse(text); } catch {
    throw new Error(`прокси: HTTP ${res.status}, ответ не JSON${/accounts\.google\.com|ServiceLogin/i.test(text) ? " (доступ к веб-приложению не «Все»)" : ""}`);
  }
  if (!j.ok) throw new Error(`прокси: ${j.error || "ошибка"}`);
  return { status: j.status, body: String(j.body || ""), setCookie: (j.setCookie || []).map((c) => String(c).split(";")[0]).filter(Boolean) };
}

async function timedFetch(url, init, ms = TIMEOUT) {
  const ctl = new AbortController();
  const id = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } catch (e) {
    throw new Error(e.name === "AbortError" ? `таймаут ${Math.round(ms / 1000)} с` : String(e.message || e));
  } finally {
    clearTimeout(id);
  }
}

const isBlocked = (html) => /_Incapsula_Resource|Incapsula incident/i.test(String(html || ""));

// Старые куки + новые (новые перекрывают одноимённые)
function mergeCookies(prev, fresh) {
  const jar = new Map();
  for (const c of [...String(prev || "").split(/;\s*/), ...fresh]) {
    const i = c.indexOf("=");
    if (i > 0) jar.set(c.slice(0, i).trim(), c.slice(i + 1));
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

function extractJson(html, marker) {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  const start = html.indexOf("{", i);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let j = start; j < html.length; j++) {
    const ch = html[j];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      try { return JSON.parse(html.slice(start, j + 1)); } catch { return null; }
    }
  }
  return null;
}
