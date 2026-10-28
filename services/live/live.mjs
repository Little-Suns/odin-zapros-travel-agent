// Живые источники — предложения под произвольный запрос, которых нет в снимке эталонов
// (решение автора 2026-10-25: агент ищет варианты, а не летает по 10 шаблонам).
// Билеты — кэш поисков Aviasales через Travelpayouts Data API. Ошибки — данными: { problem, say }.
import { readFileSync } from "node:fs";
import { clean, DAY_MS, isIsoDate, routeCost } from "../../src/sources.mjs";

const TIMEOUT_MS = 25_000;
const PRICES_URL = "https://api.travelpayouts.com/aviasales/v3/prices_for_dates";
const PLACES_URL = "https://autocomplete.travelpayouts.com/places2";
const CITIES_URL = "https://api.travelpayouts.com/data/ru/cities.json";
// Строгая дата: 2026-02-31 шаблон проходит, а Date.parse молча уводит её в март (ревью Codex 2026-10-26).
const ISO_DAY = { test: (v) => isIsoDate(v) };
export { clean };
// Ссылка из Travelpayouts — относительный путь; «@evil.example/…» дал бы чужой хост — такие отбрасываем.
const aviasalesUrl = (link) => {
  try {
    const u = new URL(link, "https://www.aviasales.ru");
    return u.origin === "https://www.aviasales.ru" && link.startsWith("/") ? u.href : "https://www.aviasales.ru/";
  } catch {
    return "https://www.aviasales.ru/";
  }
};
const MAX_DAYS = 7;

// Один повтор при 5xx и сбое сети: Расписания отвечали 500 на обычный запрос, и агент бросал направление
// (веб-чат 2026-10-25). Таймаут не повторяем — иначе ожидание удваивается.
async function getJson(url, headers) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status >= 500 && attempt < 2) continue;
      if (!res.ok) return { problem: `HTTP ${res.status}` };
      return { json: await res.json() };
    } catch (e) {
      if (attempt < 2 && e?.name !== "TimeoutError") continue;
      return { problem: e.message };
    }
  }
}

// Город по-русски → код Travelpayouts и страна (проверено 2026-10-25: «Ташкент» → TAS, UZ).
// Найденные города запоминаем на процесс: стыковки через узлы (задача 4) спрашивают десятки пар городов за ход.
// Сбой не запоминаем — следующий вызов спросит снова. Память — на текущий fetch: тесты подменяют его своими ответами.
const cityMemos = new WeakMap();
export async function findCity(name) {
  if (!cityMemos.has(globalThis.fetch)) cityMemos.set(globalThis.fetch, new Map());
  const cityMemo = cityMemos.get(globalThis.fetch);
  const key = String(name ?? "").trim().toLowerCase();
  // Запоминаем сам запрос, а не ответ: параллельные поиски одного города не дублируют вызовы (ревью Codex 2026-10-27).
  if (!cityMemo.has(key)) cityMemo.set(key, resolveCity(name));
  const found = await cityMemo.get(key);
  if (found.problem && !found.notFound) cityMemo.delete(key);
  return found;
}

async function resolveCity(name) {
  const r = await getJson(`${PLACES_URL}?term=${encodeURIComponent(name)}&locale=ru&types[]=city`);
  const c = Array.isArray(r.json) ? r.json[0] : null;
  const tp = c?.code ? { code: c.code, name: c.name ?? name, countryCode: c.country_code ?? null, coordinates: c.coordinates ?? null } : null;
  // Подсказка Travelpayouts знает только города с аэропортами и подбирает похожее: на «Тверь» — Тель-Авив, и агент продал
  // билеты в Израиль к хостелу в Твери (прод 2026-10-27); Сысерть и Верхнюю Пышму не знает вовсе. Название не совпало —
  // сверяемся с геокодером Open-Meteo: точное совпадение далеко от подсказки — это другой город, без аэропорта
  // (code: null; рейсы к нему — через ближайший узел, viaHubs). Из одноимённых — ближайшее к подсказке: «Красная Поляна» —
  // это и посёлок у Сочи, и село под Кировом; дальше 500 км подсказку перебивает только крупный город — «Питер» это и
  // деревня в Пермском крае (проверено 2026-10-27).
  let found = tp;
  if (!tp || !sameName(tp.name, name)) {
    // Курорт из списка geo/resorts.json — его точка: на «Домбай» подсказка давала Дубай, а у посёлка в 405 жителей
    // геокодер не перебивал подсказку (порог крупного города). Рейсы к курорту — через узлы, как к городу без аэропорта.
    const resort = resortNamed(name);
    if (resort) return resort;
    const geo = await geocode(name);
    // Сверить не с чем — подсказку с чужим названием не берём: иначе при сбое геокодера Тверь снова стала бы Тель-Авивом.
    if (geo.problem) return { problem: `поиск города: ${r.problem ?? geo.problem}` };
    if (geo.places.length > 0) {
      const at = tp?.coordinates;
      const near = typeof at?.lat === "number" ? [...geo.places].sort((a, b) => distanceKm(a.coordinates, at) - distanceKm(b.coordinates, at))[0] : null;
      const big = geo.places[0];
      if (!tp) found = big;
      else if (near && distanceKm(near.coordinates, at) > 0 && distanceKm(near.coordinates, at) <= NEAR_KM) found = near;
      else if (big.population >= BIG_CITY) found = big;
    }
  }
  // Подсказка не ответила, а геокодер не знает — это сбой, а не «города нет».
  return found ?? (r.problem ? { problem: `поиск города: ${r.problem}` } : { problem: `город «${name}» не найден`, notFound: true });
}

// Горнолыжные курорты (geo/collect-resorts.mjs): название и другие названия → точка курорта. Нет файла — поиск как раньше.
const RESORTS = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../../geo/resorts.json", import.meta.url), "utf8")).resorts ?? [];
  } catch {
    return [];
  }
})();
export function resortNamed(name, resorts = RESORTS) {
  const r = resorts.find((x) => [x.name, ...(x.aka ?? [])].some((n) => sameName(n, name)));
  return r ? { code: null, name: r.name, countryCode: r.countryCode, coordinates: r.coordinates, noAirport: true, resort: true } : null;
}
// «Кортина д’Ампеццо» и «Кортина-д'Ампеццо» — одно название: регистр, ё, дефис, пробел и апостроф не различаем.
const nameKey = (s) => String(s ?? "").trim().toLowerCase().replace(/ё/g, "е").replace(/[’ʼ`´]/g, "'").replace(/[\s-]+/g, " ");
const sameName = (a, b) => nameKey(a) === nameKey(b);
// Геокодер Open-Meteo (без ключа; проверено 2026-10-27: Тверь, Сысерть, Верхняя Пышма — с координатами и населением):
// только точное совпадение названия у населённого пункта; одноимённые — по населению, выбирает findCity.
const GEO_URL = "https://geocoding-api.open-meteo.com/v1/search";
const BIG_CITY = 100_000;
const NEAR_KM = 500;
async function geocode(name) {
  const r = await getJson(`${GEO_URL}?name=${encodeURIComponent(name)}&count=10&language=ru&format=json`);
  if (r.problem) return { problem: r.problem };
  const places = (r.json?.results ?? [])
    .filter((x) => sameName(x.name, name) && /^PPL/.test(x.feature_code ?? "") && typeof x.latitude === "number")
    .sort((a, b) => (b.population ?? 0) - (a.population ?? 0))
    .map((x) => ({ code: null, name: x.name, countryCode: x.country_code ?? null, coordinates: { lat: x.latitude, lon: x.longitude }, population: x.population ?? 0, noAirport: true }));
  return { places };
}
// Город без аэропорта — «рейсов нет», а не сбой: legFinder не путает это с упавшим источником.
const noAirport = (c) => ({ offers: [], notFound: true, problem: `у «${c.name}» нет аэропорта`, say: `У «${c.name}» нет аэропорта — рейсы только через соседний город.` });

// Сбой сети — не «города нет»: иначе агент скажет пользователю, что Ташкента не существует.
const citySay = (r, name) => (r.notFound ? `Не нашёл город «${name}».` : "Справочник городов сейчас не ответил — повтори чуть позже.");

// Справочник городов (~3,5 МБ) грузим один раз на процесс: в ответе с ценами у назначения
// есть только код, а для визарана нужно знать страну.
let citiesCache = null;
async function cityDirectory() {
  if (citiesCache) return citiesCache;
  const r = await getJson(CITIES_URL);
  if (r.problem || !Array.isArray(r.json)) return { problem: `справочник городов: ${r.problem ?? "ответ не список"}` };
  citiesCache = new Map(
    r.json.map((c) => [
      c.code,
      {
        code: c.code,
        name: c.name ?? c.code,
        countryCode: c.country_code ?? null,
        coordinates: c.coordinates ?? null,
        airport: c.has_flightable_airport === true,
        timeZone: c.time_zone ?? null,
        nameEn: c.name_translations?.en ?? null,
      },
    ]),
  );
  return citiesCache;
}

// В ссылке варианта: t=[перевозчик][вылет 10 цифр][прилёт 10][длительность 6][аэропорты] — время местное,
// записанное как эпоха UTC; static_fare_key: H1 — ручная кладь, L1_<мест>_<кг> — багаж (сверено
// с тарифами Победы 2026-10-25); search_date=ДДММГГГГ — когда кэш обновлялся для этой цены.
function parseLink(link) {
  let params;
  try {
    params = new URL(link, "https://www.aviasales.ru").searchParams;
  } catch {
    return {};
  }
  const leg = (params.get("t") ?? "").match(/^(?:[A-Z0-9]{2}(?=\d{26}[A-Z]))?(\d{10})(\d{10})(\d{6})([A-Z]+)/);
  const key = params.get("static_fare_key") ?? "";
  const bag = key.match(/\|L1_(\d+)_(\d+)\|/);
  const day = (params.get("search_date") ?? "").match(/^(\d{2})(\d{2})(\d{4})$/);
  return {
    arriveLocal: leg ? new Date(Number(leg[2]) * 1000).toISOString().slice(0, 16) : null,
    baggage: bag ? `ручная кладь и багаж ${bag[1]} место до ${bag[2]} кг` : /\|H1\|/.test(key) ? "только ручная кладь" : "без ручной клади и багажа",
    cacheDate: day ? `${day[3]}-${day[2]}-${day[1]}` : null,
  };
}

const offsetText = (min) =>
  `${min < 0 ? "-" : "+"}${String(Math.floor(Math.abs(min) / 60)).padStart(2, "0")}:${String(Math.abs(min) % 60).padStart(2, "0")}`;
const hm = (iso) => iso.slice(11, 16);

// Момент времени → местное ISO со смещением в поясе IANA («Asia/Almaty»), только встроенным Intl.
function localIso(utcMs, timeZone) {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "longOffset",
      }).formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]),
    );
    const offset = parts.timeZoneName === "GMT" ? "+00:00" : parts.timeZoneName.replace("GMT", "");
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00${offset}`;
  } catch {
    return null;
  }
}

/** Местный прилёт конечного пункта: вылет + длительность по поясу назначения; без пояса — время из ссылки, если смещение
 * реальное (от −12 до +14 ч); иначе null. Время из ссылки у пересадок — время сегмента, поэтому оно только запасное. */
function arrivalOf(departAt, minutes, timeZone, arriveLocal) {
  if (!Number.isFinite(minutes)) return null;
  const arriveUtc = Date.parse(departAt) + minutes * 60_000;
  if (timeZone) return localIso(arriveUtc, timeZone);
  if (!arriveLocal) return null;
  const offset = Math.round((Date.parse(`${arriveLocal}Z`) - arriveUtc) / 60_000);
  return offset >= -720 && offset <= 840 ? `${arriveLocal}:00${offsetText(offset)}` : null;
}

function toOffer(f, component, origin, cities) {
  if (typeof f?.departure_at !== "string" || typeof f.price !== "number" || typeof f.link !== "string") return null;
  const { arriveLocal, baggage, cacheDate } = parseLink(f.link);
  const minutes = Number(f.duration_to ?? f.duration);
  // Прилёт = вылет + длительность, в местном времени по поясу города назначения из справочника. Время из ссылки у рейсов
  // с пересадкой — время сегмента, а не конечного прилёта: в веб-чате 2026-10-25 «08:15 → 23:30, 2 ч 55 мин» и пояс +17:20.
  // Пояса в справочнике нет — берём время из ссылки, но только если смещение реальное (от −12 до +14 ч).
  const dest = cities.get(f.destination) ?? { name: f.destination, countryCode: null };
  const arriveAt = arrivalOf(f.departure_at, minutes, dest.timeZone, arriveLocal);
  const days = arriveAt ? Math.round((Date.parse(arriveAt.slice(0, 10)) - Date.parse(f.departure_at.slice(0, 10))) / DAY_MS) : 0;
  const duration = Number.isFinite(minutes) ? `, ${Math.floor(minutes / 60)} ч${minutes % 60 ? ` ${minutes % 60} мин` : ""} в пути` : "";
  return {
    id: `live_${component === "transport_back" ? "back" : "out"}_${f.origin}_${f.destination}_${f.airline}${f.flight_number}_${f.departure_at.slice(0, 16).replace(/\D/g, "")}_${f.price}`,
    component,
    // «рейс» в начале — модель в живом прогоне 2026-10-26 назвала «N4 59» поездом: у поездов «поезд 001Ь», у рейсов было пусто.
    title:
      `рейс ${f.airline} ${f.flight_number}, ${origin.name} ${hm(f.departure_at)} → ${dest.name}${dest.countryCode ? ` (${dest.countryCode})` : ""} ` +
      `${arriveAt ? hm(arriveAt) + (days > 0 ? ` (+${days})` : "") : "— время прилёта не указано"}, ` +
      `${f.transfers ? `пересадок: ${f.transfers}` : "прямой"}${duration}`,
    route: { from: origin.name, to: dest.name },
    country: dest.countryCode,
    transport: "plane",
    // Коды аэропортов — чтобы посчитать такси от аэропорта прилёта и до аэропорта вылета.
    arrivalAirport: f.destination_airport ?? null,
    departureAirport: f.origin_airport ?? null,
    departAt: f.departure_at,
    arriveAt,
    price: { amount: f.price, currency: "RUB" },
    priceCovers: { travelers: 1, date: f.departure_at.slice(0, 10), baggage },
    note:
      `Цена из кэша поисков Aviasales (Travelpayouts), кэш обновлён ${cacheDate ?? "— дата не указана"}; ` +
      `перед покупкой проверь по ссылке${f.gate ? `. Продавец в кэше: ${f.gate}` : ""}`,
    sourceUrl: aviasalesUrl(f.link),
    // Решение автора 2026-10-25: показываем, когда обновлялся кэш, а не время нашего запроса.
    checkedAt: cacheDate,
    foundVia: "aggregator",
    live: true,
  };
}

/**
 * Живой поиск билетов в одну сторону. from — город вылета по-русски; to — город назначения
 * или ничего (тогда самые дешёвые направления); date..dateTo — дни вылета, не больше недели;
 * abroadOnly — только в другую страну; directOnly — только прямые.
 * Успех: { offers, origin, destination, days }. Неудача: { problem, say }.
 */
export async function liveFlights({ from, to, date, dateTo, component = "transport_out", abroadOnly = false, directOnly = false } = {}) {
  const token = process.env.TRAVELPAYOUTS_TOKEN;
  if (!token) return { problem: "нет TRAVELPAYOUTS_TOKEN в переменных окружения", say: "Живой поиск билетов сейчас недоступен." };
  if (typeof from !== "string" || !from.trim()) return { problem: "from — нужен город вылета", say: "Не понял, откуда лететь." };
  const last = dateTo ?? date;
  if (!ISO_DAY.test(date ?? "") || !ISO_DAY.test(last) || last < date) {
    return { problem: "date/dateTo — нужны даты YYYY-MM-DD, dateTo не раньше date", say: "Не понял даты вылета." };
  }
  const days = [];
  for (let t = Date.parse(date); t <= Date.parse(last) && days.length < MAX_DAYS; t += DAY_MS) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }

  const [origin, destination, cities] = await Promise.all([findCity(from), to ? findCity(to) : null, cityDirectory()]);
  if (origin.problem) return { problem: origin.problem, say: citySay(origin, from) };
  if (destination?.problem) return { problem: destination.problem, say: citySay(destination, to) };
  if (!origin.code) return noAirport(origin);
  if (destination && !destination.code) return noAirport(destination);
  if (cities.problem && abroadOnly) return { problem: cities.problem, say: "Не удалось узнать страны направлений — повтори позже." };
  const directory = cities.problem ? new Map() : cities;

  const answers = await Promise.all(
    days.map((d) =>
      getJson(
        `${PRICES_URL}?origin=${origin.code}${destination ? `&destination=${destination.code}` : ""}&departure_at=${d}` +
          `&one_way=true&direct=${directOnly === true}&sorting=price&limit=30&currency=rub&token=${token}`,
      ),
    ),
  );
  const ok = answers.filter((a) => a.json?.success === true);
  if (ok.length === 0) {
    return { problem: `билеты: ${answers[0]?.problem ?? "источник ответил без success"}`, say: "Живой источник билетов не ответил." };
  }

  const byId = new Map();
  for (const f of ok.flatMap((a) => a.json.data ?? [])) {
    if (Date.parse(f?.departure_at) <= Date.now()) continue; // кэш хранит и уже улетевшие рейсы
    const offer = toOffer(f, component, origin, directory);
    if (!offer) continue;
    if (abroadOnly && (!offer.country || offer.country === origin.countryCode)) continue;
    byId.set(offer.id, offer);
  }
  const offers = [...byId.values()].sort((a, b) => a.price.amount - b.price.amount);
  return { offers, origin, destination, days };
}

// ---- Билет туда-обратно одним заказом ----
// Вдохновение берёт цену туда-обратно (one_way=false), а plan_trip искал только билеты в одну сторону — и Анталья из
// вдохновения за 32 218 ₽ не собиралась: обратного билета в одну сторону на 08.11 в кэше нет (веб-чат 2026-10-26).
// Пара — по правилу снимка: у обратного сегмента цена 0 и bundledWith на билет туда (pricing.mjs).

/**
 * from, to — города по-русски; date — вылет туда, returnDate — вылет обратно, YYYY-MM-DD.
 * Успех: { pairs: [{ out, back }] } по возрастанию цены. Неудача: { problem, say }.
 */
export async function liveRoundTrips({ from, to, date, returnDate } = {}) {
  const token = process.env.TRAVELPAYOUTS_TOKEN;
  if (!token) return { problem: "нет TRAVELPAYOUTS_TOKEN в переменных окружения", say: "Живой поиск билетов сейчас недоступен." };
  if (!ISO_DAY.test(date ?? "") || !ISO_DAY.test(returnDate ?? "") || returnDate < date) {
    return { problem: "date/returnDate — даты YYYY-MM-DD, обратно не раньше", say: "Не понял даты поездки." };
  }
  const [origin, destination, cities] = await Promise.all([findCity(from), findCity(to), cityDirectory()]);
  if (origin.problem) return { problem: origin.problem, say: citySay(origin, from) };
  if (destination.problem) return { problem: destination.problem, say: citySay(destination, to) };
  if (!origin.code || !destination.code) return { ...noAirport(origin.code ? destination : origin), pairs: [] };
  const directory = cities.problem ? new Map() : cities;
  const r = await getJson(
    `${PRICES_URL}?origin=${origin.code}&destination=${destination.code}&departure_at=${date}&return_at=${returnDate}` +
      `&one_way=false&sorting=price&limit=30&currency=rub&token=${token}`,
  );
  if (r.problem || r.json?.success !== true) return { problem: `билеты туда-обратно: ${r.problem ?? "источник ответил без success"}`, say: "Живой источник билетов не ответил." };
  const pairs = [];
  for (const f of r.json.data ?? []) {
    if (typeof f?.return_at !== "string" || Date.parse(f.departure_at) <= Date.now()) continue;
    const out = toOffer({ ...f, duration: f.duration_to }, "transport_out", origin, directory);
    if (!out) continue;
    out.id = `${out.id}_rt`;
    out.title = `${out.title}; билет туда-обратно — цена за оба направления`;
    out.note = `${out.note}. Цена — за билет туда и обратно одним заказом`;
    // Прилёт обратно — в поясе дома на момент прилёта (переход на летнее время между вылетом туда и обратно меняет
    // смещение — ревью 2026-10-26). Пояса в справочнике нет — смещение из вылета туда, оно тоже домашнее.
    const minutes = Number(f.duration_back);
    const arriveUtc = Date.parse(f.return_at) + minutes * 60_000;
    const homeZone = directory.get(origin.code)?.timeZone;
    const homeOffset = f.departure_at.match(/([+-]\d{2}):(\d{2})$/);
    const offsetMin = homeOffset ? (homeOffset[1].startsWith("-") ? -1 : 1) * (Math.abs(Number(homeOffset[1])) * 60 + Number(homeOffset[2])) : null;
    const arriveAt = !Number.isFinite(minutes)
      ? null
      : homeZone
        ? localIso(arriveUtc, homeZone)
        : offsetMin !== null
          ? `${new Date(arriveUtc + offsetMin * 60_000).toISOString().slice(0, 16)}:00${offsetText(offsetMin)}`
          : null;
    const duration = Number.isFinite(minutes) ? `, ${Math.floor(minutes / 60)} ч${minutes % 60 ? ` ${minutes % 60} мин` : ""} в пути` : "";
    const back = {
      id: `${out.id}_back`,
      component: "transport_back",
      title:
        `рейс обратно в том же билете, ${out.route.to} ${hm(f.return_at)} → ${origin.name}${arriveAt ? ` ${hm(arriveAt)}` : " — время прилёта не указано"}, ` +
        `${f.return_transfers ? `пересадок: ${f.return_transfers}` : "прямой"}${duration}`,
      route: { from: out.route.to, to: origin.name },
      country: origin.countryCode ?? null,
      transport: "plane",
      arrivalAirport: f.origin_airport ?? null,
      departureAirport: f.destination_airport ?? null,
      departAt: f.return_at,
      arriveAt,
      price: { amount: 0, currency: "RUB" },
      priceCovers: { ...out.priceCovers, date: f.return_at.slice(0, 10) },
      bundledWith: out.id,
      note: "Входит в билет туда-обратно — цена указана у билета туда",
      sourceUrl: out.sourceUrl,
      checkedAt: out.checkedAt,
      foundVia: "aggregator",
      live: true,
    };
    pairs.push({ out, back });
  }
  return { pairs };
}

// ---- Вдохновение: самые дешёвые направления туда и обратно, когда город назначения не назван ----
// Решение автора 2026-10-26: кандидаты — из кэша билетов, не из головы модели. Запрос на весь месяц без обратной даты отдаёт
// 900 самых дешёвых поездок любой длины — 38 городов дешевле 15 тыс. ₽, Анталья только поездками на 50 дней (проверено
// 2026-10-26). Поэтому спрашиваем точную поездку: выезд и обратно через stayNights, unique=true — по варианту на город
// (~150 городов из Москвы). Месяц — каждый день выезда: выборка 1, 8, 15 и 22 теряла дешёвый вылет 3-го числа и города,
// которые в кэше есть только на другие дни (решение 2026-10-27). Несколько месяцев — каждый N-й день (N — число месяцев),
// чтобы запросов было не больше ~30 на подбор; запросы — пачками, а не все разом.
const DAY_REQUESTS_AT_ONCE = 10;

/**
 * from — город вылета по-русски; departure — день YYYY-MM-DD или месяц YYYY-MM; stayNights — ночей на месте.
 * Успех: { origin, destinations: [{ city, countryCode, coordinates, priceRub, departAt, returnAt, nights, minutesTo,
 * minutesBack, transfers, transfersBack, sourceUrl, checkedAt }] } — по одному самому дешёвому варианту на город, по возрастанию цены.
 * Неудача: { problem, say }.
 */
export async function cheapDestinations({ from, departure, stayNights, abroadOnly = false, maxMinutes = null, departureUntil = null } = {}) {
  const token = process.env.TRAVELPAYOUTS_TOKEN;
  if (!token) return { problem: "нет TRAVELPAYOUTS_TOKEN в переменных окружения", say: "Живой поиск направлений сейчас недоступен." };
  if (typeof from !== "string" || !from.trim()) return { problem: "from — нужен город вылета", say: "Не понял, откуда лететь." };
  if (!(isIsoDate(departure) || isIsoDate(`${departure}-01`) && departure?.length === 7)) {
    return { problem: "departure — YYYY-MM-DD или YYYY-MM, настоящая дата", say: "Не понял, когда ехать." };
  }
  if (!Number.isInteger(stayNights) || stayNights < 1) return { problem: "stayNights — целое от 1", say: "Не понял, на сколько поездка." };

  const today = new Date(Date.now()).toISOString().slice(0, 10);
  const tomorrow = new Date(Date.parse(today) + DAY_MS).toISOString().slice(0, 10);
  // Текущий месяц после 22-го: выборка пуста, но завтра ещё можно уехать (ревью 2026-10-26).
  // «Любые даты до 1 января» — выборка по всем месяцам от departure до departureUntil (Telegram 2026-10-26).
  // Не больше 4 месяцев — 16 запросов кэша; шире — причина, а не молча обрезанный диапазон.
  const months = [departure.slice(0, 7)];
  if (isIsoDate(departureUntil ?? "")) {
    while (months.at(-1) < departureUntil.slice(0, 7)) {
      const [y, m] = months.at(-1).split("-").map(Number);
      months.push(m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`);
    }
    if (months.length > 4) return { problem: "диапазон выезда больше 4 месяцев", say: "Это больше четырёх месяцев — назовите диапазон покороче, например «в ноябре–декабре»." };
  }
  // Окно выезда — от названного дня (или 1-го числа, но не раньше завтра) до departureUntil (или конца последнего месяца):
  // каждый день, а при нескольких месяцах — каждый N-й, считая от начала окна; первый день окна в выборке всегда.
  const fromDay = departure.length === 7 ? `${departure}-01` : departure;
  const start = fromDay > today ? fromDay : tomorrow;
  const [ly, lm] = months.at(-1).split("-").map(Number);
  const monthEnd = new Date(Date.UTC(ly, lm, 0)).toISOString().slice(0, 10);
  const end = isIsoDate(departureUntil ?? "") ? departureUntil : monthEnd;
  // Короткое окно («новогодние: выезд 30.12–02.01») — каждый день, сколько бы месяцев оно ни задело (ревью Codex 2026-10-27).
  const step = (Date.parse(end) - Date.parse(start)) / DAY_MS <= 7 ? 1 : months.length;
  const window = [];
  for (let d = start; d <= end; d = new Date(Date.parse(d) + step * DAY_MS).toISOString().slice(0, 10)) window.push(d);
  const days = departure.length === 10 && !departureUntil ? [departure] : window;
  // Конец диапазона раньше начала — не «месяц прошёл»: модель перепутала даты (ревью 2026-10-28).
  if (days.length === 0 && departureUntil && end < tomorrow) return { problem: `departureUntil ${end} уже прошёл`, say: "Эти даты уже прошли — назови будущие." };
  if (days.length === 0 && departureUntil && end < start) return { problem: `departureUntil ${end} раньше начала окна ${start}`, say: "Конец диапазона дат раньше начала — уточни, когда ехать." };
  if (days.length === 0) return { problem: `месяц ${departure} уже прошёл`, say: "Этот месяц уже почти прошёл — назови следующий." };
  const [origin, cities] = await Promise.all([findCity(from), cityDirectory()]);
  if (origin.problem) return { problem: origin.problem, say: citySay(origin, from) };
  if (!origin.code) return { problem: `у «${origin.name}» нет аэропорта`, say: `У «${origin.name}» нет аэропорта — назови ближайший город с аэропортом.` };
  if (cities.problem) return { problem: cities.problem, say: "Справочник городов сейчас не ответил — повтори чуть позже." };
  const answers = [];
  for (let i = 0; i < days.length; i += DAY_REQUESTS_AT_ONCE) {
    answers.push(
      ...(await Promise.all(
        days.slice(i, i + DAY_REQUESTS_AT_ONCE).map((d) =>
          getJson(
            `${PRICES_URL}?origin=${origin.code}&departure_at=${d}&return_at=${new Date(Date.parse(d) + stayNights * DAY_MS).toISOString().slice(0, 10)}` +
              // С пределом времени — все билеты, а не один самый дешёвый на направление: самый дешёвый в Шарм-эш-Шейх
              // бывает с долгой пересадкой, а в пределе есть дороже (Telegram 2026-10-26: Египет «дольше 10 ч»).
              `&one_way=false&unique=${maxMinutes ? "false" : "true"}&sorting=price&limit=1000&currency=rub&token=${token}`,
          ),
        ),
      )),
    );
  }
  const ok = answers.filter((a) => a.json?.success === true);
  if (ok.length === 0) return { problem: `направления: ${answers[0]?.problem ?? "источник ответил без success"}`, say: "Живой источник билетов не ответил." };

  const best = new Map();
  for (const f of ok.flatMap((a) => a.json.data ?? [])) {
    if (typeof f?.price !== "number" || typeof f.departure_at !== "string" || typeof f.return_at !== "string" || typeof f.link !== "string") continue;
    if (Date.parse(f.departure_at) <= Date.now() || f.destination === origin.code) continue;
    const city = cities.get(f.destination);
    if (abroadOnly && (!city?.countryCode || city.countryCode === origin.countryCode)) continue;
    if (maxMinutes && (Number(f.duration_to) > maxMinutes || Number(f.duration_back) > maxMinutes)) continue;
    if (best.has(f.destination) && best.get(f.destination).priceRub <= f.price) continue;
    best.set(f.destination, {
      code: f.destination,
      city: city?.name ?? f.destination,
      countryCode: city?.countryCode ?? null,
      coordinates: city?.coordinates ?? null,
      priceRub: f.price,
      departAt: f.departure_at,
      returnAt: f.return_at,
      nights: Math.round((Date.parse(f.return_at.slice(0, 10)) - Date.parse(f.departure_at.slice(0, 10))) / DAY_MS),
      minutesTo: Number(f.duration_to ?? NaN),
      minutesBack: Number(f.duration_back ?? NaN),
      transfers: f.transfers ?? null,
      transfersBack: f.return_transfers ?? null,
      sourceUrl: aviasalesUrl(f.link),
      checkedAt: parseLink(f.link).cacheDate,
      // День въезда для визы: прилёт в конечный пункт по его поясу (ревью 2026-10-26: у пересадок время в ссылке — сегмента).
      arriveLocal: arrivalOf(f.departure_at, Number(f.duration_to ?? NaN), city?.timeZone, parseLink(f.link).arriveLocal),
    });
  }
  // Часть дней кэш не отдал (429, таймаут) — выборка уже, говорим об этом, а не молчим (ревью 2026-10-28).
  const missedDays = answers.length - ok.length;
  return { origin, destinations: [...best.values()].sort((a, b) => a.priceRub - b.priceRub), ...(missedDays > 0 ? { missedDays, askedDays: answers.length } : {}) };
}

// ---- Яндекс Расписания: поезда, автобусы и рейсы между городами, в том числе между странами ----
// Проверено 2026-10-25: Ташкент → Шымкент отдаёт поезд 001Ь «Ташкент — Алматы» и рейсы; цен у поездов нет.
// На ошибках API кладёт в ответ адрес запроса вместе с ключом — тело ошибки наружу не отдаём, только HTTP-статус.
const RASP_URL = "https://api.rasp.yandex.net/v3.0";
const TRANSPORT_NAMES = { train: "поезд", suburban: "электричка", bus: "автобус", plane: "рейс", water: "теплоход", helicopter: "вертолёт" };

// Цены поездов: у API Расписаний их нет, а страница поиска rasp.yandex.ru/search/train/ их показывает
// (решение автора 2026-10-25 — снимать через Playwright; robots.txt поиск не закрывает). Тарифы приходят
// двумя путями: из кэша — в window.INITIAL_STATE, иначе — ответами /api/batch. Форма у ответов разная,
// поэтому обходим JSON целиком и берём любые объекты-сегменты с номером, отправлением и tariffs.classes.
const CLASS_NAMES = { sitting: "сидячие", platzkarte: "плацкарт", compartment: "купе", suite: "СВ", soft: "люкс", common: "общий" };

// Цены поездов России — из поиска Tutu, которым питается партнёрский виджет Tutu в Travelpayouts (решение автора 2026-10-26:
// страницу цен Яндекс Расписаний закрыла капча). Проверено 2026-10-26: цена «от» по классам без привязки к дате (параметр
// даты ответ не меняет) — поэтому «примерно»; коды — экспресс-коды вокзалов, Яндекс отдаёт их с show_systems=express;
// номера поездов совпадают с Яндексом (130Х, 024М, 056М). Ключ не нужен.
const TUTU_TRAINS = "https://suggest.travelpayouts.com/search?service=tutu_trains";
const TUTU_CLASSES = { sedentary: "сидячие", plazcard: "плацкарт", coupe: "купе", lux: "СВ", soft: "люкс", common: "общий" };
export async function tutuTrainPrices({ fromStation, toStation }) {
  const r = await getJson(`${TUTU_TRAINS}&term=${fromStation}&term2=${toStation}`);
  if (r.problem || !Array.isArray(r.json?.trips)) return { problem: `цены Tutu: ${r.problem ?? "ответ без trips"}` };
  const prices = new Map();
  for (const t of r.json.trips) {
    const classes = (t.categories ?? []).filter((c) => typeof c?.price === "number").map((c) => ({ name: TUTU_CLASSES[c.type] ?? c.type, amount: c.price }));
    if (typeof t.trainNumber === "string" && classes.length > 0) prices.set(t.trainNumber, classes);
  }
  return { prices, url: `https://www.tutu.ru${r.json.url ?? "/poezda/"}` };
}

export function trainTariffsFrom(json, found = new Map()) {
  const walk = (v, depth) => {
    if (!v || typeof v !== "object" || depth > 20) return;
    const number = v.number ?? v.thread?.number;
    const classes = v.tariffs?.classes;
    if (typeof v.departure === "string" && typeof number === "string" && classes && typeof classes === "object") {
      const list = Object.entries(classes)
        .filter(([, t]) => typeof t?.price?.value === "number")
        .map(([name, t]) => ({ name, amount: t.price.value, currency: t.price.currency ?? "RUB", seats: t.seats ?? null }));
      if (list.length > 0) found.set(`${number}|${Date.parse(v.departure)}`, list);
    }
    for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(json, 0);
  return found;
}

// Очередь браузеров: каждый Chrome — 150–300 МБ, а planTrip просит жильё по частям поездки параллельно, ходов агента —
// до 6 разом; на VM 2 ГБ и в контейнере ~900 МБ без предела сервис убивает OOM. Слот освобождённый передаётся ждущему
// напрямую. Ждём не дольше waitMs: вызов из src/remote.mjs обрывается через 150 с, и ожидание плюс заход должны в них уложиться.
export function browserSlots(limit, waitMs) {
  let busy = 0;
  const waiting = [];
  return async (fn) => {
    if (busy < limit) busy += 1;
    else {
      const got = await new Promise((resolve) => {
        const wake = () => (clearTimeout(timer), resolve(true));
        const timer = setTimeout(() => (waiting.splice(waiting.indexOf(wake), 1), resolve(false)), waitMs);
        waiting.push(wake);
      });
      if (!got) return { problem: `живой сервис занят: все браузеры (${limit}) в работе, очередь не сдвинулась за ${waitMs / 1000} с — повтори позже` };
    }
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else busy -= 1;
    }
  };
}
const browserSlot = browserSlots(Math.max(1, Number(process.env.LIVE_BROWSERS) || 2), 60_000);

// Все заходы браузером — только здесь: слот, запуск Chrome и закрытие в finally даже при сбое. Ошибка — данными с меткой.
function withBrowser(label, fn) {
  return browserSlot(async () => {
    let chromium;
    try {
      ({ chromium } = await import("playwright-core"));
    } catch {
      return { problem: "нет playwright-core — выполни npm install" };
    }
    let browser;
    try {
      browser = await chromium.launch({ channel: "chrome", headless: true });
      return await fn(browser);
    } catch (e) {
      return { problem: `${label}: ${String(e.message).split("\n")[0]}` };
    } finally {
      await browser?.close().catch(() => null);
    }
  });
}

// Капчу не обходим — называем причиной. Проверено 2026-10-26: Расписания показывают headless Chrome «Вы не робот»
// на странице поиска поездов, и цены поездов пропадают целиком.
const CAPTCHA = "Яндекс показал проверку «Вы не робот» — автоматически цену не снять";

// Один заход браузера на направление и дату. Успех: { tariffs: Map «номер|отправление» → классы }. Неудача: { problem }.
// ponytail: новый браузер на каждый вызов (~2 с); держать один открытым — если поездов в запросах станет много.
export function trainTariffsFromPage({ fromCode, toCode, date }) {
  return withBrowser("страница цен поездов", async (browser) => {
    const found = new Map();
    const page = await browser.newPage({ locale: "ru-RU" });
    const bodies = [];
    page.on("response", (r) => {
      if (r.url().startsWith("https://rasp.yandex.ru/api/batch")) bodies.push(r.json().then((j) => trainTariffsFrom(j, found)).catch(() => null));
    });
    await page.goto(`https://rasp.yandex.ru/search/train/?fromId=${fromCode}&toId=${toCode}&when=${date}`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });
    if (/showcaptcha/.test(page.url())) return { problem: CAPTCHA };
    trainTariffsFrom(await page.evaluate(() => window.INITIAL_STATE?.search ?? null), found);
    // Цены не из кэша страница догружает сама: ждём, пока они не появятся в тексте (проверено на 28.10 — около 2 с).
    await page
      .waitForFunction(() => !window.INITIAL_STATE?.search?.queryingPrices || /от\s[\d\s ]+₽/.test(document.body.innerText), null, { timeout: 15_000 })
      .catch(() => null);
    await Promise.all(bodies);
    return { tariffs: found };
  });
}

// Ключи Расписаний — списком через запятую в YANDEX_RASP_API_KEY (решение автора 2026-10-27): лимит — 500 запросов в
// сутки, исчерпанный ключ отвечает 429 («Ключ не активен») и блокирует весь аккаунт, поэтому ключи — с разных аккаунтов.
// Ключ с 429 откладываем на час и тут же повторяем запрос со следующим; на лимите все — сбой с причиной, а не «поездов нет».
const RASP_REST_MS = 3_600_000;
const raspResting = new Map();
export const raspKeys = (env = process.env) => String(env.YANDEX_RASP_API_KEY ?? "").split(",").map((k) => k.trim()).filter(Boolean);
// Удачные ответы запоминаем на 3 часа (решение автора 2026-10-27: беречь лимит прода) — вместе с моментом получения:
// по нему ставится время проверки предложения, а не «сейчас». ponytail: до RASP_MEMO_LIMIT записей, старые вытесняются.
const RASP_MEMO_MS = 3 * 3_600_000;
const RASP_MEMO_LIMIT = 2000;
const raspMemo = new Map();
export async function raspGet(pathAndQuery) {
  // Старше 3 ч — удаляем, а не просто не используем: условия Расписаний разрешают только временное хранение (п. 3.2.4).
  // Записи по порядку вставки — с начала, пока просрочены.
  for (const [k, v] of raspMemo) {
    if (Date.now() - Date.parse(v.fetchedAt) < RASP_MEMO_MS) break;
    raspMemo.delete(k);
  }
  const hit = raspMemo.get(pathAndQuery);
  if (hit) return hit;
  const keys = raspKeys();
  for (const key of keys) {
    // Проверяем перед каждой попыткой: параллельный запрос мог только что получить 429 на этом ключе (ревью Codex).
    if (raspResting.get(key) > Date.now()) continue;
    const r = await getJson(`${RASP_URL}${pathAndQuery}&apikey=${encodeURIComponent(key)}`);
    // 401 и 403 — ключ отозван или неверен: тоже не повод бросать поиск, пока есть другие.
    if (!/HTTP (401|403|429)\b/.test(r.problem ?? "")) {
      if (r.problem) return r;
      const got = { ...r, fetchedAt: new Date().toISOString() };
      raspMemo.delete(pathAndQuery);
      raspMemo.set(pathAndQuery, got);
      if (raspMemo.size > RASP_MEMO_LIMIT) raspMemo.delete(raspMemo.keys().next().value);
      return got;
    }
    raspResting.set(key, Date.now() + RASP_REST_MS);
  }
  return { problem: `HTTP 429 — все ключи Расписаний на лимите (${keys.length})` };
}

// Код города в Расписаниях — по координатам из автоподсказки Travelpayouts. Коды запоминаем на процесс:
// у ключа дневной лимит запросов, а на каждый поиск уходило по два лишних.
const raspCodes = new Map();
async function raspCity(city) {
  const { lat, lon } = city.coordinates ?? {};
  if (typeof lat !== "number" || typeof lon !== "number") return { problem: `у города «${city.name}» нет координат`, notFound: true };
  const cached = raspCodes.get(`${lat},${lon}`);
  if (cached) return { code: cached };
  const r = await raspGet(`/nearest_settlement/?lat=${lat}&lng=${lon}&distance=30&lang=ru_RU&format=json`);
  if (r.problem) return { problem: `Расписания не ответили на поиск города «${city.name}»: ${r.problem}` };
  if (!r.json?.code) return { problem: `Расписания не нашли город «${city.name}»`, notFound: true };
  raspCodes.set(`${lat},${lon}`, r.json.code);
  return { code: r.json.code };
}

/**
 * Живое расписание между городами: прямые варианты на дату. transport — any | train | bus | suburban | plane.
 * Цен у поездов и автобусов источник обычно не даёт — у таких предложений price: null.
 * Успех: { offers, origin, destination }. Неудача: { problem, say }.
 */
export async function liveSchedule(
  { from, to, date, component = "transport_out", transport = "any" } = {},
  { trainTariffs = trainTariffsFromPage, tutu = tutuTrainPrices, now = Date.now() } = {},
) {
  if (raspKeys().length === 0) return { problem: "нет YANDEX_RASP_API_KEY в переменных окружения", say: "Живое расписание сейчас недоступно." };
  if (typeof from !== "string" || !from.trim() || typeof to !== "string" || !to.trim()) {
    return { problem: "from/to — нужны города отправления и назначения", say: "Не понял, откуда и куда ехать." };
  }
  if (!ISO_DAY.test(date ?? "")) return { problem: "date — нужна дата YYYY-MM-DD", say: "Не понял дату поездки." };

  const [origin, destination] = await Promise.all([findCity(from), findCity(to)]);
  if (origin.problem) return { problem: origin.problem, say: citySay(origin, from) };
  if (destination.problem) return { problem: destination.problem, say: citySay(destination, to) };
  const [a, b] = await Promise.all([raspCity(origin), raspCity(destination)]);
  // Репетиция 2026-10-27: HTTP 429 (лимит ключа) выдавался за «город неизвестен», и агент говорил, что поездов нет.
  const failed = [a, b].find((x) => x.problem);
  if (failed) return { problem: failed.problem, say: failed.notFound ? "Расписания не знают один из городов." : "Расписания поездов сейчас не отвечают — повтори позже; это не значит, что поездов нет." };

  const types = transport === "any" ? "" : `&transport_types=${transport}`;
  const r = await raspGet(`/search/?from=${a.code}&to=${b.code}&date=${date}${types}&limit=100&lang=ru_RU&format=json&show_systems=express`);
  if (r.problem) return { problem: `расписание: ${r.problem}`, say: "Живое расписание не ответило." };

  // Из памяти raspGet — время получения ответа, а не «сейчас»: время проверки в карточке должно быть честным.
  const checkedAt = `${(r.fetchedAt ?? new Date().toISOString()).slice(0, 19)}Z`;
  const sourceUrl = `https://rasp.yandex.ru/search/?fromId=${a.code}&toId=${b.code}&when=${date}`;
  // Варианты с пересадкой приходят без нитки (thread) — ponytail: берём только прямые, пересадки добавить при нужде.
  const segments = (r.json?.segments ?? []).filter((s) => s?.thread && typeof s.departure === "string" && typeof s.arrival === "string");
  // Ушедшие не предлагаем, но считаем: в веб-чате 2026-10-25 агент ночью взял поезд, ушедший в 14:41, а в другой раз
  // получил «вариантов нет» на сегодня и не догадался искать на завтра.
  const departed = segments.filter((s) => Date.parse(s.departure) <= now).length;
  const offers = segments
    .filter((s) => Date.parse(s.departure) > now)
    .map((s) => {
      const place = (s.tickets_info?.places ?? []).find((p) => typeof p?.price?.whole === "number");
      const minutes = Math.round((Date.parse(s.arrival) - Date.parse(s.departure)) / 60_000);
      const days = Math.round((Date.parse(s.arrival.slice(0, 10)) - Date.parse(s.departure.slice(0, 10))) / DAY_MS);
      const kind = TRANSPORT_NAMES[s.thread.transport_type] ?? s.thread.transport_type;
      return {
        id: `live_rasp_${component === "transport_back" ? "back" : "out"}_${s.thread.uid}_${s.departure.slice(0, 16).replace(/\D/g, "")}`,
        component,
        title:
          `${kind} ${s.thread.number} «${s.thread.title}», ${s.from?.title} ${hm(s.departure)} → ${s.to?.title} ${hm(s.arrival)}` +
          `${days > 0 ? ` (+${days})` : ""}, ${Math.floor(minutes / 60)} ч${minutes % 60 ? ` ${minutes % 60} мин` : ""} в пути`,
        route: { from: origin.name, to: destination.name },
        country: destination.countryCode,
        transport: s.thread.transport_type,
        number: s.thread.number,
        departAt: s.departure,
        arriveAt: s.arrival,
        price: place ? { amount: place.price.whole + (place.price.cents ?? 0) / 100, currency: place.currency ?? "RUB" } : null,
        priceCovers: { travelers: 1, date: s.departure.slice(0, 10) },
        note: place ? "Цена из Яндекс Расписаний" : "Расписание из Яндекс Расписаний; цену источник не даёт — проверь у перевозчика",
        sourceUrl,
        checkedAt,
        foundVia: "other",
        live: true,
        stations: [s.from?.codes?.express, s.to?.codes?.express],
      };
    });
  // Цены поездов — сначала Tutu, по запросу на пару вокзалов.
  const pairs = new Map();
  for (const o of offers) {
    const [f, t] = o.stations;
    if (o.transport === "train" && !o.price && /^\d{7}$/.test(f ?? "") && /^\d{7}$/.test(t ?? "")) pairs.set(`${f}|${t}`, [f, t]);
  }
  const tutuAnswers = new Map(await Promise.all([...pairs].map(async ([k, [fromStation, toStation]]) => [k, await tutu({ fromStation, toStation })])));
  for (const o of offers) {
    if (o.price) continue; // цена Яндекса — на дату, она точнее примерной Tutu
    const got = tutuAnswers.get(o.stations.join("|"));
    const classes = got?.prices?.get(o.number);
    if (!classes) continue;
    o.price = { amount: Math.min(...classes.map((c) => c.amount)), currency: "RUB" };
    o.priceClasses = classes.map((c) => `${c.name} от ${Math.round(c.amount)} ₽`).join(", ");
    o.note = `Примерная цена Tutu — «от», без привязки к дате; точную на ${date} проверь по ссылке. Классы: ${o.priceClasses}`;
    o.sourceUrl = got.url;
  }
  for (const o of offers) delete o.stations;
  // Чего нет у Tutu — со страницы поиска Расписаний, одним заходом браузера на все поезда направления.
  const trains = offers.filter((o) => o.transport === "train" && !o.price);
  if (trains.length > 0) {
    const pageUrl = `https://rasp.yandex.ru/search/train/?fromId=${a.code}&toId=${b.code}&when=${date}`;
    const got = await trainTariffs({ fromCode: a.code, toCode: b.code, date });
    for (const o of trains) {
      o.sourceUrl = pageUrl;
      const classes = got.tariffs?.get(`${o.number}|${Date.parse(o.departAt)}`);
      if (!classes) {
        if (got.problem) o.note = `Расписание из Яндекс Расписаний; цену со страницы снять не удалось (${got.problem}) — проверь по ссылке`;
        continue;
      }
      const cheapest = classes.reduce((m, c) => (c.amount < m.amount ? c : m));
      o.price = { amount: cheapest.amount, currency: cheapest.currency };
      o.priceClasses = classes
        .map((c) => `${CLASS_NAMES[c.name] ?? c.name} от ${Math.round(c.amount)} ${c.currency === "RUB" ? "₽" : c.currency}${c.seats != null ? ` (мест: ${c.seats})` : ""}`)
        .join(", ");
      o.note = `Цена со страницы Яндекс Расписаний — примерная, с комиссией Яндекса. Классы: ${o.priceClasses}`;
    }
  }
  return { offers, origin, destination, departed };
}

// Ближайшие города других стран — по прямой, по справочнику Travelpayouts. Считает код: в веб-чате 2026-10-25
// модель для визарана из Ташкента сама выбрала Алматы, хотя Шымкент в 119 км. Берём только города с аэропортом —
// это отсекает посёлки, до которых нет ни поездов, ни рейсов.
const toRad = (x) => (x * Math.PI) / 180;
function distanceKm(a, b) {
  const h = Math.sin(toRad(b.lat - a.lat) / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(toRad(b.lon - a.lon) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

export async function nearestForeignCities(name, limit = 4, { directory } = {}) {
  const [origin, cities] = await Promise.all([findCity(name), directory ?? cityDirectory()]);
  if (origin.problem) return { problem: origin.problem, say: citySay(origin, name) };
  if (cities.problem) return { problem: cities.problem, say: "Справочник городов сейчас не ответил — повтори чуть позже." };
  const from = origin.coordinates;
  if (typeof from?.lat !== "number" || typeof from?.lon !== "number" || !origin.countryCode) {
    return { problem: `у города «${name}» нет координат или страны`, say: `Не знаю, где находится «${name}».` };
  }
  const near = [...cities.values()]
    .filter((c) => c.airport && c.countryCode && c.countryCode !== origin.countryCode && typeof c.coordinates?.lat === "number")
    .map((c) => ({ name: c.name, countryCode: c.countryCode, km: Math.round(distanceKm(from, c.coordinates)) }))
    .sort((a, b) => a.km - b.km)
    .slice(0, limit);
  return { origin, cities: near };
}

// Города с аэропортом рядом с городом цели — узлы прилёта для стыковок (правило П1; next-steps, задача 4): в Ханчжоу дорого
// лететь, а Шанхай в 165 км с поездом. Любая страна; сам город — не узел.
export async function airportCitiesNear(name, { radiusKm = 300, limit = 4 } = {}, { directory } = {}) {
  const [origin, cities] = await Promise.all([findCity(name), directory ?? cityDirectory()]);
  if (origin.problem) return { problem: origin.problem, say: citySay(origin, name) };
  if (cities.problem) return { problem: cities.problem, say: "Справочник городов сейчас не ответил — повтори чуть позже." };
  const at = origin.coordinates;
  if (typeof at?.lat !== "number" || typeof at?.lon !== "number") return { problem: `у города «${name}» нет координат`, say: `Не знаю, где находится «${name}».` };
  const near = [...cities.values()]
    .filter((c) => c.airport && c.code !== origin.code && typeof c.coordinates?.lat === "number")
    .map((c) => ({ name: c.name, countryCode: c.countryCode, km: Math.round(distanceKm(at, c.coordinates)) }))
    .filter((c) => c.km > 0 && c.km <= radiusKm)
    .sort((a, b) => a.km - b.km)
    .slice(0, limit);
  return { origin, cities: near };
}

// Наземный выезд в другую страну без города назначения: расписание до ближайших городов других стран.
// По очереди, а не разом: у каждого направления с поездами свой заход браузера за ценами.
// limit 6: часть ближайших «городов с аэропортом» — посёлки, которых нет в Расписаниях (Раззаков, Баткен у Ташкента).
export async function liveScheduleAbroad({ from, date, component = "transport_out", transport = "any", limit = 6 } = {}, deps = {}) {
  const near = await nearestForeignCities(from, limit, deps);
  if (near.problem) return near;
  const results = [];
  for (const city of near.cities) results.push({ city, ...(await liveSchedule({ from, to: city.name, date, component, transport }, deps)) });
  return { origin: near.origin, results };
}

// ---- Ostrovok: жильё для поездок вне снимка (решение автора 2026-10-25 — Playwright, пока нет ключа ETG) ----
// Проверено 2026-10-25: город → регион и адрес выдачи — multicomplete.json без браузера; страница города
// /hotel/<страна>/<город>/ сама запрашивает POST /hotel/search/v2/site/serp — 20 самых дешёвых отелей с тарифами.
// robots.txt эти адреса не закрывает (закрыт /hotels*); капчи для Chrome без окна нет.
const OSTROVOK = "https://ostrovok.ru";
// «Bed in Dorm» пришёл в веб-чате 2026-10-25 первым вариантом «только отдельный номер» — английские названия тоже ловим.
const SHARED_BED = /кровать в общем|место в общем|койко|капсул|\bdorm|shared room/i;
// Женский или мужской общий номер: пола пользователя агент не знает (прод 2026-10-27: мужчине — «Кровать в общем номере
// (женский номер)»). Такие тарифы не предлагаем, смешанные общие номера остаются.
const ONE_GENDER = /женск|мужск|\bfemale\b|\bmale\b|for (women|men)\b/i;
const MEALS = { nomeal: "без питания", breakfast: "завтрак", halfboard: "полупансион", fullboard: "полный пансион", allinclusive: "всё включено", ultraallinclusive: "ультра всё включено" };
// «Всё включено» — по коду питания тарифа: адресом выдачи Ostrovok его не задать (проверено 2026-10-26: meal_types и meals
// с all_inclusive / all-inclusive не применяются, а stars, beach_distance и amenities=has_pool — применяются).
const ALL_INCLUSIVE = (rate) => [...(rate.meal ?? []), ...(rate.meal_data?.meals ?? []).map((m) => m?.value)].some((m) => /all.?inclusive|allinclusive/i.test(String(m ?? "")));
const ruDate = (iso) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
// Питание, в которое входит завтрак.
const WITH_BREAKFAST = new Set(["breakfast", "halfboard", "fullboard", "allinclusive"]);
// Гости в адресе выдачи: «2and7» — двое взрослых и ребёнок 7 лет, номер считается на троих (проверено 2026-10-26).
// «2and7and3» и «2and7,3» сайт молча обрезает до «2»; «2and7.3» сохраняет, но номер всё равно считает на троих —
// Поэтому тариф берём, только если его occupancy покрывает всех (ревью 2026-10-26): иначе семья из четырёх получит
// номер на троих и заниженную сумму.
const guestsParam = (adults, childrenAges = []) => `${adults}${childrenAges.length > 0 ? `and${childrenAges.join(".")}` : ""}`;

async function ostrovokRegion(name) {
  const r = await getJson(`${OSTROVOK}/api/site/multicomplete.json?query=${encodeURIComponent(name)}&locale=ru`, {
    "User-Agent": "Mozilla/5.0 (odin-zapros travel agent)",
  });
  if (r.problem) return { problem: `подсказка городов Ostrovok: ${r.problem}` };
  const regions = r.json?.regions ?? [];
  // Сначала точное имя: «Московская область» — регион, а не первый город подсказки (Химки) — 2026-10-27.
  const exact = regions.find((x) => x.slug && String(x.name).toLowerCase() === String(name).trim().toLowerCase());
  const region = exact ?? regions.find((x) => x.type === "City" && x.slug) ?? regions.find((x) => x.slug);
  if (!region) return { problem: `город «${name}» не найден на Ostrovok`, notFound: true };
  return { id: region.id, name: region.name, slug: region.slug, countryCode: region.country_code ?? null, type: region.type ?? null };
}

// Ответ выдачи → предложения в формате снимка: у каждого отеля самый дешёвый подходящий тариф.
// Общая ванная — всё ещё отдельный номер (О1); кровать в общем номере — нет.
// Отметки отеля — serp_filters выдачи: has_pets — «можно с животными», has_kids — «подходит для детей» (2026-10-26).
export function lodgingOffersFrom(
  serp,
  { region, checkIn, checkOut, nights, guests = 1, childrenAges = [], privateRoomOnly = false, withPets = false, spa = false, breakfast = false, freeCancellation = false, allInclusive = false, checkedAt },
) {
  const offers = [];
  const wide = region?.type != null && region.type !== "City";
  for (const h of serp?.hotels ?? []) {
    const v = h?.static_vm;
    if (!v?.name) continue;
    const marks = Array.isArray(v.serp_filters) ? v.serp_filters : [];
    if (withPets && !marks.includes("has_pets")) continue;
    if (spa && !marks.includes("has_spa")) continue;
    const priced = (h.rates ?? [])
      .map((rate) => ({ rate, pay: rate?.payment_options?.payment_types?.[0] }))
      // Условия — к тарифу, а не к отелю: самый дешёвый тариф обычно без питания, хотя у того же отеля есть с завтраком.
      .filter(
        ({ rate, pay }) =>
          Number.isFinite(Number(pay?.show_amount)) &&
          (!privateRoomOnly || !SHARED_BED.test(rate.room_name ?? "")) &&
          !ONE_GENDER.test(rate.room_name ?? "") &&
          (!breakfast || (rate.meal ?? []).some((m) => WITH_BREAKFAST.has(m)) || ALL_INCLUSIVE(rate)) &&
          (!freeCancellation || Boolean(rate.cancellation_info?.free_cancellation_before)) &&
          (!allInclusive || ALL_INCLUSIVE(rate)) &&
          (!Number.isFinite(Number(rate.occupancy)) || Number(rate.occupancy) >= guests + childrenAges.length),
      )
      .sort((a, b) => Number(a.pay.show_amount) - Number(b.pay.show_amount));
    if (priced.length === 0) continue;
    const { rate, pay } = priced[0];
    const room = rate.room_name ?? "номер";
    const km = Number(v.search_region_center_distance);
    const distance = Number.isFinite(km) ? (km < 1 ? `${Math.round(km * 1000)} м` : `${km.toFixed(1).replace(".", ",")} км`) : null;
    const meal = (rate.meal ?? []).map((m) => MEALS[m] ?? m).join(", ");
    const freeCancel = rate.cancellation_info?.free_cancellation_before;
    const perNight = Number(pay.average_show_price_per_day);
    offers.push({
      id: `live_hotel_${v.master_id ?? v.otahotel_id}_${checkIn.replace(/-/g, "")}_${nights}n_g${guestsParam(guests, childrenAges)}${privateRoomOnly ? "_private" : ""}`,
      component: "lodging",
      // Область — не город: населённый пункт в названии, а расстояние — от центра региона (Подмосковье — от Москвы).
      title: `${clean(v.name)}${wide && v.city ? `, ${clean(v.city)}` : ""}${v.address ? `, ${clean(v.address)}` : ""} — ${clean(room, 120)}${distance ? `, ${distance} от центра${wide ? " региона" : ""}` : ""}`,
      lodgingType: String(v.kind ?? "").toLowerCase() || null,
      privateRoom: !SHARED_BED.test(room),
      sharedBathroom: /общая ванная/i.test(room),
      meal: Array.isArray(rate.meal) ? rate.meal : [],
      breakfast: (rate.meal ?? []).some((m) => WITH_BREAKFAST.has(m)) || ALL_INCLUSIVE(rate),
      allInclusive: ALL_INCLUSIVE(rate),
      stars: Number(v.star_rating ?? v.stars) || null,
      beach: marks.includes("beach"),
      freeCancelBefore: freeCancel ?? null,
      petsAllowed: marks.includes("has_pets"),
      city: v.city ?? region.name,
      country: region.countryCode,
      coordinates: Number.isFinite(v.longitude) && Number.isFinite(v.latitude) ? [v.longitude, v.latitude] : null,
      distanceKm: Number.isFinite(km) ? Math.round(km * 100) / 100 : null,
      price: { amount: Number(pay.show_amount), currency: pay.show_currency_code ?? pay.currency_code ?? "RUB" },
      priceCovers: { travelers: guests + childrenAges.length, ...(childrenAges.length > 0 ? { childrenAges } : {}), checkIn, checkOut, nights },
      note:
        `Цена со страницы выдачи Ostrovok за ${nights} ноч.` +
        (Number.isFinite(perNight) ? `, в среднем ${Math.round(perNight)} за ночь` : "") +
        `${meal ? `; ${meal}` : ""}; ${freeCancel ? `бесплатная отмена до ${freeCancel.slice(0, 10)}` : "без бесплатной отмены"}` +
        (v.rating_total ? `; оценка ${v.rating_total}` : ""),
      sourceUrl: `${OSTROVOK}/hotel/${v.region_catalog_slug ?? region.slug}/mid${v.master_id}/${v.otahotel_id}/?dates=${ruDate(checkIn)}-${ruDate(checkOut)}&guests=${guestsParam(guests, childrenAges)}`,
      checkedAt,
      foundVia: "aggregator",
      live: true,
    });
  }
  return offers.sort((a, b) => a.price.amount - b.price.amount);
}

// Выдача города через Playwright: страница сама запрашивает serp — перехватываем ответ, вёрстку не разбираем.
// ponytail: новый браузер на каждый вызов (~5–10 с); держать один открытым — если запросов жилья станет много.
export function serpFromPage(url) {
  return withBrowser("страница выдачи Ostrovok", async (browser) => {
    const page = await browser.newPage({ locale: "ru-RU", viewport: { width: 1400, height: 1000 } });
    const answers = [];
    const isSerp = (r) => r.url().includes("/hotel/search/v2/site/serp");
    page.on("response", (r) => {
      if (isSerp(r)) answers.push(r.json().catch(() => null));
    });
    const first = page.waitForResponse(isSerp, { timeout: 45_000 }).catch(() => null);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 40_000 });
    await first;
    // Цены могут досчитываться несколькими ответами — ждём ответ с search_finished, но не дольше 30 с: Шанхай досчитался
    // за 17,8 с (2026-10-26), и при прежних 15 с недосчитанный ответ без отелей выглядел как «жилья нет».
    for (let i = 0; i < 30; i += 1) {
      if ((await Promise.all(answers)).some((j) => j?.search_finished)) break;
      await page.waitForTimeout(1000);
    }
    const got = (await Promise.all(answers)).filter(Boolean);
    const serp = got.findLast((j) => j.search_finished);
    return serp ? { serp } : { problem: got.length > 0 ? "выдача Ostrovok не досчиталась за 30 с" : "страница выдачи Ostrovok не прислала отели" };
  });
}

/**
 * Живое жильё в городе на даты. city — по-русски; checkIn — YYYY-MM-DD; nights — целое 1..30; guests — взрослых 1..6;
 * childrenAges — возраст каждого ребёнка 0..17; privateRoomOnly — без кроватей в общем номере; maxDistanceKm — не дальше
 * от центра; withPets — только с отметкой «можно с животными»; freeCancellation — только с бесплатной отменой;
 * breakfast — только с завтраком; spa — только с отметкой SPA (сауна, баня). Успех: { offers, region, checkOut, searchUrl, dropped }. Неудача: { problem, say }.
 */
export async function liveLodging(
  {
    city, checkIn, nights, guests = 1, childrenAges = [], privateRoomOnly = false, maxDistanceKm, withPets = false, freeCancellation = false, breakfast = false,
    // Стиль «курорт» (просьба автора 2026-10-26: «крутой отель, всё включено, бассейны, близко к морю»).
    stars = null, beachDistance = null, pool = false, allInclusive = false,
    // «Лес и баня» (просьба автора 2026-10-27): has_spa — отметка выдачи Ostrovok «SPA», в неё входят сауна и баня.
    spa = false,
    // Квартиры и апартаменты — вкладка выдачи «Апартаменты и квартиры» (type_tab=aparts): на месяц в Казани 2 181 вариант,
    // студия от 41 726 ₽ за 30 ночей (проверено в браузере 2026-10-27) — для переезда, а не вкладка «Отели».
    apartments = false,
  } = {},
  { serp = serpFromPage } = {},
) {
  if (typeof city !== "string" || !city.trim()) return { problem: "city — нужен город", say: "Не понял, в каком городе искать жильё." };
  if (!ISO_DAY.test(checkIn ?? "")) return { problem: "checkIn — нужна дата YYYY-MM-DD", say: "Не понял дату заезда." };
  if (!Number.isInteger(nights) || nights < 1 || nights > 30) return { problem: "nights — целое от 1 до 30", say: "Не понял, на сколько ночей нужно жильё." };
  if (!Number.isInteger(guests) || guests < 1 || guests > 6) return { problem: "guests — целое от 1 до 6", say: "Не понял, на сколько гостей искать." };
  if (!Array.isArray(childrenAges) || childrenAges.length > 4 || !childrenAges.every((a) => Number.isInteger(a) && a >= 0 && a <= 17)) {
    return { problem: "childrenAges — до 4 целых от 0 до 17", say: "Не понял возраст детей." };
  }

  const region = await ostrovokRegion(city);
  if (region.problem) {
    // sourceDown — источник не ответил: это сбой, а не «жилья нет», условия ослаблять незачем (Telegram 2026-10-28).
    return { problem: region.problem, say: region.notFound ? `Не нашёл город «${city}» на Ostrovok.` : "Ostrovok сейчас не ответил — повтори чуть позже.", ...(region.notFound ? {} : { sourceDown: true }) };
  }
  const checkOut = new Date(Date.parse(checkIn) + nights * DAY_MS).toISOString().slice(0, 10);
  // Решение автора 2026-10-26: с детьми — только отдельный номер.
  if (childrenAges.length > 0) privateRoomOnly = true;
  // Отдельный номер — фильтром в самой выдаче: она отдаёт 20 самых дешёвых отелей по одному тарифу, и в Казани
  // все двадцать оказались койками (2026-10-25). bedding_types=single.double отсекает кровати в общем номере
  // (у них «nobedding») — проверено живьём; фильтр по названию номера ниже остаётся страховкой.
  const searchUrl =
    `${OSTROVOK}/hotel/${region.slug}/?dates=${ruDate(checkIn)}-${ruDate(checkOut)}&guests=${guestsParam(guests, childrenAges)}` +
    `&sort=price.asc&type_tab=${apartments ? "aparts" : "hotels"}&cur=RUB` +
    (privateRoomOnly && !apartments ? "&bedding_types=single.double" : "") +
    // «Можно с животными» и завтрак — фильтрами самой выдачи: она отдаёт 20 самых дешёвых отелей, и без фильтра у собаки
    // 7 из 20, а с завтраком — 0 из 20; с фильтром — 20 из 20 (Сочи, 2026-10-26). Имя параметра — meal_types, не meals.
    // ponytail: бесплатную отмену адресом задать не удалось (4 варианта имени не применились) — отбираем по тарифам ниже.
    // Несколько удобств — через точку, как bedding_types (single.double).
    ([withPets && "has_pets", pool && "has_pool", spa && "has_spa"].filter(Boolean).length ? `&amenities=${[withPets && "has_pets", pool && "has_pool", spa && "has_spa"].filter(Boolean).join(".")}` : "") +
    (stars ? `&stars=${stars}` : "") +
    (beachDistance ? `&beach_distance=${beachDistance}` : "") +
    (breakfast ? "&meal_types=breakfast" : "");
  // Пустая выдача бывает сбоем: в живом прогоне 2026-10-26 Казань разово дала 0 отелей, через минуту — 20. Один повтор.
  let got = await serp(searchUrl);
  if (!got.problem && !got.serp?.hotels?.length) got = await serp(searchUrl);
  if (got.problem) return { problem: got.problem, say: "Не получилось загрузить выдачу жилья Ostrovok.", sourceDown: true };
  if (!got.serp?.hotels?.length) {
    // region — и при пустой выдаче: по стране агент решает, куда дать ссылку на аренду (Сербия, Турция 2026-10-27: Ostrovok
    // сам пишет «нет свободных отелей»).
    return { problem: "выдача Ostrovok пуста дважды", say: "Ostrovok не показал ни одного отеля — так бывает и при сбое выдачи; повтори позже или ослабь условия", searchUrl, region };
  }

  const checkedAt = `${new Date().toISOString().slice(0, 19)}Z`;
  const q = { region, checkIn, checkOut, nights, guests, childrenAges, privateRoomOnly, withPets, spa, checkedAt };
  const style = `${stars ? `_s${stars}` : ""}${beachDistance ? `_b${beachDistance}` : ""}${pool ? "_pool" : ""}${spa ? "_spa" : ""}`;
  // Сколько отелей и почему отсеяно: «нет жилья» без причины агенту нечего сказать пользователю.
  const dropped = [];
  const loose = lodgingOffersFrom(got.serp, q);
  let offers = lodgingOffersFrom(got.serp, { ...q, breakfast, freeCancellation, allInclusive }).map((o) => (style ? { ...o, id: `${o.id}${style}` } : o));
  const wants = [breakfast && "завтраком", freeCancellation && "бесплатной отменой", allInclusive && "«всё включено»"].filter(Boolean);
  if (loose.length > offers.length) dropped.push(`без тарифа с ${wants.join(" и ")}: ${loose.length - offers.length}`);
  if (typeof maxDistanceKm === "number") {
    const far = offers.filter((o) => (o.distanceKm ?? Infinity) > maxDistanceKm).length;
    if (far > 0) dropped.push(`дальше ${maxDistanceKm} км от центра: ${far}`);
    offers = offers.filter((o) => (o.distanceKm ?? Infinity) <= maxDistanceKm);
  }
  return { offers, region, checkOut, searchUrl, dropped };
}

// ---- Яндекс Такси: доезд от аэропорта или вокзала до жилья (решение автора 2026-10-25 — тарифы через Playwright) ----
// Проверено 2026-10-25: страница taxi.yandex.ru/<город>/tariff/ — готовый текст без JSON, robots.txt её не закрывает.
// Валюта — страны города. Шымкент — 404: Яндекс Такси там нет. Ереван и Стамбул оформлены «Посадка в авто».
const TAXI_CURRENCIES = { "₽": "RUB", сум: "UZS", "₸": "KZT", сом: "KGS", "₾": "GEL", "֏": "AMD", "₺": "TRY" };
const CUR = "(₽|сум|₸|сом|₾|֏|₺)";
// ponytail: адреса страниц, не совпадающие с английским названием города, — дописывать по мере встречи.
const TAXI_SLUGS = { "Санкт-Петербург": "spb", Екатеринбург: "ekb", Сочи: "sochi" };
const toNum = (s) => Number(String(s).replace(/[\s  ]/g, "").replace(",", "."));

export function parseTaxiTariff(text) {
  const t = String(text ?? "").replace(/\s+/g, " ");
  const minimal = t.match(new RegExp(`Минимальная стоимость(?: \\(включено ([\\d,]+) мин и ([\\d,]+) км\\))? — (?:не более )?([\\d\\s,]+?) ${CUR}`));
  const boarding = minimal ? null : t.match(new RegExp(`Посадка в авто — ([\\d\\s,]+?) ${CUR}`));
  const per = t.match(new RegExp(`(?:Далее по городу|Стоимость поездки по городу) — не более ([\\d\\s,]+?) ${CUR}\\/км(?:, ?не более ([\\d\\s,]+?) ${CUR}\\/мин)?`));
  if ((!minimal && !boarding) || !per) return null;
  return {
    base: toNum(minimal ? minimal[3] : boarding[1]),
    includedMin: minimal?.[1] ? toNum(minimal[1]) : 0,
    includedKm: minimal?.[2] ? toNum(minimal[2]) : 0,
    perKm: toNum(per[1]),
    perMin: per[3] ? toNum(per[3]) : 0,
    currency: TAXI_CURRENCIES[minimal ? minimal[4] : boarding[2]],
  };
}

// Курс ЦБ плюс 3% за конвертацию (С6), XML на процесс один раз. Нет курса — null.
const CBR_URL = "https://www.cbr.ru/scripts/XML_daily.asp";
let cbrCache = null;
export async function rubPerUnit(currency) {
  if (currency === "RUB") return 1;
  cbrCache ??= fetch(CBR_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) })
    .then((r) => r.arrayBuffer())
    .then((b) => new TextDecoder("windows-1251").decode(b))
    .catch(() => null);
  const xml = await cbrCache;
  if (!xml) {
    cbrCache = null;
    return null;
  }
  const m = xml.match(new RegExp(`<CharCode>${currency}</CharCode>\\s*<Nominal>(\\d+)</Nominal>\\s*<Name>[^<]*</Name>\\s*<Value>([\\d,]+)</Value>`));
  return m ? (toNum(m[2]) / Number(m[1])) * 1.03 : null;
}

// Координаты аэропорта по коду — из справочника Travelpayouts (~2,5 МБ, на процесс один раз). Нет — null.
let airportsCache = null;
export async function airportCoordinates(code) {
  airportsCache ??= getJson("https://api.travelpayouts.com/data/ru/airports.json").then((r) =>
    Array.isArray(r.json) ? new Map(r.json.filter((a) => a.coordinates).map((a) => [a.code, [a.coordinates.lon, a.coordinates.lat]])) : null,
  );
  const map = await airportsCache;
  if (!map) airportsCache = null;
  return map?.get(code) ?? null;
}

// Тариф города со страницы Яндекс Такси через Playwright; на процесс один раз для города (кроме сбоев).
const tariffCache = new Map();
export function taxiTariffFromPage(city) {
  if (!tariffCache.has(city)) {
    tariffCache.set(
      city,
      loadTaxiTariff(city).then((r) => {
        if (r.problem && !r.notFound) tariffCache.delete(city);
        return r;
      }),
    );
  }
  return tariffCache.get(city);
}

async function loadTaxiTariff(city) {
  let slug = TAXI_SLUGS[city];
  if (!slug) {
    const [c, dir] = await Promise.all([findCity(city), cityDirectory()]);
    const en = !c.problem && !dir.problem ? dir.get(c.code)?.nameEn : null;
    // Нет названия для адреса — страницы тарифа у города нет: notFound, тогда liveTaxi возьмёт тариф столицы.
    if (!en) return { problem: `нет английского названия города «${city}» для адреса страницы тарифа`, notFound: !c.problem && !dir.problem };
    slug = en.toLowerCase().replace(/[^a-z]+/g, "-").replace(/^-|-$/g, "");
  }
  const url = `https://taxi.yandex.ru/${slug}/tariff/`;
  return withBrowser("страница тарифа Яндекс Такси", async (browser) => {
    const page = await browser.newPage({ locale: "ru-RU" });
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (resp?.status() === 404) return { problem: `страницы тарифа нет: ${url}`, notFound: true };
    if (/showcaptcha/.test(page.url())) return { problem: CAPTCHA };
    const tariff = parseTaxiTariff(await page.evaluate(() => document.body.innerText));
    return tariff ? { tariff, url } : { problem: `тариф на странице не распознан: ${url}` };
  });
}

/**
 * Такси: от точки прибытия до жилья и от жилья до точки отъезда. Точки — { point: [долгота, широта], label, key, approx }.
 * Успех: { offer } — local_transport в рублях, привязан к жилью (forLodgingIds). Неудача: { problem, say }.
 */
// Своей страницы тарифа нет (Сысерть, Тверь) — считаем по тарифу столицы страны (решение автора 2026-10-27: «чтобы точно
// не продешевить»). ponytail: столицы других стран — по мере надобности.
const TAXI_CAPITALS = { RU: "Москва" };
export async function liveTaxi({ city, arrival, departure, lodging }, deps = { tariff: taxiTariffFromPage, route: routeCost, rate: rubPerUnit }) {
  if (!Array.isArray(lodging?.coordinates)) return { problem: "у жилья нет координат", say: "доезд не посчитать: у жилья нет координат" };
  let t = await deps.tariff(city);
  let capital = null;
  // Только «страницы нет»: при сбое или капче московская цена подменила бы настоящий тариф города (ревью Codex 2026-10-27).
  if (t.problem && t.notFound) {
    const c = await (deps.findCity ?? findCity)(city);
    const name = TAXI_CAPITALS[c?.countryCode];
    const ct = name && !sameName(name, city) ? await deps.tariff(name) : null;
    if (ct && !ct.problem) [t, capital] = [ct, name];
  }
  if (t.problem) {
    return { problem: t.problem, say: t.notFound ? `доезд не посчитать: страницы тарифа Яндекс Такси для города ${city} не нашлось` : `доезд не посчитать: тариф Яндекс Такси не загрузился (${t.problem})` };
  }
  const [there, back] = await Promise.all([
    deps.route({ from: arrival.point, to: lodging.coordinates, tariff: t.tariff }),
    deps.route({ from: lodging.coordinates, to: departure.point, tariff: t.tariff }),
  ]);
  if (there.problem || back.problem) return { problem: there.problem ?? back.problem, say: "доезд не посчитать: маршрут не построился" };
  const perUnit = await deps.rate(t.tariff.currency);
  if (!perUnit) return { problem: `нет курса ${t.tariff.currency}`, say: `доезд не посчитать: нет курса ${t.tariff.currency}` };
  const local = t.tariff.currency === "RUB" ? "" : `; ${Math.round(there.rub + back.rub)} ${t.tariff.currency} по курсу ЦБ + 3%`;
  return {
    offer: {
      id: `live_taxi_${lodging.id}_${arrival.key}_${departure.key}`,
      component: "local_transport",
      title: `Такси: ${arrival.label} → жильё ${there.km.toFixed(1).replace(".", ",")} км, жильё → ${departure.label} ${back.km.toFixed(1).replace(".", ",")} км`,
      price: { amount: Math.round((there.rub + back.rub) * perUnit), currency: "RUB" },
      priceCovers: { travelers: 1 },
      forLodgingIds: [lodging.id],
      note:
        `Ориентировочно (С5): тариф Яндекс Такси — посадка или минимум ${t.tariff.base}, далее ${t.tariff.perKm} за км и ${t.tariff.perMin} за мин ` +
        `(${t.tariff.currency}), маршрут OSRM${local}` +
        (arrival.approx || departure.approx ? "; вокзал взят как центр города — координат станции у источника нет" : "") +
        (capital ? `; своего тарифа у города ${city} нет — по тарифу столицы (${capital}), чтобы не занизить` : ""),
      sourceUrl: t.url,
      checkedAt: `${new Date().toISOString().slice(0, 19)}Z`,
      foundVia: "other",
      live: true,
    },
  };
}

// ---- Поезда Китая: страница маршрута trip.com (решение автора 2026-10-26) ----
// Проверено 2026-10-26: /trains/china/route/<a>-to-<b>/ открыта в robots.txt и отдаёт __NEXT_DATA__ обычным запросом.
// В TrainList.todayRoutes — ближайшие ~10 поездов от текущего момента (номер, время, длительность, цена от, USD), в RouteDetail —
// сводка (первый и последний поезд, поездов в день). Расписания на дату в открытом доступе нет: поиск trip.com на дату — за
// защитой от роботов, 12306 — тоже. Решение автора: поезда «как сегодня» ставим на нужную дату с пометкой.
const TRIP_TRAINS = "https://www.trip.com/trains/china/route";
async function tripComPage(url) {
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", "Accept-Language": "en-US" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 404) return { problem: `маршрута нет на trip.com: ${url}`, notFound: true };
    if (!res.ok) return { problem: `trip.com ответил HTTP ${res.status}` };
    return { html: await res.text() };
  } catch (e) {
    return { problem: `trip.com: ${e.message}` };
  }
}
const durationMin = (s) => (Number(s.match(/(\d+)h/)?.[1] ?? 0) * 60) + Number(s.match(/(\d+)m/)?.[1] ?? 0);

export async function liveChinaTrains({ from, to, date, component = "transport_out" } = {}, { page = tripComPage, rate = rubPerUnit, cities = cityDirectory, now = Date.now() } = {}) {
  if (!ISO_DAY.test(date ?? "")) return { problem: "date — нужна дата YYYY-MM-DD", say: "Не понял дату поездки." };
  const [a, b] = await Promise.all([findCity(from), findCity(to)]);
  const failed = [a, b].find((c) => c.problem && !c.notFound);
  if (failed) return { problem: failed.problem, say: "Справочник городов не ответил — поезда Китая не проверены." };
  if (a.problem || b.problem || a.countryCode !== "CN" || b.countryCode !== "CN") return { offers: [] }; // не Китай — не наш источник
  const dir = await cities();
  const slug = (c) => (dir.problem ? null : dir.get(c.code)?.nameEn?.toLowerCase().replace(/[^a-z]+/g, "-").replace(/^-|-$/g, ""));
  const [sa, sb] = [slug(a), slug(b)];
  if (!sa || !sb) return { problem: "нет английского названия города для адреса trip.com", say: "Поезда Китая сейчас не найти." };
  const url = `${TRIP_TRAINS}/${sa}-to-${sb}/`;
  const got = await page(url);
  if (got.problem) return { problem: got.problem, notFound: got.notFound, say: got.notFound ? "У trip.com нет поездов на этом маршруте." : "trip.com сейчас не ответил." };
  let state;
  try {
    state = JSON.parse(got.html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)[1]).props.pageProps.initialState;
  } catch {
    return { problem: "trip.com: на странице нет данных маршрута", say: "trip.com сейчас не ответил." };
  }
  const list = state.components?.find((c) => Array.isArray(c?.props?.todayRoutes))?.props;
  const s = state.components?.find((c) => c?.props?.routeSummaries)?.props?.routeSummaries ?? {};
  const usd = await rate("USD");
  if (!list || !usd) return { problem: !list ? "trip.com: нет списка поездов" : "нет курса USD", say: "Поезда Китая сейчас не найти." };
  const summary = [s.TrainNumPerDay && `поездов в день: ${s.TrainNumPerDay.value}`, s.FirstTrain && `первый ${s.FirstTrain.value}, последний ${s.LastTrain?.value}`]
    .filter(Boolean).join(", ");
  const checkedAt = `${new Date().toISOString().slice(0, 19)}Z`;
  const seen = new Set();
  const offers = list.todayRoutes
    .filter((t) => typeof t?.trainNumber === "string" && /^\d\d:\d\d$/.test(t.departTime ?? "") && typeof t.lowestPrice?.price === "number" && t.lowestPrice.currency === "USD")
    // Один номер идёт до разных вокзалов города (Пекин → Гуанчжоу: D901 — North, главный, Xintang) — это разные варианты.
    .filter((t) => !seen.has(`${t.trainNumber}|${t.departName}|${t.arrivalName}`) && seen.add(`${t.trainNumber}|${t.departName}|${t.arrivalName}`))
    .map((t) => {
      const departAt = `${date}T${t.departTime}:00+08:00`;
      const minutes = durationMin(t.interval ?? "");
      const arriveAt = new Date(Date.parse(departAt) + minutes * 60_000 + 8 * 3_600_000).toISOString().slice(0, 19) + "+08:00";
      const shift = Math.round((Date.parse(arriveAt.slice(0, 10)) - Date.parse(date)) / DAY_MS);
      const days = shift > 0 ? ` (+${shift})` : "";
      return {
        id: `live_tripcom_${component === "transport_back" ? "back" : "out"}_${t.trainNumber}_${date}_${`${t.departName}_${t.arrivalName}`.replace(/[^A-Za-z0-9]+/g, "")}`,
        component,
        title: `поезд ${t.trainNumber}, ${clean(t.departName, 60)} ${t.departTime} → ${clean(t.arrivalName, 60)} ${arriveAt.slice(11, 16)}${days}, ${minutes >= 60 ? `${Math.floor(minutes / 60)} ч ` : ""}${minutes % 60 ? `${minutes % 60} мин ` : ""}в пути`,
        route: { from: a.name, to: b.name },
        country: "CN",
        transport: "train",
        number: t.trainNumber,
        departAt,
        arriveAt,
        price: { amount: Math.round(t.lowestPrice.price * usd), currency: "RUB" },
        priceCovers: { travelers: 1, date },
        note: `Поезд и цена — как сегодня (${list.todayDate?.slice(0, 10)}) по trip.com: ${t.lowestPrice.showPrice} за самое дешёвое место; на ${date} расписание и цену проверь по ссылке${summary ? `. Маршрут: ${summary}` : ""}`,
        sourceUrl: url,
        checkedAt,
        live: true,
      };
    })
    .filter((o) => minutesOk(o) && Date.parse(o.departAt) > now);
  return { offers, origin: a, destination: b };
}
const minutesOk = (o) => Date.parse(o.arriveAt) > Date.parse(o.departAt);

// ---- Поезда Европы: страница маршрута trip.com (решение автора 2026-10-26: «поезда Европы — добавить») ----
// Проверено 2026-10-26: /trains/<страна>/route/<a>-to-<b>/ открыта в robots.txt; в seoLowestPrice — самый дешёвый поезд на
// каждый из ближайших дней (дата, номер, отправление, длительность, пересадки, цена) — настоящий для своей даты, в отличие от
// Китая. Номер и время есть у Германии, Испании и Великобритании; у Франции и Италии — только цена, такие не берём: без
// времени поезд не поставить в план. Австрии, Швейцарии, Нидерландов, Бельгии, Чехии, Польши у trip.com нет (404).
const EUROPE = { DE: ["germany", "Europe/Berlin"], ES: ["spain", "Europe/Madrid"], GB: ["uk", "Europe/London"], FR: ["france", "Europe/Paris"], IT: ["italy", "Europe/Rome"] };
const offsetMs = (off) => (off.startsWith("-") ? -1 : 1) * (Number(off.slice(1, 3)) * 60 + Number(off.slice(4, 6))) * 60_000;
const zoneOffset = (zone, iso) => {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }).formatToParts(new Date(iso)).find((x) => x.type === "timeZoneName")?.value ?? "GMT";
  return name === "GMT" ? "+00:00" : name.slice(3);
};

export async function liveEuropeTrains({ from, to, date, component = "transport_out" } = {}, { page = tripComPage, rate = rubPerUnit, cities = cityDirectory, now = Date.now() } = {}) {
  if (!ISO_DAY.test(date ?? "")) return { problem: "date — нужна дата YYYY-MM-DD", say: "Не понял дату поездки." };
  const [a, b] = await Promise.all([findCity(from), findCity(to)]);
  const failed = [a, b].find((c) => c.problem && !c.notFound);
  if (failed) return { problem: failed.problem, say: "Справочник городов не ответил — поезда Европы не проверены." };
  const country = EUROPE[a.countryCode];
  if (a.problem || b.problem || !country || a.countryCode !== b.countryCode) return { offers: [] }; // не наш маршрут
  const dir = await cities();
  const slug = (c) => (dir.problem ? null : dir.get(c.code)?.nameEn?.toLowerCase().replace(/[^a-z]+/g, "-").replace(/^-|-$/g, ""));
  if (!slug(a) || !slug(b)) return { problem: "нет английского названия города для адреса trip.com", say: "Поезда Европы сейчас не найти." };
  const url = `https://www.trip.com/trains/${country[0]}/route/${slug(a)}-to-${slug(b)}/`;
  const got = await page(url);
  if (got.problem) return { problem: got.problem, notFound: got.notFound, say: got.notFound ? "У trip.com нет поездов на этом маршруте." : "trip.com сейчас не ответил." };
  let state;
  try {
    state = JSON.parse(got.html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)[1]).props.pageProps.initialState;
  } catch {
    return { problem: "trip.com: на странице нет данных маршрута", say: "trip.com сейчас не ответил." };
  }
  const modules = state.moduleList ?? state.modules ?? state.components ?? [];
  const days = modules.flatMap((m) => [...(m?.props?.seoLowestPrice ?? []), ...(m?.props?.weeklyMinPrice ?? [])]);
  const day = date.replaceAll("-", "");
  const picks = days.filter((d) => String(d?.priceDay) === day && /^\d\d:\d\d$/.test(d.departureTime ?? "") && Number.isFinite(d.duration) && typeof d.amount?.price === "number");
  if (picks.length === 0) {
    const last = days.map((d) => String(d?.priceDay ?? "")).filter((d) => /^\d{8}$/.test(d)).sort().at(-1);
    const until = last ? ` — цены есть только до ${last.slice(6, 8)}.${last.slice(4, 6)}` : "";
    return { problem: `trip.com: нет поезда с ценой и временем на ${date}`, say: `trip.com не показал поезд на ${date}${until}; расписание и цены: ${url}` };
  }
  const checkedAt = `${new Date().toISOString().slice(0, 19)}Z`;
  const offers = [];
  const seen = new Set();
  let noRate = null;
  for (const d of picks) {
    const key = `${d.transportNumber}|${d.departureTime}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const perUnit = await rate(d.amount.currency ?? "USD");
    if (!perUnit) {
      noRate = d.amount.currency ?? "USD";
      continue;
    }
    // Настоящие моменты, а не полуденный пояс: ночной поезд в ночь перевода часов иначе прибыл бы на час позже (ревью 2026-10-26).
    const localMs = Date.parse(`${date}T${d.departureTime}:00Z`);
    const departMs = localMs - offsetMs(zoneOffset(country[1], new Date(localMs - offsetMs(zoneOffset(country[1], new Date(localMs).toISOString()))).toISOString()));
    const departOff = zoneOffset(country[1], new Date(departMs).toISOString());
    const arriveMs = departMs + d.duration * 60_000;
    const arriveOff = zoneOffset(country[1], new Date(arriveMs).toISOString());
    const departAt = `${date}T${d.departureTime}:00${departOff}`;
    const arriveAt = `${new Date(arriveMs + offsetMs(arriveOff)).toISOString().slice(0, 19)}${arriveOff}`;
    const shift = Math.round((Date.parse(arriveAt.slice(0, 10)) - Date.parse(date)) / DAY_MS);
    const h = Math.floor(d.duration / 60);
    offers.push({
      id: `live_tripcom_eu_${component === "transport_back" ? "back" : "out"}_${String(d.transportNumber ?? "x").replace(/[^A-Za-z0-9]+/g, "")}_${day}_${d.departureTime.replace(":", "")}`,
      component,
      title:
        `поезд ${clean(d.transportNumber ?? "", 40) || "без номера"}, ${a.name} ${d.departureTime} → ${b.name} ${arriveAt.slice(11, 16)}${shift > 0 ? ` (+${shift})` : ""}, ` +
        `${h ? `${h} ч ` : ""}${d.duration % 60 ? `${d.duration % 60} мин ` : ""}в пути${d.transfersCount ? `, пересадок: ${d.transfersCount}` : ", прямой"}`,
      route: { from: a.name, to: b.name },
      country: a.countryCode,
      transport: "train",
      number: d.transportNumber ?? null,
      departAt,
      arriveAt,
      price: { amount: Math.round(d.amount.price * perUnit), currency: "RUB" },
      priceCovers: { travelers: 1, date },
      note: `Самый дешёвый поезд дня по trip.com: ${d.amount.showAmount ?? d.amount.price}; места и цену проверь по ссылке`,
      sourceUrl: url,
      checkedAt,
      live: true,
    });
  }
  // Без курса — причина, но только если не пересчиталось ничего: остальные поезда дня не теряем (ревью 2026-10-26).
  const missing = noRate ? { problem: `нет курса ${noRate}`, say: "Курс ЦБ сейчас недоступен — часть цен поездов Европы не пересчитать в рубли, повторите позже." } : {};
  // Причина — и при частичном успехе: такой ответ не кэшируется и повторится (ревью 2026-10-26).
  return { offers: offers.filter((o) => Date.parse(o.departAt) > now), origin: a, destination: b, ...missing };
}

// ---- Визы: Passport Index (просьба автора 2026-10-26) ----
// Проверено 2026-10-26: сам passportindex.org в robots.txt закрыт для ClaudeBot и ставит ai-train=no — сайт не трогаем.
// Берём открытый датасет imorte/passport-index-data (MIT, данные Passport Index, обновлён 17.02.2026): JSON
// { "RU": { "AM": { "status": "visa free", "days": 180 } } }. Для паспорта РФ: Китай 30 дней, Армения 180, Турция 60,
// США и Германия — visa required. Решения автора: паспорт по умолчанию — РФ; визовые страны не исключать, а помечать и
// опускать вниз списка. ponytail: таблица на процесс без обновления — данные меняются раз в месяцы.
const VISA_URL = "https://raw.githubusercontent.com/imorte/passport-index-data/main/passport-index.json";
let visaTable = null;
// Решение автора 2026-10-27: две группы, как цвета Passport Index — зелёные и синие (без визы, виза по прибытии) наверх,
// жёлтые и красные (ETA и виза, в том числе электронная) — вниз. rank 0 — первая группа, 2 — вторая, 3 — въезд закрыт.
const VISA = {
  "visa free": { rank: 0, text: "без визы", then: "", days: true },
  "visa on arrival": { rank: 0, text: "виза по прибытии", then: "", days: true },
  eta: { rank: 2, text: "нужно электронное разрешение на въезд (ETA)", then: " — оформить заранее", days: true },
  "e-visa": { rank: 2, text: "нужна электронная виза", then: " — оформить заранее", days: true },
  "visa required": { rank: 2, text: "нужна виза", then: " — оформлять заранее, одобрение не гарантировано" },
  permit: { rank: 2, text: "нужно специальное разрешение на въезд", then: " — оформлять заранее" },
  "no admission": { rank: 3, text: "въезд для этого паспорта закрыт", then: "" },
};
// «без визы до 30 дней», «нужна электронная виза до 30 дней — оформить заранее»; у обычной визы срок — не про безвиз.
const visaText = (kind, days, extra = "") => `${kind.text}${kind.days && days ? ` до ${days} дней` : ""}${kind.then}${extra}`;
// Паспорт РФ: где Википедия и датасет расходятся с Passport Index, группу задаёт Passport Index — сверено по его странице
// для паспорта РФ, сохранённой автором 2026-10-27 (сам сайт закрыт для ботов, его не запрашиваем). "blue" — у Passport Index
// синие, хотя нужна электронная виза: текст остаётся точным, группа — первая. Черногорию не трогаем: безвиз до 01.11.2026
// учитывается по дате въезда. ponytail: список ручной — пересверять, когда автор сохранит новую страницу.
const RU_PASSPORT_INDEX = {
  CD: "blue", DJ: "blue", GQ: "blue", GA: "blue", GN: "blue", IN: "blue", MR: "blue", NG: "blue", PG: "blue", SS: "blue", TW: "blue", TG: "blue", UG: "blue",
  // Срок — тоже со страницы Passport Index: у Шри-Ланки «eTA 30», у остальных срока там нет.
  AD: ["visa required", null], IR: ["e-visa", null], LR: ["e-visa", null], SY: ["e-visa", null], LK: ["eta", 30],
};
function byPassportIndex(passport, country, v) {
  const fix = String(passport).toUpperCase() === "RU" && v && !v.problem && RU_PASSPORT_INDEX[country.toUpperCase()];
  if (!fix || (v.status === "visa required" && v.text.startsWith("с "))) return v; // окончание безвиза по дате — не перекрываем
  if (fix === "blue") return { ...v, rank: 0 };
  const [status, days] = fix;
  const kind = VISA[status];
  return { ...v, status, days, rank: kind.rank, text: visaText(kind, days) };
}
// Датасет отстаёт: автор заметил 2026-10-26, что Черногория для россиян уже по визе, а в датасете — «без визы 30 дней».
// Для паспорта РФ основной источник — английская Википедия «Visa requirements for Russian citizens» (MediaWiki API,
// CC BY-SA): там «Visa not required until November 1, 2026» со ссылкой на gov.me — дата окончания безвиза учитывается.
// Датасет — для других паспортов и на случай сбоя Википедии.
const WIKI_VISAS = "https://en.wikipedia.org/w/api.php?action=parse&page=Visa_requirements_for_Russian_citizens&prop=wikitext&format=json&formatversion=2";
const MONTHS = { January: 1, February: 2, March: 3, April: 4, May: 5, June: 6, July: 7, August: 8, September: 9, October: 10, November: 11, December: 12 };
const normName = (n) =>
  String(n).toLowerCase().replace(/\(.*?\)/g, "").replace(/&/g, "and").replace(/\bst\.?\s/g, "saint ").replace(/[’']/g, "'").replace(/^the\s+/, "").replace(/\s+/g, " ").trim();
const NAME_ALIASES = {
  swaziland: "SZ", "hong kong": "HK", macau: "MO", macao: "MO", turkey: "TR", myanmar: "MM", "people's republic of china": "CN",
  "republic of the congo": "CG", "democratic republic of the congo": "CD", "côte d'ivoire": "CI", "czech republic": "CZ",
  "federated states of micronesia": "FM", "cabo verde": "CV", palestine: "PS", "falkland islands": "FK",
};
let regionIndex = null;
function isoOf(name) {
  if (!regionIndex) {
    regionIndex = new Map(Object.entries(NAME_ALIASES));
    const dn = new Intl.DisplayNames(["en"], { type: "region" });
    const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    for (const x of A) for (const y of A) {
      try {
        const n = dn.of(x + y);
        // Только канонические коды: устаревшие DD, VD, UK, SU тоже называются «Germany», «Vietnam»… и затёрли бы DE, VN, GB, RU.
        const canonical = Intl.getCanonicalLocales(`und-${x}${y}`)[0] === `und-${x}${y}`;
        if (canonical && n && n !== x + y && !regionIndex.has(normName(n))) regionIndex.set(normName(n), x + y);
      } catch {
        // не код региона
      }
    }
  }
  return regionIndex.get(normName(name)) ?? null; // непризнанные территории без ISO-кода — пропускаем
}
const WIKI_STATUS = [
  [/admission refused|entry not permitted|not allowed/i, "no admission"],
  // Разрешение — не «въезд закрыт»: его оформляют, как визу (ревью 2026-10-26: Токелау, Британская территория в Индийском океане).
  [/special permit|permit required|permission required/i, "permit"],
  [/visa not required|visa free|freedom of movement/i, "visa free"],
  [/visa on arrival|e-voa/i, "visa on arrival"],
  [/electronic travel auth|electronic auth|\beta\b|electronic border/i, "eta"],
  [/evisa|e-visa|online visa/i, "e-visa"],
  [/visa required/i, "visa required"],
];
/** Разбор таблицы Википедии: Map ISO-2 → { status, days, until }; первая строка страны — из основной таблицы. */
export function visasFromWiki(wikitext) {
  const out = new Map();
  for (const row of String(wikitext).split(/\n\|-/)) {
    const name = row.match(/\{\{flag(?:country)?\|([^}|]+)/)?.[1];
    const req = row.match(/\{\{(?:yes|no|yes-no|yes2|no2|partial|optional)[^|}]*\|([^{}]+?)\}\}/i)?.[1];
    const code = name && isoOf(name.trim());
    if (!code || !req || out.has(code)) continue;
    const status = WIKI_STATUS.find(([re]) => re.test(req))?.[1];
    if (!status) continue;
    const days = Number(row.match(/(\d+)\s*days?/i)?.[1]) || null;
    const until = row.match(/until ([A-Z][a-z]+) (\d{1,2}), (\d{4})/);
    out.set(code, { status, days, until: until ? `${until[3]}-${String(MONTHS[until[1]]).padStart(2, "0")}-${until[2].padStart(2, "0")}` : null });
  }
  return out;
}
let wikiVisas = null;

/**
 * Визовый режим: { status, days, rank, text } (rank 0 — свободно … 3 — закрыто), null — своя страна, { problem } — сбой.
 * date — день въезда: безвиз «until …» к этой дате может уже закончиться.
 */
export async function visaFor(passport = "RU", country, date = null) {
  if (typeof country !== "string" || !country) return null;
  return byPassportIndex(passport, country, await visaRaw(passport, country, date));
}

async function visaRaw(passport, country, date) {
  if (String(passport).toUpperCase() === country.toUpperCase()) return null;
  if (String(passport).toUpperCase() === "RU") {
    wikiVisas ??= getJson(WIKI_VISAS, { "User-Agent": "o-din-zapros/0.1 (hackathon travel agent)" }).then((r) => {
      const map = r.problem ? null : visasFromWiki(r.json?.parse?.wikitext ?? "");
      if (!map || map.size < 100) wikiVisas = null; // сбой или не та страница — в следующий раз заново, сейчас датасет
      return map && map.size >= 100 ? map : null;
    });
    const row = (await wikiVisas)?.get(country.toUpperCase());
    if (row) {
      const ended = row.until && date && date >= row.until && row.status === "visa free";
      if (ended) return { status: "visa required", days: null, rank: 2, text: `с ${ruDate(row.until)} нужна виза (до этой даты был безвиз) — оформлять заранее`, source: "wikipedia" };
      const kind = VISA[row.status];
      const soon = row.until && row.status === "visa free" ? `; безвиз до ${ruDate(row.until)}` : "";
      return { status: row.status, days: row.days, rank: kind.rank, text: visaText(kind, row.days, soon), source: "wikipedia" };
    }
  }
  visaTable ??= getJson(VISA_URL).then((r) => (r.problem || typeof r.json !== "object" ? ((visaTable = null), { problem: `визы: ${r.problem ?? "не JSON"}` }) : r.json));
  const table = await visaTable;
  if (table.problem) return { problem: table.problem, text: "визовый режим проверить не удалось — уточните перед поездкой" };
  const row = table[String(passport).toUpperCase()]?.[country.toUpperCase()]; // ключи заглавные (проверено 2026-10-26; README пишет строчные)
  if (!row) return { problem: `нет данных о визе ${passport} → ${country}`, text: "визовый режим неизвестен — уточните перед поездкой" };
  const kind = VISA[row.status] ?? (Number.isFinite(row.days) ? VISA["visa free"] : null);
  if (!kind) return null; // -1 — своя страна
  const days = Number.isFinite(row.days) ? row.days : null;
  return { status: row.status, days, rank: kind.rank, text: visaText(kind, days) };
}

// Партнёрские ссылки Travelpayouts (решение автора 2026-10-27): «проверить сейчас», «купить» и поиск аренды ведут на сайт
// с маркером автора — покупка через агента приносит комиссию. API создания ссылок (POST /links/v1/create, проверено
// 2026-10-27: Суточно.ру, Ostrovok, Авито — code success, ссылка tp.media с erid — маркировкой рекламы): до 10 адресов за
// запрос, 100 запросов в минуту. Нет TRAVELPAYOUTS_TRS (номер проекта из кабинета) — ссылки как есть.
const partnerCache = new Map();
export async function partnerLinks(urls = [], { fetchImpl = fetch, env = process.env } = {}) {
  const want = [...new Set((Array.isArray(urls) ? urls : []).filter((u) => typeof u === "string" && /^https:\/\//.test(u)))];
  const trs = Number(env.TRAVELPAYOUTS_TRS);
  const marker = Number(env.TRAVELPAYOUTS_MARKER);
  if (!env.TRAVELPAYOUTS_TOKEN || !trs || !marker) return { links: {} };
  const fresh = want.filter((u) => !partnerCache.has(u));
  for (let i = 0; i < fresh.length; i += 10) {
    try {
      const r = await fetchImpl("https://api.travelpayouts.com/links/v1/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Access-Token": env.TRAVELPAYOUTS_TOKEN },
        body: JSON.stringify({ trs, marker, shorten: false, links: fresh.slice(i, i + 10).map((url) => ({ url })) }),
        signal: AbortSignal.timeout(10_000),
      });
      const j = await r.json();
      for (const l of j?.result?.links ?? []) if (l.code === "success" && /^https:\/\/tp\.media\//.test(l.partner_url ?? "")) partnerCache.set(l.url, l.partner_url);
    } catch {
      // ссылки как есть: партнёрская ссылка — доход автора, а не условие работы агента
    }
  }
  return { links: Object.fromEntries(want.filter((u) => partnerCache.has(u)).map((u) => [u, partnerCache.get(u)])) };
}
