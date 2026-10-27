// Проверка живых источников — до того, как сломается на защите (next-steps, задача 2, 2026-10-27). Цены поездов и жильё
// читаются со страниц, и смена разметки ломает их тихо: агент честно скажет «не нашлось», но это будет неправдой.
// По одному известному запросу на источник, у каждого — проверка разумности ответа. Источники — через сервис
// services/live (LIVE_SERVICE_URL), как их видит агент; ЦБ, OSRM и Open-Meteo — напрямую.
// Не обходим капчу и защиту от ботов: капча — сбой с причиной, без повтора.
//
//   node --env-file=.env scenarios/sources-check.mjs     — таблица; код выхода 1 при сбое
// При заданных TELEGRAM_API_KEY и SOURCES_ALERT_CHAT_ID — уведомление в этот чат, только когда набор сломанных источников
// изменился: сломалось или починилось (решение автора 2026-10-27: пока Расписания на лимите, раз в 3 часа одно и то же — шум).
// Прошлое состояние — data/sources-check.json (на проде — том app-data).
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { remoteSources } from "../src/remote.mjs";
import { rateToRub, routeCost, weatherFor } from "../src/sources.mjs";

const live = remoteSources(process.env.LIVE_SERVICE_URL || undefined);
const day = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);
const rub = (o) => (o?.price?.currency === "RUB" ? o.price.amount : null);
const inRange = (v, a, b) => typeof v === "number" && v >= a && v <= b;


// Каждая проверка возвращает null — всё в порядке, или причину сбоя.
export const CHECKS = [
  ["Aviasales", async () => {
    const r = await live.liveFlights({ from: "Москва", to: "Казань", date: day(14) });
    if (r.problem) return r.problem;
    return r.offers.some((o) => inRange(rub(o), 1000, 50000)) ? null : `нет рейса с ценой 1 000–50 000 ₽ (предложений ${r.offers.length})`;
  }],
  ["Яндекс Расписания", async () => {
    const r = await live.liveSchedule({ from: "Москва", to: "Казань", date: day(14), transport: "train" });
    // 429 — лимит ключа (500 запросов в сутки), а не «поездов нет».
    if (r.problem) return /429/.test(r.problem) ? `лимит ключа: ${r.problem}` : r.problem;
    if (r.offers.length === 0) return "поездов Москва — Казань нет";
    // Цены поездов — Расписания, Tutu или страница Расписаний; без них агент не назовёт ни одной (ревью Codex 2026-10-27).
    return r.offers.some((o) => inRange(rub(o), 300, 50000)) ? null : `поездов ${r.offers.length}, но ни у одного нет цены`;
  }],
  // Tutu — напрямую: Расписания зовут его только для поездов без своей цены. Адрес — как в services/live (tutuTrainPrices),
  // коды — экспресс-коды Казанского вокзала Москвы и вокзала Казани.
  ["Tutu", async () => {
    const res = await fetch("https://suggest.travelpayouts.com/search?service=tutu_trains&term=2000003&term2=2060500", { signal: AbortSignal.timeout(20_000) }).catch((e) => ({ ok: false, status: e.message }));
    if (!res.ok) return `HTTP ${res.status}`;
    const trips = (await res.json().catch(() => null))?.trips;
    if (!Array.isArray(trips)) return "ответ без trips";
    return trips.some((t) => (t.categories ?? []).some((c) => inRange(c?.price, 300, 50000))) ? null : `поездов ${trips.length}, но ни одной цены`;
  }],
  ["Ostrovok", async () => {
    const r = await live.liveLodging({ city: "Казань", checkIn: day(14), nights: 2 });
    if (r.problem) return r.problem;
    const first = r.offers[0];
    // Выдача отдаёт 20 отелей, но женские и мужские общие номера код отсеивает: в Казани 27.10 осталось 8.
    if (r.offers.length < 5) return `предложений ${r.offers.length}, а ждём от 5`;
    if (!inRange(rub(first), 500, 50000)) return `цена первого ${rub(first)} — вне 500–50 000 ₽`;
    return first.sourceUrl ? null : "у первого нет sourceUrl";
  }],
  ["Ostrovok, квартиры", async () => {
    const r = await live.liveLodging({ city: "Казань", checkIn: day(14), nights: 30, apartments: true });
    if (r.problem) return r.problem;
    return r.offers.length > 0 ? null : "квартир на 30 ночей нет";
  }],
  ["ЦБ", async () => {
    const r = await rateToRub("USD");
    if (r.problem) return r.problem;
    return inRange(r.cbr, 50, 200) ? null : `USD ${r.cbr} ₽ — вне 50–200`;
  }],
  ["OSRM", async () => {
    const tariff = { base: 0, includedKm: 0, includedMin: 0, perKm: 1, perMin: 0 };
    const r = await routeCost({ from: [37.6176, 55.7558], to: [37.4146, 55.9726], tariff }); // центр Москвы → Шереметьево
    if (r.problem) return r.problem;
    return inRange(r.km, 10, 100) ? null : `маршрут ${r.km} км — вне 10–100`;
  }],
  ["Open-Meteo", async () => {
    const r = await weatherFor({ points: [{ lat: 55.79, lon: 49.12 }], dateFrom: day(3), dateTo: day(5), only: "air" });
    if (r.problem) return r.problem;
    const air = r.results[0].air;
    return air.problem ?? (inRange(air.maxC, -50, 50) ? null : `температура ${air.maxC} — вне −50…50`);
  }],
];

export async function checkSources(checks = CHECKS) {
  const rows = [];
  for (const [name, run] of checks) {
    const t0 = Date.now();
    const why = await run().catch((e) => `исключение: ${e.message}`);
    rows.push({ name, ok: !why, why: why ?? "", seconds: Math.round((Date.now() - t0) / 100) / 10 });
  }
  return rows;
}

if (import.meta.main) {
  const rows = await checkSources();
  const at = new Date().toISOString().slice(0, 16).replace("T", " ");
  console.log(`проверка источников ${at} UTC`);
  for (const r of rows) console.log(`${r.ok ? "ок  " : "сбой"} · ${r.name.padEnd(18)} · ${String(r.seconds).padStart(5)} с${r.why ? ` · ${r.why}` : ""}`);
  const bad = rows.filter((r) => !r.ok);
  const stateFile = new URL("../data/sources-check.json", import.meta.url);
  // Нет файла или он повреждён — считаем, что раньше всё работало: проверка восстановится сама (ревью Codex).
  const before = await readFile(stateFile, "utf8").then((t) => { try { return JSON.parse(t).bad ?? []; } catch { return []; } }, () => []);
  const now = bad.map((r) => r.name);
  const broke = bad.filter((r) => !before.includes(r.name));
  const fixed = before.filter((n) => !now.includes(n));
  // Состояние запоминаем, только если уведомление ушло или слать некуда: иначе следующий запуск повторит попытку.
  const remember = () => mkdir(new URL("../data/", import.meta.url), { recursive: true }).then(() => writeFile(stateFile, JSON.stringify({ at, bad: now })));
  const { TELEGRAM_API_KEY: token, SOURCES_ALERT_CHAT_ID: chat } = process.env;
  if ((broke.length > 0 || fixed.length > 0) && token && chat) {
    const text = [
      `Источники, ${at} UTC.`,
      broke.length > 0 && `Сломалось:\n${broke.map((r) => `• ${r.name}: ${r.why}`).join("\n")}`,
      fixed.length > 0 && `Починилось: ${fixed.join(", ")}.`,
      bad.length > broke.length && `Всё ещё сбоит: ${bad.filter((r) => before.includes(r.name)).map((r) => r.name).join(", ")}.`,
    ].filter(Boolean).join("\n");
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000) }),
      signal: AbortSignal.timeout(15_000),
    }).catch((e) => ({ ok: false, status: e.message }));
    console.log(res.ok ? "уведомление отправлено" : `уведомление не ушло: ${res.status}`);
    if (res.ok) await remember();
  } else await remember();
  process.exitCode = bad.length > 0 ? 1 : 0;
}
