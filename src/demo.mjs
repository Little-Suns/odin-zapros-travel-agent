// Демо-режим (по умолчанию, решение автора 2026-10-26): источники отвечают из базы Большого Сочи demo/sochi.json —
// без ключей, без чтения страниц, тем же видом ответа, что живые. Агент и код поверх них не знают, какой режим включён.
// Настоящее в базе: города, рейсы и поезда с ценами кэша на неделю сбора, тариф Яндекс Такси, отели и пляжи из
// OpenStreetMap. Моделирует код здесь: перенос недели на любую дату (по дню недели), цены и условия отелей. У каждого
// предложения demo: true и пометка «Демо» в примечании — организаторы разрешили демо-цены поверх реальных отелей
// (Q&A 25.10, вопросы 14 и 57).
import { readFileSync } from "node:fs";
import { clean, DAY_MS, isIsoDate, routeCost } from "./sources.mjs";

const BASE_FILE = new URL("../demo/sochi.json", import.meta.url);
const SOCHI = "Сочи";
const LODGING_LIMIT = 20; // как выдача Ostrovok: 20 самых дешёвых
const DISTRICT_RADIUS_M = 8000;
// «Сочи» — побережье от центра до Адлера и Сириуса; Красная Поляна и Лазаревское — когда их назвали.
const SOCHI_RADIUS_M = 30_000;
let base = null;
function db() {
  if (!base) {
    try {
      base = JSON.parse(readFileSync(BASE_FILE, "utf8"));
    } catch (e) {
      return { problem: `демо-база не прочиталась: ${e.message} — собери её: node --env-file=.env demo/collect.mjs` };
    }
  }
  return base;
}

const addDays = (day, n) => new Date(Date.parse(day) + n * DAY_MS).toISOString().slice(0, 10);
const norm = (s) => String(s ?? "").trim().toLowerCase().replace(/ё/g, "е");
const ALIASES = { спб: "Санкт-Петербург", питер: "Санкт-Петербург", петербург: "Санкт-Петербург", мск: "Москва", екб: "Екатеринбург", нижний: "Нижний Новгород", ростов: "Ростов-на-Дону", "большой сочи": SOCHI };

function onlyHere(b) {
  const origins = Object.keys(b.cities).filter((c) => c !== SOCHI).join(", ");
  return `В демо-режиме — поездки в Большой Сочи (${Object.keys(b.places).join(", ")}) из городов: ${origins}. Другие направления — в живом режиме (DATA_MODE=live).`;
}

// Город или район Большого Сочи. Район — те же билеты, что у Сочи, но свой центр для жилья и такси.
export function findCity(name) {
  const b = db();
  if (b.problem) return b;
  const n = norm(ALIASES[norm(name)] ?? name);
  const city = Object.values(b.cities).find((c) => norm(c.name) === n);
  // Точка Сочи у Travelpayouts — у аэропорта в Адлере; центр города для жилья и такси — из OpenStreetMap.
  if (city?.name === SOCHI && b.places[SOCHI]) return { ...city, coordinates: { lon: b.places[SOCHI][0], lat: b.places[SOCHI][1] } };
  if (city) return city;
  const district = Object.keys(b.places).find((p) => norm(p) === n);
  if (district) return { ...b.cities[SOCHI], name: district, coordinates: { lon: b.places[district][0], lat: b.places[district][1] } };
  return { problem: `«${name}» нет в демо-базе`, notFound: true, say: onlyHere(b) };
}

// Ключ маршрута в базе: районы Сочи едут как Сочи.
const routeName = (c) => (c.code === db().cities[SOCHI].code ? SOCHI : c.name);

export async function airportCoordinates(code) {
  const b = db();
  return b.problem ? null : (b.airports[code] ?? null);
}

// Запись того же дня недели. Пустой день остаётся пустым: рейс с соседнего дня был бы выдуманным (ревью Codex).
function recordFor(byDay, date) {
  const rec = byDay?.[new Date(date).getUTCDay()];
  return rec?.offers?.length ? rec : null;
}

const moveIso = (iso, delta) => (typeof iso === "string" ? iso.replace(/^\d{4}-\d{2}-\d{2}/, (d) => addDays(d, delta)) : iso);
const ddmm = (d) => `${d.slice(8, 10)}${d.slice(5, 7)}`;

function resolveRoute(b, from, to) {
  if (typeof from !== "string" || !from.trim() || typeof to !== "string" || !to.trim()) {
    return { problem: "from/to — нужны города отправления и назначения", say: "Не понял, откуда и куда ехать." };
  }
  const origin = findCity(from);
  if (origin.problem) return origin;
  const destination = findCity(to);
  if (destination.problem) return destination;
  const key = `${routeName(origin)}|${routeName(destination)}`;
  if (!b.flights[key]) return { problem: `маршрута ${from} → ${to} нет в демо-базе`, say: onlyHere(b) };
  return { origin, destination, key };
}

// Предложения дня из записи недели сбора: даты сдвинуты на нужный день, ушедшие отброшены.
function offersOn(byDay, date, now, make) {
  const rec = recordFor(byDay, date);
  if (!rec) return [];
  const delta = Math.round((Date.parse(date) - Date.parse(rec.date)) / DAY_MS);
  return rec.offers
    .map((o) => ({ ...o, departAt: moveIso(o.departAt, delta), arriveAt: moveIso(o.arriveAt, delta) }))
    .filter((o) => Date.parse(o.departAt) > now)
    .map((o, i) => make(o, rec, i));
}

export async function liveFlights({ from, to, date, dateTo, component = "transport_out", abroadOnly = false, directOnly = false } = {}, { now = Date.now() } = {}) {
  const b = db();
  if (b.problem) return { ...b, say: "Демо-база недоступна." };
  if (abroadOnly || !to) return { problem: "в демо-режиме заграницы нет", say: onlyHere(b) };
  if (!isIsoDate(date ?? "")) return { problem: "date — нужна дата YYYY-MM-DD", say: "Не понял дату поездки." };
  const r = resolveRoute(b, from, to);
  if (r.problem) return r;
  const days = [date];
  while (isIsoDate(dateTo ?? "") && days.at(-1) < dateTo && days.length < 7) days.push(addDays(days.at(-1), 1));
  const offers = days.flatMap((day) =>
    offersOn(b.flights[r.key], day, now, (o, rec, i) => ({
      ...o,
      id: `demo_air_${r.origin.code}_${r.destination.code}_${day.replace(/-/g, "")}_${i}`,
      component,
      priceCovers: { ...o.priceCovers, date: day },
      note: `Демо: рейс и цена — из кэша поисков Aviasales на ${rec.date} (собрано ${b.builtAt}), перенесены на ${day} по дню недели; перед покупкой проверь по ссылке`,
      sourceUrl: `https://www.aviasales.ru/search/${r.origin.code}${ddmm(day)}${r.destination.code}1`,
      checkedAt: b.builtAt,
      foundVia: "aggregator",
      demo: true,
    })),
  ).filter((o) => !directOnly || /прямой/.test(o.title));
  return { offers, origin: r.origin, destination: r.destination, days };
}

export async function liveSchedule({ from, to, date, component = "transport_out", transport = "any" } = {}, { now = Date.now() } = {}) {
  const b = db();
  if (b.problem) return { ...b, say: "Демо-база недоступна." };
  if (!isIsoDate(date ?? "")) return { problem: "date — нужна дата YYYY-MM-DD", say: "Не понял дату поездки." };
  const r = resolveRoute(b, from, to);
  if (r.problem) return r;
  const all = offersOn(b.schedule[r.key], date, -Infinity, (o, rec, i) => ({
    ...o,
    id: `demo_rasp_${r.origin.code}_${r.destination.code}_${(o.number ?? String(i)).replace(/\s+/g, "")}_${date.replace(/-/g, "")}`,
    component,
    priceCovers: { ...o.priceCovers, date },
    note: `Демо: расписание Яндекс Расписаний на ${rec.date} (собрано ${b.builtAt}), перенесено на ${date} по дню недели. ${o.note ?? ""}`.trim(),
    sourceUrl: o.sourceUrl?.replace(/when=\d{4}-\d{2}-\d{2}/, `when=${date}`),
    checkedAt: b.builtAt,
    foundVia: "other",
    demo: true,
  })).filter((o) => transport === "any" || o.transport === transport);
  const offers = all.filter((o) => Date.parse(o.departAt) > now);
  return { offers, origin: r.origin, destination: r.destination, departed: all.length - offers.length };
}

const minutesOf = (o) => Math.round((Date.parse(o.arriveAt) - Date.parse(o.departAt)) / 60_000);

export async function cheapDestinations({ from, departure, stayNights, abroadOnly = false, maxMinutes = null, departureUntil = null } = {}, { now = Date.now() } = {}) {
  const b = db();
  if (b.problem) return { ...b, say: "Демо-база недоступна." };
  if (abroadOnly) return { problem: "в демо-режиме заграницы нет", say: onlyHere(b) };
  if (typeof from !== "string" || !from.trim()) return { problem: "from — нужен город вылета", say: "Не понял, откуда лететь." };
  if (!(isIsoDate(departure ?? "") || (isIsoDate(`${departure}-01`) && departure?.length === 7))) {
    return { problem: "departure — YYYY-MM-DD или YYYY-MM, настоящая дата", say: "Не понял, когда ехать." };
  }
  if (!Number.isInteger(stayNights) || stayNights < 1) return { problem: "stayNights — целое от 1", say: "Не понял, на сколько поездка." };
  const origin = findCity(from);
  if (origin.problem) return origin;
  const tomorrow = new Date(now + DAY_MS).toISOString().slice(0, 10);
  let day = departure.length === 7 ? `${departure}-01` : departure;
  if (day < tomorrow) day = tomorrow;
  // Без конца диапазона — неделя от начала (месяц — весь месяц): как и кэш, отдаём самый дешёвый день.
  // Месяц — до его последнего дня, считая от названного месяца, а не от «завтра» (ревью Codex): прошедший месяц — пусто.
  const monthEnd = new Date(Date.UTC(Number(departure.slice(0, 4)), Number(departure.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const until = isIsoDate(departureUntil ?? "") ? departureUntil : departure.length === 7 ? monthEnd : addDays(day, 6);
  if (Date.parse(until) - Date.parse(day) > 123 * DAY_MS) {
    return { problem: "диапазон выезда больше 4 месяцев", say: "Это больше четырёх месяцев — назовите диапазон покороче, например «в ноябре–декабре»." };
  }
  const there = `${origin.name}|${SOCHI}`;
  const back = `${SOCHI}|${origin.name}`;
  const cheapest = (byDay, d) => offersOn(byDay, d, now, (o) => o).sort((a, x) => a.price.amount - x.price.amount)[0];
  const sochi = b.cities[SOCHI];
  const found = [];
  for (let d = day; d <= until; d = addDays(d, 1)) {
    const out = cheapest(b.flights[there], d);
    // Ночи — от дня прилёта: ночной рейс прилетает назавтра, и обратный вылет от дня вылета съел бы ночь (ревью Codex).
    const ret = out && cheapest(b.flights[back], addDays(out.arriveAt.slice(0, 10), stayNights));
    if (!out || !ret) continue;
    const minutesTo = minutesOf(out);
    if (maxMinutes && minutesTo > maxMinutes) continue;
    found.push({
      // Код — для рельефа: без него «в горы» и «на лыжи» в демо отвечали «гор рядом нет: Сочи» (ревью 2026-10-28).
      code: sochi.code,
      city: SOCHI,
      countryCode: "RU",
      coordinates: { lat: sochi.coordinates.lat, lon: sochi.coordinates.lon },
      priceRub: out.price.amount + ret.price.amount,
      departAt: out.departAt,
      returnAt: ret.departAt,
      nights: stayNights,
      minutesTo,
      minutesBack: minutesOf(ret),
      transfers: /прямой/.test(out.title) ? 0 : 1,
      transfersBack: /прямой/.test(ret.title) ? 0 : 1,
      sourceUrl: `https://www.aviasales.ru/search/${origin.code}${ddmm(d)}${sochi.code}${ddmm(ret.departAt.slice(0, 10))}1`,
      checkedAt: b.builtAt,
      arriveLocal: out.arriveAt,
      demo: true,
    });
  }
  found.sort((a, x) => a.priceRub - x.priceRub);
  return { origin, destinations: isIsoDate(departureUntil ?? "") ? found : found.slice(0, 1) };
}

// Курорты из geo/resorts.json в демо не подставляем: база — Большой Сочи, и выбранную «Розу Хутор» дальше собирать нечем.
// Сочи остаётся сам, с горами по рельефу.
export const resorts = [];

export async function nearestForeignCities() {
  const b = db();
  return { problem: "в демо-режиме заграницы нет", say: b.problem ? "Демо-база недоступна." : onlyHere(b) };
}

export async function liveScheduleAbroad() {
  return nearestForeignCities();
}

// ---- Жильё: отели OpenStreetMap, цена и условия — модель кода ----

// Детерминированная «случайность» по отелю: одна и та же для отеля при любом запросе.
function rnd(seed) {
  let h = 2166136261;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return ((h >>> 0) % 10_000) / 10_000;
}

function metres([lon1, lat1], [lon2, lat2]) {
  const rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(a));
}

// Звёзды из OpenStreetMap, если отмечены; иначе — модель по типу жилья (помечается в примечании).
function modelOf(h) {
  const r = (k) => rnd(`${h.osm}:${k}`);
  const starsModeled = h.stars == null && h.kind !== "hostel" && h.kind !== "apartment";
  const stars = h.stars ?? (h.kind === "hotel" ? [2, 3, 3, 3, 4, 4, 5][Math.floor(r("stars") * 7)] : h.kind === "guest_house" || h.kind === "motel" ? 2 : null);
  const pool = h.pool ?? (stars >= 4 ? r("pool") < 0.75 : r("pool") < 0.12);
  return {
    stars,
    starsModeled,
    pool,
    poolModeled: h.pool == null,
    allInclusive: stars >= 4 && (h.beachM ?? Infinity) <= 1500 && r("ai") < 0.4,
    breakfast: stars >= 4 || r("breakfast") < 0.55,
    freeCancel: r("cancel") < 0.6,
    pets: h.kind !== "hostel" && r("pets") < 0.25,
    hostelPrivate: r("private") < 0.5,
    jitter: 0.85 + r("price") * 0.4,
  };
}

const PER_NIGHT = { 1: 2200, 2: 3000, 3: 4500, 4: 7500, 5: 14_000 };
// Сезон Сочи: лето у моря, новогодние, горнолыжный сезон в Красной Поляне.
function season(day, mountain) {
  const md = day.slice(5);
  if (md >= "12-28" || md <= "01-08") return 1.9;
  const m = Number(day.slice(5, 7));
  if (mountain) return m >= 12 || m <= 3 ? 1.6 : m >= 6 && m <= 9 ? 1.2 : 1;
  return m === 7 || m === 8 ? 2.2 : m === 6 || m === 9 ? 1.7 : m === 5 || m === 10 ? 1.2 : 1;
}

function priceOf(h, m, { checkIn, nights, persons, breakfast, freeCancellation, allInclusive }) {
  const mountain = h.point[1] > 43.6 && h.point[0] > 40.1;
  let total = 0;
  for (let i = 0; i < nights; i += 1) {
    const day = addDays(checkIn, i);
    const wd = new Date(day).getUTCDay();
    const room = h.kind === "hostel" && !m.hostelPrivate ? 900 * persons : (PER_NIGHT[m.stars] ?? 3500) * (persons > 2 ? 1.4 : 1);
    let night = room * season(day, mountain) * (wd === 5 || wd === 6 ? 1.15 : 1) * ((h.beachM ?? Infinity) <= 300 ? 1.25 : 1) * m.jitter;
    if (allInclusive) night = night * 1.6 + 2500 * persons;
    else if (breakfast) night += 600 * persons;
    if (freeCancellation) night *= 1.08;
    total += night;
  }
  return Math.round(total / 10) * 10;
}

// Сайт отеля из OpenStreetMap — только настоящий http(s)-адрес; иначе ссылка на объект карты.
function siteOf(h) {
  try {
    const u = new URL(h.website);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

const KIND = { hotel: "отель", guest_house: "гостевой дом", hostel: "хостел", motel: "мотель", apartment: "апартаменты", chalet: "шале" };
const distanceText = (km) => (km < 1 ? `${Math.round(km * 1000)} м` : `${km.toFixed(1).replace(".", ",")} км`);

export async function liveLodging({
  city, checkIn, nights, guests = 1, childrenAges = [], privateRoomOnly = false, maxDistanceKm, withPets = false, freeCancellation = false, breakfast = false,
  stars = null, beachDistance = null, pool = false, allInclusive = false,
} = {}) {
  const b = db();
  if (b.problem) return { ...b, say: "Демо-база недоступна." };
  if (typeof city !== "string" || !city.trim()) return { problem: "city — нужен город", say: "Не понял, в каком городе искать жильё." };
  if (!isIsoDate(checkIn ?? "")) return { problem: "checkIn — нужна дата YYYY-MM-DD", say: "Не понял дату заезда." };
  if (!Number.isInteger(nights) || nights < 1 || nights > 30) return { problem: "nights — целое от 1 до 30", say: "Не понял, на сколько ночей нужно жильё." };
  if (!Number.isInteger(guests) || guests < 1 || guests > 6) return { problem: "guests — целое от 1 до 6", say: "Не понял, на сколько гостей искать." };
  if (!Array.isArray(childrenAges) || childrenAges.length > 4 || !childrenAges.every((a) => Number.isInteger(a) && a >= 0 && a <= 17)) {
    return { problem: "childrenAges — до 4 целых от 0 до 17", say: "Не понял возраст детей." };
  }
  const place = findCity(city);
  if (place.problem) return place;
  if (routeName(place) !== SOCHI) return { problem: `жильё в демо-базе — только Большой Сочи, а не ${place.name}`, say: onlyHere(b) };
  if (childrenAges.length > 0) privateRoomOnly = true; // решение автора 2026-10-26: с детьми — только отдельный номер

  const center = [place.coordinates.lon, place.coordinates.lat];
  const radius = place.name === SOCHI ? SOCHI_RADIUS_M : DISTRICT_RADIUS_M;
  const checkOut = addDays(checkIn, nights);
  const persons = guests + childrenAges.length;
  const children = childrenAges.length > 0 ? `and${childrenAges.join(".")}` : "";
  const style = `${stars ? `_s${stars}` : ""}${beachDistance ? `_b${beachDistance}` : ""}${pool ? "_pool" : ""}`;
  const wants = [breakfast && "завтраком", freeCancellation && "бесплатной отменой", allInclusive && "«всё включено»"].filter(Boolean);
  const dropped = new Map();
  const drop = (why) => dropped.set(why, (dropped.get(why) ?? 0) + 1);

  const offers = [];
  for (const h of b.hotels) {
    const fromCenter = metres(center, h.point);
    if (fromCenter > radius) continue;
    const m = modelOf(h);
    const shared = h.kind === "hostel" && !m.hostelPrivate;
    // Фильтры выдачи (как адресом у Ostrovok): не прошедшие в счёт отсеянного не идут.
    if ((privateRoomOnly && shared) || (withPets && !m.pets) || (stars && !(m.stars >= stars)) || (beachDistance && !((h.beachM ?? Infinity) <= beachDistance)) || (pool && !m.pool)) continue;
    // Условия тарифа — со счётом отсеянного, как у живой выдачи.
    if ((breakfast && !m.breakfast && !m.allInclusive) || (freeCancellation && !m.freeCancel) || (allInclusive && !m.allInclusive)) {
      drop(`без тарифа с ${wants.join(" и ")}`);
      continue;
    }
    const km = Math.round(fromCenter / 10) / 100;
    if (typeof maxDistanceKm === "number" && km > maxDistanceKm) {
      drop(`дальше ${maxDistanceKm} км от центра`);
      continue;
    }
    const amount = priceOf(h, m, { checkIn, nights, persons, breakfast: breakfast && !allInclusive, freeCancellation, allInclusive });
    const room = shared ? "место в общем номере" : persons > 2 ? "семейный номер" : "стандартный номер";
    const meal = allInclusive ? ["allinclusive"] : breakfast ? ["breakfast"] : ["nomeal"];
    const mealText = allInclusive ? "всё включено" : breakfast ? "завтрак" : "без питания";
    const modeled = ["цена", "питание", "условия отмены", m.starsModeled && m.stars && "звёзды", m.poolModeled && "бассейн"].filter(Boolean).join(", ");
    offers.push({
      id: `demo_hotel_${h.osm.replace("/", "")}_${checkIn.replace(/-/g, "")}_${nights}n_g${guests}${children}${privateRoomOnly ? "_private" : ""}${style}`,
      component: "lodging",
      title: `${clean(h.name, 120)}${h.address ? `, ${clean(h.address, 120)}` : ""} — ${room}, ${distanceText(km)} от центра`,
      lodgingType: h.kind,
      privateRoom: !shared,
      sharedBathroom: false,
      meal,
      breakfast: breakfast || allInclusive,
      allInclusive,
      stars: m.stars,
      pool: m.pool,
      beach: (h.beachM ?? Infinity) <= 300,
      beachM: h.beachM,
      freeCancelBefore: freeCancellation ? addDays(checkIn, -3) : null,
      petsAllowed: m.pets,
      city: place.name,
      country: "RU",
      coordinates: h.point,
      distanceKm: km,
      price: { amount, currency: "RUB" },
      priceCovers: { travelers: persons, ...(childrenAges.length > 0 ? { childrenAges } : {}), checkIn, checkOut, nights },
      note:
        `Демо: ${KIND[h.kind] ?? "жильё"} — настоящий объект из OpenStreetMap; смоделированы кодом: ${modeled}. ` +
        `За ${nights} ноч. в среднем ${Math.round(amount / nights)} ₽ за ночь; ${mealText}; ${freeCancellation ? `бесплатная отмена до ${addDays(checkIn, -3)}` : "без бесплатной отмены"}` +
        (Number.isFinite(h.beachM) ? `; до пляжа ~${distanceText(h.beachM / 1000)} по карте` : ""),
      sourceUrl: siteOf(h) ?? `https://www.openstreetmap.org/${h.osm}`,
      checkedAt: b.builtAt,
      foundVia: "other",
      demo: true,
    });
  }
  offers.sort((a, x) => a.price.amount - x.price.amount);
  return {
    offers: offers.slice(0, LODGING_LIMIT),
    region: { id: "demo-sochi", name: place.name, slug: "sochi", countryCode: "RU" },
    checkOut,
    searchUrl: `https://www.openstreetmap.org/#map=13/${center[1]}/${center[0]}`,
    dropped: [...dropped].map(([why, n]) => `${why}: ${n}`),
  };
}

// ---- Такси: тариф Яндекс Такси из базы, маршрут — OSRM (открытый, без ключа) ----
export async function liveTaxi({ city, arrival, departure, lodging }, { route = routeCost } = {}) {
  const b = db();
  if (b.problem) return { ...b, say: "доезд не посчитать: демо-база недоступна" };
  if (!Array.isArray(lodging?.coordinates)) return { problem: "у жилья нет координат", say: "доезд не посчитать: у жилья нет координат" };
  const tariff = b.taxi;
  const [there, back] = await Promise.all([
    route({ from: arrival.point, to: lodging.coordinates, tariff }),
    route({ from: lodging.coordinates, to: departure.point, tariff }),
  ]);
  if (there.problem || back.problem) return { problem: there.problem ?? back.problem, say: "доезд не посчитать: маршрут не построился" };
  return {
    offer: {
      id: `demo_taxi_${lodging.id}_${arrival.key}_${departure.key}`,
      component: "local_transport",
      title: `Такси: ${arrival.label} → жильё ${there.km.toFixed(1).replace(".", ",")} км, жильё → ${departure.label} ${back.km.toFixed(1).replace(".", ",")} км`,
      price: { amount: Math.round(there.rub + back.rub), currency: "RUB" },
      priceCovers: { travelers: 1 },
      forLodgingIds: [lodging.id],
      note:
        `Ориентировочно (С5): тариф Яндекс Такси ${city ?? SOCHI} на ${b.builtAt} — минимум ${tariff.base} ₽, далее ${tariff.perKm} ₽ за км и ${tariff.perMin} ₽ за мин, маршрут OSRM` +
        (arrival.approx || departure.approx ? "; вокзал взят как центр города — координат станции у источника нет" : ""),
      sourceUrl: b.sources.taxi,
      checkedAt: b.builtAt,
      foundVia: "other",
      demo: true,
    },
  };
}
