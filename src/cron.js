// ⏰ Cron каждые 5 минут: обновление данных ДТЕК, изменения графика, аварии, предупреждения
import { ensureSchema, loadDtek, allAddressesWithUsers, getCache, setCache, markSent, now } from "./db.js";
import { fetchHouses } from "./dtek.js";
import { timeline, events, clock, hashDay, dayKeys, groupLabel, groupEmoji, qEmoji } from "./schedule.js";
import { graphButtons, daySummary, dur, STALE_AFTER, staleNote } from "./render.js";
import { send, esc, inline } from "./tg.js";

const WINDOW = 6 * 60; // окно срабатывания (сек) — чуть больше шага cron

function inQuiet(u, ts) {
  if (u.quiet_from == null || u.quiet_to == null) return false;
  const h = Number(clock(ts).slice(0, 2));
  const f = u.quiet_from, t = u.quiet_to;
  return f < t ? h >= f && h < t : h >= f || h < t;
}

const leads = (s) => String(s || "").split(",").map(Number).filter(Boolean);

export async function runCron(env) {
  await ensureSchema(env);
  const d = await loadDtek(env, 540);
  const addrs = await allAddressesWithUsers(env);
  const t = now();
  if (!addrs.length) return { addresses: 0, fresh: d.fresh };

  const out = { addresses: addrs.length, fresh: d.fresh, sent: 0 };
  const notify = async (a, key, text, extra = {}) => {
    if (!(await markSent(env, `${a.chat_id}|${key}`))) return;
    if (inQuiet(a, t)) return; // тихие часы: пропускаем, но помечаем как отправленное
    await send(env, a.chat_id, text, extra);
    out.sent++;
  };

  // 🛑 Сайт ДТЕК не отдаёт свежий график — предупреждаем один раз и сообщаем, когда починится
  const staleFor = t - d.factAt;
  const chats = new Map(addrs.map((a) => [a.chat_id, a]));
  const admin = String(env.ADMIN_ID || "");
  const errInfo = (chat) => (String(chat) === admin && d.error ? `\n\n<code>${esc(d.error)}</code>` : "");
  const staleState = (await getCache(env, "stale_alert"))?.value || null;
  if (staleFor > STALE_AFTER) {
    for (const a of chats.values()) {
      await notify(a, `stale|${d.factAt}`,
        `🛑 <b>Не могу получить график ДТЕК</b>\n\nПоследние данные — от ${clock(d.factAt)}. Сайт ДТЕК не отвечает или блокирует бота, поэтому изменения графика и предупреждения могут не прийти или быть неточными. Сверяйся с ДТЕК.\n\n<i>Сообщу, когда связь восстановится.</i>${errInfo(a.chat_id)}`);
    }
    if (!staleState) await setCache(env, "stale_alert", { factAt: d.factAt });
  } else if (staleState) {
    for (const a of chats.values()) {
      await notify(a, `unstale|${staleState.factAt}`, `✅ <b>Связь с ДТЕК восстановлена</b>\n\nГрафик снова актуальный. Если он изменился — пришлю отдельно.`);
    }
    await env.DB.prepare("DELETE FROM cache WHERE key = 'stale_alert'").run();
  }

  // 📅 Изменения графика: сравниваем хэши с прошлой проверкой при любых новых данных
  // (данные мог скачать и запрос пользователя, поэтому от d.fresh не зависим)
  {
    const changed = new Map(); // `${day}|${group}` → "changed" | "new"
    const groups = [1, 2, 3, 4, 5, 6].flatMap((n) => [`GPV${n}.1`, `GPV${n}.2`]);
    const prevHashes = (await getCache(env, "hashes"))?.value || null;
    const hashes = {};
    for (const day of dayKeys(d.fact)) {
      for (const g of new Set([...groups, ...addrs.flatMap((a) => a.groups)])) {
        const h = await hashDay(d.fact, day, g);
        if (!h) continue;
        hashes[`${day}|${g}`] = h;
        if (!prevHashes) continue;
        const prev = prevHashes[`${day}|${g}`];
        if (prev && prev !== h) changed.set(`${day}|${g}`, "changed");
        if (!prev && day > Number(d.fact.today)) changed.set(`${day}|${g}`, "new");
      }
    }
    if (JSON.stringify(hashes) !== JSON.stringify(prevHashes)) await setCache(env, "hashes", hashes);

    for (const a of addrs) {
      if (!a.notify_changes) continue;
      for (const day of dayKeys(d.fact)) {
        const hit = a.groups.map((g) => changed.get(`${day}|${g}`)).find(Boolean);
        if (!hit) continue;
        const dayIndex = day > Number(d.fact.today) ? 1 : 0;
        const what = hit === "new" ? "появился график на завтра" : `график на ${dayIndex ? "завтра" : "сегодня"} изменился`;
        // версия ДТЕК в ключе: если график вернулся к прежнему варианту (A→B→A), это тоже уведомление
        const key = `chg|${a.id}|${day}|${d.fact.update || ""}|${a.groups.map((g) => hashes[`${day}|${g}`]).join(",")}`;
        await notify(a, key, `📅 <b>${esc(a.name)}</b> — ${what}\n\n${daySummary(a, d.fact, day)}`, inline(graphButtons(a, dayIndex)));
      }
    }

  }

  // 🚨 Аварийные и текущие отключения по домам (только при свежей сессии с сайтом)
  if (d.fresh && d.session) {
    {
      const streets = new Map();
      for (const a of addrs) {
        const k = `${a.city}|${a.street}`;
        if (!streets.has(k)) streets.set(k, []);
        streets.get(k).push(a);
      }
      for (const [k, list] of streets) {
        let houses;
        try {
          const [city, street] = k.split("|");
          houses = await fetchHouses(d.session, city, street);
        } catch (e) {
          console.error("houses failed", k, e);
          continue;
        }
        const houseState = new Map(); // состояние отключения считаем один раз на дом
        for (const a of list) {
          const h = houses[a.house];
          if (!h) continue;
          // очередь дома могла смениться
          const groups = h.sub_type_reason || [];
          if (groups.length && JSON.stringify(groups) !== JSON.stringify(a.allGroups)) {
            const was = a.allGroups.map(groupLabel).join(", ") || "—";
            // выбранная очередь пропала у дома — снова следим за всеми и предупреждаем
            const lost = a.watch && !groups.includes(a.watch) ? a.watch : null;
            const watch = lost ? null : a.watch;
            await env.DB.prepare("UPDATE addresses SET groups = ?, watch = ? WHERE id = ?").bind(JSON.stringify(groups), watch, a.id).run();
            a.allGroups = groups;
            a.watch = watch;
            a.groups = watch ? [watch] : groups;
            if (a.notify_changes || lost) {
              const note = lost ? `\n\nВыбранной ${groupEmoji(lost)} очереди у дома больше нет — слежу за всеми. Выбрать другую: /addresses` : "";
              await notify(a, `grp|${a.id}|${groups.join(",")}`,
                `🔁 <b>${esc(a.name)}</b> — очередь изменилась\n\n<i>была ${was} → стала ${groups.map(groupLabel).join(", ")}</i>${note}`);
            }
          }
          const stateKey = `out:${a.city}|${a.street}|${a.house}`;
          if (!houseState.has(stateKey)) {
            const cur = h.sub_type ? `${h.sub_type}|${h.start_date}|${h.end_date}` : "";
            const prev = await getCache(env, stateKey);
            if (!prev || prev.value !== cur) await setCache(env, stateKey, cur);
            houseState.set(stateKey, { cur, prev: prev ? prev.value : null });
          }
          const { cur, prev } = houseState.get(stateKey);
          if (prev === null || prev === cur || !a.notify_emergency) continue;
          const q = `${a.groups.map(groupEmoji).join(", ") || "—"} очередь`;
          if (cur) {
            const kind = outageKind(h.sub_type);
            const from = dtekTime(h.start_date, t), to = dtekTime(h.end_date, t);
            const len = from && to ? ` · ~${dur(Math.round((to.ts - from.ts) / 60))}` : "";
            const range = from ? ` · с ${from.label}${to ? ` до ${to.label}` : ""}${len}` : "";
            const upd = prev ? " (обновлено)" : "";
            await notify(a, `out|${a.id}|${cur}`, `${kind.icon} <b>${esc(a.name)}</b> — ${kind.text}${upd}\n\n<i>${q}${range}</i>`);
          } else {
            await notify(a, `outend|${a.id}|${prev}`, outageEndText(a, q, prev, d.fact, t));
          }
        }
      }
    }
  }

  // ⚠️💡 Предупреждения перед выключением и включением (с указанием очереди)
  for (const a of addrs) {
    const due = new Map(); // одно событие у нескольких очередей → одно сообщение
    for (const g of a.groups) {
      for (const ev of events(timeline(d.fact, g))) {
        const until = ev.t - t;
        if (until <= 0) continue;
        const list = ev.kind === "off" ? leads(a.lead_off) : leads(a.lead_on);
        for (const m of list) {
          if (until > m * 60 || until <= m * 60 - WINDOW) continue;
          const key = `ev|${a.id}|${ev.kind}|${ev.t}|${m}`;
          if (!due.has(key)) due.set(key, { ev, until, groups: [] });
          due.get(key).groups.push(groupLabel(g));
        }
      }
    }
    for (const [key, { ev, until, groups }] of due) {
      const mins = Math.max(1, Math.round(until / 60));
      const q = `${groups.map((x) => qEmoji(x)).join(", ")} очередь`;
      const until2 = ev.until ? ` · до ${clock(ev.until)} · ${dur(Math.round((ev.until - ev.t) / 60))} без света` : "";
      let text;
      if (ev.kind === "off") {
        text = ev.maybe
          ? `🟡 <b>${esc(a.name)}</b> — возможно отключение в ${clock(ev.t)}\n\n<i>${q} · через ${mins} мин${until2}</i>`
          : `⚠️ <b>${esc(a.name)}</b> — свет выключат в ${clock(ev.t)}\n\n<i>${q} · через ${mins} мин${until2}</i>`;
      } else {
        text = `💡 <b>${esc(a.name)}</b> — свет включат в ${clock(ev.t)}\n\n<i>${q} · через ${mins} мин</i>`;
      }
      if (staleFor > STALE_AFTER) text += `\n\n${staleNote(d.factAt)}`;
      await notify(a, key, text);
    }
  }

  // 🧹 Чистка старых отметок
  await env.DB.prepare("DELETE FROM sent WHERE created_at < ?").bind(t - 4 * 86400).run();
  return out;
}

// Конец отключения: говорим, какое именно закончилось и что дальше по графику,
// чтобы «закончилось» не читалось как «на сегодня отключений больше нет»
export function outageEndText(a, q, prev, fact, t) {
  const head = `<b>${esc(a.name)}</b>`;
  const from = dtekTime(prev.split("|")[1], t);
  const what = `отключение${from ? `, начавшееся в ${from.label},` : ""} закончилось`;
  const soon = t + 10 * 60; // ДТЕК может снять отметку чуть раньше конца слота
  const tomorrow = dayKeys(fact).find((k) => k > Number(fact.today));
  const at = (ts) => `${tomorrow && ts >= tomorrow ? "завтра " : ""}${clock(ts)}`;

  const tls = a.groups.map((g) => timeline(fact, g));
  // по графику света ещё нет — не обещаем, что он есть
  const offNow = tls.find((tl) => tl.some((x) => x.t <= soon && soon < x.t + 1800 && x.s === "off"));
  if (offNow) {
    const on = events(offNow).find((e) => e.kind === "on" && e.t > soon);
    return `🟡 ${head} — ДТЕК снял отметку об отключении\n\n<i>${q} · но по графику света нет${on ? ` до ${at(on.t)}` : ""}</i>`;
  }

  const next = tls.flatMap(events).filter((e) => e.kind === "off" && e.t > t).sort((x, y) => x.t - y.t)[0];
  const then = !next
    ? "По графику отключений больше нет"
    : `${next.maybe ? "Возможно следующее" : "Следующее по графику"}: ${at(next.t)}${next.until ? ` – ${clock(next.until)}` : ""}`;
  return `💡 ${head} — свет должен быть\n\n<i>${q} · ${what}</i>\n\n${then}`;
}

// Тип отключения по тексту ДТЕК
function outageKind(subType) {
  const s = String(subType || "").toLowerCase();
  if (s.includes("стабілізац") || s.includes("графік")) return { icon: "⚡", text: "отключение по графику" };
  if (s.includes("аварі")) return { icon: "🚨", text: "аварийное отключение" };
  if (s.includes("планов") || s.includes("ремонт")) return { icon: "🛠", text: "плановое отключение (ремонт)" };
  return { icon: "⚡", text: esc(s) || "отключение" };
}

// «11:14 24.11.2026» → { ts, label: "11:14" (сегодня) или "11:14 25.11" }
function dtekTime(str, nowTs) {
  const m = String(str || "").match(/(\d{1,2}):(\d{2})\s+(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (!m) return null;
  const [, H, M, d, mo, y] = m;
  const ts = Date.UTC(+y, +mo - 1, +d, +H, +M) / 1000; // «киевское» время как UTC — годится для разницы и сравнения дат
  const today = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Kyiv", day: "2-digit", month: "2-digit" }).format(new Date(nowTs * 1000));
  const same = today === `${d.padStart(2, "0")}/${mo.padStart(2, "0")}`;
  return { ts, label: same ? `${H.padStart(2, "0")}:${M}` : `${H.padStart(2, "0")}:${M} ${d.padStart(2, "0")}.${mo.padStart(2, "0")}` };
}
