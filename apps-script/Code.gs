/**
 * ⚡ Svet — прокси к сайту ДТЕК Одеські електромережі на Google Apps Script.
 *
 * Зачем: сайт ДТЕК иногда блокирует IP Cloudflare (HTTP 403 / Incapsula).
 * Бот (Cloudflare Worker) в этом случае ходит на ДТЕК через этот скрипт — с IP Google.
 *
 * Безопасность:
 *  - ходит ТОЛЬКО на https://www.dtek-oem.com.ua (два фиксированных адреса), произвольные URL не принимает;
 *  - каждый запрос должен содержать ключ (свойство скрипта SVET_KEY), иначе «forbidden».
 *
 * Установка — см. apps-script/README.md
 */
const BASE = 'https://www.dtek-oem.com.ua';
const MAX_BODY = 8 * 1024 * 1024; // защита от неожиданно огромных ответов

function doPost(e) {
  let req = {};
  try { req = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) { return out_({ ok: false, error: 'bad json' }); }
  return handle_(req);
}

// GET — только для проверки из браузера: .../exec?key=...&action=ping
function doGet(e) {
  return handle_((e && e.parameter) || {});
}

function handle_(req) {
  const key = PropertiesService.getScriptProperties().getProperty('SVET_KEY');
  if (!key) return out_({ ok: false, error: 'SVET_KEY не задан в свойствах скрипта' });
  if (!safeEqual_(String(req.key || ''), key)) return out_({ ok: false, error: 'forbidden' });

  try {
    if (req.action === 'ping') return out_({ ok: true, pong: true, time: new Date().toISOString() });
    if (req.action === 'page') return out_(wrap_(fetchPage_(String(req.cookies || ''))));
    if (req.action === 'ajax') return out_(wrap_(fetchAjax_(String(req.body || ''), String(req.csrf || ''), String(req.cookies || ''))));
    return out_({ ok: false, error: 'unknown action' });
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err).slice(0, 300) });
  }
}

function fetchPage_(cookies) {
  const headers = {
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'uk-UA,uk;q=0.9,ru;q=0.8,en;q=0.7',
    'Cache-Control': 'no-cache',
  };
  if (cookies) headers['Cookie'] = cookies;
  return UrlFetchApp.fetch(BASE + '/ua/shutdowns', {
    method: 'get', headers: headers, muteHttpExceptions: true, followRedirects: true, validateHttpsCertificates: true,
  });
}

function fetchAjax_(body, csrf, cookies) {
  if (!/^method=getHomeNum&/.test(body)) throw new Error('ajax: разрешён только getHomeNum');
  const headers = {
    'X-Requested-With': 'XMLHttpRequest',
    'X-CSRF-Token': csrf,
    'Referer': BASE + '/ua/shutdowns',
    'Origin': BASE,
    'Accept': 'application/json, text/javascript, */*; q=0.01',
  };
  if (cookies) headers['Cookie'] = cookies;
  return UrlFetchApp.fetch(BASE + '/ua/ajax', {
    method: 'post', contentType: 'application/x-www-form-urlencoded; charset=UTF-8', payload: body,
    headers: headers, muteHttpExceptions: true, followRedirects: true,
  });
}

function wrap_(res) {
  const text = res.getContentText('UTF-8');
  if (text.length > MAX_BODY) throw new Error('ответ ДТЕК слишком большой: ' + text.length);
  const h = res.getAllHeaders();
  let sc = h['Set-Cookie'] || h['set-cookie'] || [];
  if (!Array.isArray(sc)) sc = [sc];
  return { ok: true, status: res.getResponseCode(), body: text, setCookie: sc.map(function (c) { return String(c).split(';')[0]; }) };
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function safeEqual_(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/** Запусти вручную в редакторе (▶ testDtek): покажет, пускает ли ДТЕК запросы с Google. */
function testDtek() {
  const res = fetchPage_('');
  const text = res.getContentText('UTF-8');
  const ok = text.indexOf('DisconSchedule.fact') >= 0;
  // скрипт Incapsula есть и на обычной странице — блокировка только если графика нет
  Logger.log('HTTP ' + res.getResponseCode() + ', размер ' + text.length +
    ', график ' + (ok ? 'ЕСТЬ ✅' : 'НЕТ ❌' + (/_Incapsula_Resource/.test(text) ? ' — блокировка Incapsula' : '')));
}
