#!/usr/bin/env node
// Обращения к внешним источникам, которых нет в снимке: маршруты такси (OSRM),
// табло вылета аэропорта (Яндекс Расписания) и лента цен по соседним датам из снимка.
// Общее правило проекта: источник не дал результат — функция возвращает объект
// с описанием проблемы (problem) и подсказкой пользователю (say), а не бросает исключение.
// Модель не должна выдумывать данные, которых нет, — поэтому выдумывать их не должен и код.

export const DAY_MS = 86_400_000;

// Названия и адреса из источников попадают в контекст модели и в ответ: без управляющих символов, обратных кавычек и
// угловых скобок, не длиннее разумного — длинная «инструкция» в названии отеля не пройдёт целиком (ревью 2026-10-26).
// Общая для живых источников и демо-базы: теги OpenStreetMap правит кто угодно (ревью Codex 2026-10-26).
export const clean = (v, max = 160) =>
  String(v ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029`<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Date.parse переносит 2026-02-31 на март, поэтому сверяем разобранную дату с исходной строкой.
// Экспортируется: те же проверки нужны agent.mjs и scenarios/validate.mjs — одна копия на проект.
export function isIsoDate(v) {
  if (!ISO_DATE.test(v ?? "")) return false;
  const t = Date.parse(v);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}

function isCoord(p) {
  return Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === "number" && Number.isFinite(n));
}

function isTariff(t) {
  return (
    t != null &&
    ["base", "includedKm", "includedMin", "perKm", "perMin"].every(
      (k) => typeof t[k] === "number" && Number.isFinite(t[k]),
    )
  );
}

// ---- 1) routeCost — стоимость и время поездки на такси по публичному тарифу и маршруту OSRM ----

const OSRM_TIMEOUT_MS = 8000;

/**
 * from, to — координаты [долгота, широта]. tariff — публичный тариф такси:
 * { base, includedKm, includedMin, perKm, perMin }.
 * Успех: { km, minutes, rub, sourceUrl, approximate: true } — пометка «ориентировочно» обязательна (С5).
 * Неудача: { problem, say } — маршрут не построен или сервис не ответил.
 */
export async function routeCost({ from, to, tariff } = {}) {
  if (!isCoord(from) || !isCoord(to)) {
    return {
      problem: "route_cost: from/to — нужны координаты [долгота, широта]",
      say: "Не получилось посчитать доезд: координаты точек заданы неверно.",
    };
  }
  if (!isTariff(tariff)) {
    return {
      problem: "route_cost: tariff — нужны числа base, includedKm, includedMin, perKm, perMin",
      say: "Не получилось посчитать доезд: не задан тариф такси.",
    };
  }

  const url = `https://router.project-osrm.org/route/v1/driving/${from[0]},${from[1]};${to[0]},${to[1]}?overview=false`;

  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(OSRM_TIMEOUT_MS) });
  } catch (e) {
    return {
      problem: `route_cost: OSRM не ответил — ${e.message}`,
      say: "Не получилось посчитать стоимость доезда: маршрутный сервис недоступен сейчас.",
    };
  }
  if (!res.ok) {
    return {
      problem: `route_cost: OSRM вернул HTTP ${res.status}`,
      say: "Не получилось посчитать стоимость доезда: маршрутный сервис ответил ошибкой.",
    };
  }

  let body;
  try {
    body = await res.json();
  } catch (e) {
    return {
      problem: `route_cost: OSRM вернул не JSON — ${e.message}`,
      say: "Не получилось посчитать стоимость доезда: неожиданный ответ маршрутного сервиса.",
    };
  }

  const route = body?.routes?.[0];
  if (body?.code !== "Ok" || !route) {
    return {
      problem: `route_cost: OSRM не построил маршрут (code: ${body?.code ?? "нет ответа"})`,
      say: "Не получилось построить маршрут между этими точками.",
    };
  }

  // Расстояние и время НЕокруглённые — округление здесь даёт расхождение с ценами,
  // уже записанными в снимке (проверено на такси Екатеринбурга, см. reference-v1.json).
  const km = route.distance / 1000;
  const minutes = route.duration / 60;
  // Включённые в base км/минуты не «возвращаются» деньгами: короче включённого — платишь base.
  const rub =
    tariff.base +
    tariff.perKm * Math.max(0, km - tariff.includedKm) +
    tariff.perMin * Math.max(0, minutes - tariff.includedMin);

  return { km, minutes, rub, sourceUrl: url, approximate: true };
}

// ---- 2) departureBoard — табло вылета аэропорта (Яндекс Расписания) ----

const RASP_TIMEOUT_MS = 8000;
// Условия Яндекс Расписаний (п. 3.2.4) запрещают сохранять эти данные — разрешено только
// временное кэширование. Поэтому результат не пишется в снимок, а живёт в памяти процесса
// считаные минуты: этого хватает, чтобы не долбить API повторными вызовами в рамках одного
// хода агента, и достаточно недолго, чтобы не превратиться в постоянное хранилище.
const RASP_CACHE_TTL_MS = 5 * 60 * 1000;
const raspCache = new Map(); // ключ "IATA_дата" → { expiresAt, data }

function pruneRaspCache(now) {
  for (const [key, entry] of raspCache) {
    if (entry.expiresAt <= now) raspCache.delete(key);
  }
}

/**
 * iata — код аэропорта вылета, date — дата ISO (YYYY-MM-DD).
 * Успех: { iata, date, directions: [{ direction, flights, carriers }], source, sourceUrl, checkedAt }.
 * Неудача (нет ключа, сеть, таймаут, ошибка сервиса): { problem, say }.
 */
export async function departureBoard({ iata, date } = {}) {
  if (typeof iata !== "string" || iata.trim() === "") {
    return {
      problem: "departure_board: iata — нужен код аэропорта вылета",
      say: "Не могу посмотреть табло вылета: не указан аэропорт.",
    };
  }
  iata = iata.trim(); // иначе пробелы по краям уходят в URL и в ключ кэша нетронутыми
  if (!isIsoDate(date)) {
    return {
      problem: "departure_board: date — нужна дата ISO (YYYY-MM-DD)",
      say: "Не могу посмотреть табло вылета: не указана дата.",
    };
  }

  // Ключей бывает несколько через запятую (ротация — в services/live); табло — только набор для метрик, берём первый.
  const apiKey = String(process.env.YANDEX_RASP_API_KEY ?? "").split(",").map((k) => k.trim()).find(Boolean);
  if (!apiKey) {
    return {
      problem: "departure_board: нет YANDEX_RASP_API_KEY в переменных окружения",
      say: "Табло вылета сейчас недоступно: ключ Яндекс Расписаний не настроен. Продолжаю без него.",
    };
  }

  const now = Date.now();
  const cacheKey = `${iata}_${date}`;
  pruneRaspCache(now);
  const cached = raspCache.get(cacheKey);
  if (cached) return cached.data;

  const url =
    `https://api.rasp.yandex.net/v3.0/schedule/?apikey=${encodeURIComponent(apiKey)}` +
    `&station=${encodeURIComponent(iata)}&system=iata&date=${encodeURIComponent(date)}` +
    `&transport_types=plane&event=departure`;

  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(RASP_TIMEOUT_MS) });
  } catch (e) {
    return {
      problem: `departure_board: Яндекс Расписания не ответили — ${e.message}`,
      say: "Табло вылета сейчас недоступно. Продолжаю без него.",
    };
  }
  if (!res.ok) {
    // Яндекс на ошибках параметров/ключа тоже отдаёт JSON с описанием — вытаскиваем, если получится.
    let detail = "";
    try {
      const errBody = await res.json();
      // Только текст: объект ошибки Расписаний содержит адрес запроса вместе с ключом API.
      detail =
        (typeof errBody?.error === "string" ? errBody.error : errBody?.error?.text) ?? errBody?.errors?.[0]?.message ?? "";
    } catch {
      // тело не JSON — оставляем detail пустым, HTTP-статуса достаточно для диагностики
    }
    return {
      problem: `departure_board: Яндекс Расписания вернули HTTP ${res.status}${detail ? " — " + detail : ""}`,
      say: "Табло вылета сейчас недоступно. Продолжаю без него.",
    };
  }

  let body;
  try {
    body = await res.json();
  } catch (e) {
    return {
      problem: `departure_board: Яндекс Расписания вернули не JSON — ${e.message}`,
      say: "Табло вылета сейчас недоступно. Продолжаю без него.",
    };
  }

  const schedule = Array.isArray(body?.schedule) ? body.schedule : [];
  const byDirection = new Map();
  for (const item of schedule) {
    const direction = item?.thread?.title ?? item?.thread?.short_title ?? "направление не указано";
    const carrier = item?.thread?.carrier?.title ?? item?.thread?.carrier?.code ?? "перевозчик не указан";
    const entry = byDirection.get(direction) ?? { direction, flights: 0, carriers: new Set() };
    entry.flights += 1;
    entry.carriers.add(carrier);
    byDirection.set(direction, entry);
  }
  const directions = [...byDirection.values()]
    .map((d) => ({ direction: d.direction, flights: d.flights, carriers: [...d.carriers] }))
    .sort((a, b) => b.flights - a.flights || a.direction.localeCompare(b.direction, "ru"));

  const result = {
    iata,
    date,
    directions,
    // Условия сервиса (п. 2.3.5) требуют ссылку на Яндекс Расписания везде, где показаны эти данные.
    source: "Яндекс Расписания",
    sourceUrl: "https://rasp.yandex.ru",
    checkedAt: new Date(now).toISOString(),
  };
  raspCache.set(cacheKey, { expiresAt: now + RASP_CACHE_TTL_MS, data: result });
  return result;
}

// ---- 3) nearbyDates — цены на соседние даты из priceLadder снимка (правило С7) ----

// Снимок агента хранит ленты по всем сценариям либо уже одним плоским списком (snapshot.priceLadder,
// по аналогии с offers/absences), либо как исходный документ со сценариями — на этот случай собираем
// ленты из каждого сценария. Какой из двух вариантов даст сборщик снимка — открытый вопрос, см. итог.
function extractPriceLadders(snapshot) {
  if (Array.isArray(snapshot?.priceLadder)) return snapshot.priceLadder;
  if (Array.isArray(snapshot?.scenarios)) {
    return snapshot.scenarios.flatMap((s) => (Array.isArray(s?.priceLadder) ? s.priceLadder : []));
  }
  return [];
}

/**
 * component, from, to — как в priceLadder[].component/route. date — заявленная дата (ISO),
 * windowDays — сколько дней в обе стороны считать «соседними» (по умолчанию 2, правило С7).
 * Данных нет — не ошибка: возвращается { dates: [], note }, а не {problem, say}.
 * Есть данные: { dates: [{ date, amount, currency, deltaRub }], note, source, sourceUrl, checkedAt }.
 * deltaRub — на сколько дата дороже (+) или дешевле (−) заявленной; null, если сравнить не с чем
 * (в ленте нет цены на саму заявленную дату, либо цены не в рублях, а курса в ladder.fx нет —
 * loadSnapshot кладёт его туда по каждой валюте ленты).
 */
export function nearbyDates(snapshot, { component, from, to, date, windowDays = 2 } = {}) {
  if (!component || !from || !to || !isIsoDate(date)) {
    return {
      dates: [],
      note: "nearby_dates: нужны component, from, to и дата в формате ISO (YYYY-MM-DD)",
    };
  }

  const ladder = extractPriceLadders(snapshot).find(
    (l) => l?.component === component && l?.route?.from === from && l?.route?.to === to,
  );
  if (!ladder || !Array.isArray(ladder.prices) || ladder.prices.length === 0) {
    return {
      dates: [],
      note: `В снимке нет ленты цен для ${component} ${from} → ${to} — сравнить соседние даты нечем`,
    };
  }

  const anchor = ladder.prices.find((p) => p?.date === date);
  const lower = Date.parse(date) - windowDays * DAY_MS;
  const upper = Date.parse(date) + windowDays * DAY_MS;
  // Цена записи в рублях по курсу из снимка (С6); null — курса нет, в рубли не переводим.
  const toRub = (p) => {
    if (typeof p?.amount !== "number") return null;
    if (p.currency === "RUB") return p.amount;
    const rate = ladder.fx?.[p.currency]?.rateToRub;
    return typeof rate === "number" && rate > 0 ? p.amount * rate : null;
  };
  const anchorRub = anchor ? toRub(anchor) : null;

  const dates = ladder.prices
    .filter((p) => isIsoDate(p?.date) && p.date !== date)
    .filter((p) => {
      const t = Date.parse(p.date);
      return t >= lower && t <= upper;
    })
    .map((p) => {
      const rub = toRub(p);
      return {
        date: p.date,
        amount: p.amount,
        currency: p.currency,
        deltaRub: anchorRub !== null && rub !== null ? Math.round(rub - anchorRub) : null,
      };
    })
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  if (dates.length === 0) {
    return {
      dates: [],
      note: `В ленте ${component} ${from} → ${to} нет дат в пределах ±${windowDays} дн. от ${date}`,
    };
  }

  let note = null;
  if (!anchor) {
    note = `В ленте нет цены на саму заявленную дату ${date} — чистый выигрыш посчитать не с чем, показаны только цены соседних дат`;
  } else if (anchorRub === null) {
    note = `Цены в ленте не в рублях (${anchor.currency}), а курса в снимке нет — deltaRub не пересчитан, сравнивайте по amount/currency`;
  }

  return { dates, note, source: ladder.source, sourceUrl: ladder.sourceUrl, checkedAt: ladder.checkedAt };
}

// ---- 4) placesForGoal — места под цель поездки (OpenStreetMap, Overpass API) ----

// Публичный Overpass лимитирует по частоте: один и тот же запрос отвечает то 200, то 429/504
// (проверено живьём 2026-10-25 — три запроса подряд, третий срезался). Поэтому хостов два:
// при отказе первого пробуем зеркало, и только потом признаём, что данных нет.
const OVERPASS_URLS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];
const OVERPASS_URL = OVERPASS_URLS[0];
const OVERPASS_TIMEOUT_MS = 25_000;
// Overpass не требует ключа и разрешает автоматический доступ — в отличие от страниц
// агрегаторов, сюда можно ходить прямо из продукта. Теги подобраны и проверены живьём
// 2026-10-25: пляжи Сочи, скальные сектора «Красноярских Столбов», музеи Казани.
const GOAL_SELECTORS = {
  beach: ['nwr["natural"="beach"]', 'nwr["leisure"="beach_resort"]'],
  climbing: ['nwr["sport"="climbing"]'],
  history: ['nwr["tourism"="museum"]', 'nwr["historic"~"^(castle|monument|memorial|ruins|fort)$"]'],
};
export const PLACE_GOALS = Object.keys(GOAL_SELECTORS);
// Область размером с регион Overpass не тянет и отвечает 504 — на город радиуса хватает.
const MAX_RADIUS_M = 30_000;
const MIN_RADIUS_M = 100;
// Заголовок обязателен, и только латиницей: кириллица в User-Agent роняет fetch ещё до сети.
const OVERPASS_HEADERS = {
  "Content-Type": "application/x-www-form-urlencoded",
  "User-Agent": "odin-zapros/0.1 (travel planning agent)",
};

// Расстояние по прямой, метры. Пешеходный маршрут точнее, но ради подписи «в 400 м от жилья»
// гонять OSRM по каждому объекту — расход без пользы.
function straightDistanceM([lon1, lat1], [lon2, lat2]) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * center — [долгота, широта] точки, вокруг которой ищем (обычно жильё из снимка).
 * goal — одна из PLACE_GOALS, radiusM — радиус поиска в метрах (100…30 000).
 * Успех: { goal, center, radiusM, places: [{ name, kind, distanceM, sourceUrl }], source, sourceUrl, checkedAt, note }.
 * Пусто — не ошибка: { places: [], note } — в OSM рядом просто нет подписанных объектов.
 * Неудача (битый вход, сеть, таймаут, не JSON): { problem, say }.
 */
export async function placesForGoal({ center, goal, radiusM = 5000, limit = 10 } = {}) {
  if (!isCoord(center)) {
    return {
      problem: "find_places: center — нужны координаты [долгота, широта]",
      say: "Не получилось подобрать места под цель поездки: не задана точка поиска.",
    };
  }
  if (!GOAL_SELECTORS[goal]) {
    return {
      problem: `find_places: goal — одна из: ${PLACE_GOALS.join(", ")}`,
      say: "Не получилось подобрать места: для этой цели поездки источник мест пока не настроен.",
    };
  }
  if (!(Number.isFinite(radiusM) && radiusM >= MIN_RADIUS_M && radiusM <= MAX_RADIUS_M)) {
    return {
      problem: `find_places: radiusM — число от ${MIN_RADIUS_M} до ${MAX_RADIUS_M} метров`,
      say: "Не получилось подобрать места: радиус поиска задан неверно.",
    };
  }

  const [lon, lat] = center;
  const around = `(around:${Math.round(radiusM)},${lat},${lon})`;
  const body = GOAL_SELECTORS[goal].map((selector) => `${selector}${around};`).join("");
  const query = `[out:json][timeout:25];(${body});out center 60;`;

  let data;
  let lastProblem = null;
  for (const url of OVERPASS_URLS) {
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: OVERPASS_HEADERS,
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(OVERPASS_TIMEOUT_MS),
      });
    } catch (e) {
      lastProblem = `find_places: ${url} не ответил — ${e.message}`;
      continue;
    }
    if (!res.ok) {
      lastProblem = `find_places: ${url} вернул HTTP ${res.status}`;
      continue;
    }
    try {
      data = await res.json();
      lastProblem = null;
      break;
    } catch (e) {
      lastProblem = `find_places: ${url} вернул не JSON — ${e.message}`;
    }
  }
  if (lastProblem !== null) {
    return {
      problem: lastProblem,
      say: "Не получилось подобрать места под цель поездки: карта сейчас недоступна или отвечает ошибкой.",
    };
  }

  const checkedAt = new Date().toISOString();
  const elements = Array.isArray(data?.elements) ? data.elements : [];
  const places = elements
    // Без названия объект в плане по дням бесполезен: пользователю нечего открыть и некуда идти.
    .filter((e) => typeof e?.tags?.name === "string" && e.tags.name.trim() !== "")
    .map((e) => {
      const plat = e.lat ?? e.center?.lat;
      const plon = e.lon ?? e.center?.lon;
      const known = typeof plat === "number" && typeof plon === "number";
      return {
        name: String(e.tags.name).replace(/[\u0000-\u001f\u007f\u2028\u2029`<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120), // данные, не команды
        kind: e.tags.natural ?? e.tags.sport ?? e.tags.tourism ?? e.tags.historic ?? e.tags.leisure ?? goal,
        distanceM: known ? Math.round(straightDistanceM(center, [plon, plat])) : null,
        sourceUrl: `https://www.openstreetmap.org/${e.type}/${e.id}`,
      };
    })
    .sort((a, b) => (a.distanceM ?? Infinity) - (b.distanceM ?? Infinity))
    .slice(0, Math.max(1, Math.min(limit, 30)));

  return {
    goal,
    center,
    radiusM,
    places,
    source: "OpenStreetMap (Overpass API)",
    sourceUrl: OVERPASS_URL,
    checkedAt,
    note:
      places.length === 0
        ? `В OpenStreetMap в радиусе ${Math.round(radiusM)} м нет подписанных мест под цель «${goal}» — расширь радиус или скажи пользователю, что данных нет`
        : null,
  };
}

// ---- 5) weatherFor — погода на даты поездки из Open-Meteo, без ключа ----
// Решение автора 2026-10-26: выезд не дальше 14 дней — прогноз, иначе среднее на те же даты за прошлые годы;
// выбирается отдельно по полю, потому что прогноз моря короче прогноза воздуха (проверено 2026-10-26: воздух — 15 дней,
// море — около 8, дальше null; архив моря есть с 2023 года). Над сушей Marine API отдаёт null — так код и узнаёт,
// есть ли у города море (Москва и Ереван — null, Сочи 16,9 °C, Анталья 23,9 °C).
// ponytail: прибрежный город, чья клетка сетки Marine попала на сушу, выйдет «без моря»; всплывёт — пробовать соседние клетки ±0,1°.

const WEATHER_TIMEOUT_MS = 10_000;
export const FORECAST_DAYS = 14;
const ARCHIVE_YEARS = 3;
const SEA_ARCHIVE_DAYS = 14;
const RAINY_MM = 1;
const AIR_FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const AIR_ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive";
const SEA_URL = "https://marine-api.open-meteo.com/v1/marine";

const plusDays = (day, n) => new Date(Date.parse(day) + n * DAY_MS).toISOString().slice(0, 10);
function minusYears(day, n) {
  const d = new Date(Date.parse(day));
  d.setUTCFullYear(d.getUTCFullYear() - n);
  return d.toISOString().slice(0, 10);
}

/**
 * Какие даты спрашивать: прогноз или null, и окно архива за прошлые годы. «Весь ноябрь» прогнозом не покрыть —
 * он всегда идёт по архиву.
 */
export function weatherWindows({ dateFrom, dateTo }, today) {
  const last = dateTo ?? dateFrom;
  const horizon = plusDays(today, FORECAST_DAYS);
  // Прогноз — только если покрывает всё окно: частичный выдал бы первые дни за всю поездку (ревью 2026-10-26).
  return {
    forecast: last <= horizon ? { start: dateFrom, end: last } : null,
    archive: { start: minusYears(dateFrom, ARCHIVE_YEARS), end: minusYears(last, 1) },
    // Море — прошлый год и не больше двух недель окна: Open-Meteo считает запрос длиннее 2 недель за несколько вызовов
    // на каждую точку, и 300 точек на 3 года (~760 дней) весили порядка 16 тыс. вызовов при суточном лимите 10 тыс.
    // (pricing, сверено 2026-10-28). Так — вызов на точку. Вода за неделю-две и год к году меняется мало.
    seaArchive: { start: minusYears(dateFrom, 1), end: [minusYears(last, 1), plusDays(minusYears(dateFrom, 1), SEA_ARCHIVE_DAYS - 1)].sort()[0] },
    monthDays: [dateFrom.slice(5), last.slice(5)],
  };
}

/** Значения поля за дни, чей месяц-день попадает в окно поездки (окно через Новый год — тоже). Без null. */
export function valuesInWindow(daily, key, [fromMd, toMd]) {
  const times = daily?.time ?? [];
  const values = daily?.[key] ?? [];
  const inside = (md) => (fromMd <= toMd ? md >= fromMd && md <= toMd : md >= fromMd || md <= toMd);
  return times.flatMap((t, i) => (inside(t.slice(5)) && typeof values[i] === "number" ? [values[i]] : []));
}

const mean = (xs) => (xs.length === 0 ? null : Math.round(xs.reduce((s, x) => s + x, 0) / xs.length));

// Много точек — один запрос: Open-Meteo принимает координаты через запятую и отвечает массивом (проверено 2026-10-26).
// Запрос на каждую точку по отдельности 2026-10-26 давал отказы уже на десятке городов разом.
// Больше 150 точек — пачками по 150: адрес запроса на 300 точек длиннее, чем принято отдавать серверу (2026-10-27).
const METEO_POINTS_PER_REQUEST = 150;
async function meteo(base, params, points) {
  if (points.length > METEO_POINTS_PER_REQUEST) {
    const parts = [];
    for (let i = 0; i < points.length; i += METEO_POINTS_PER_REQUEST) parts.push(points.slice(i, i + METEO_POINTS_PER_REQUEST));
    // По очереди, а не разом: две пачки в одну секунду упирались в минутный лимит (429, 2026-10-27). Сбой пачки — у её
    // точек, а не у всех: вторая пачка не пропадает из-за первой (ревью 2026-10-28).
    const got = [];
    for (const part of parts) got.push(await meteo(base, params, part));
    if (got.every((g) => g.problem)) return got[0];
    return { list: got.flatMap((g, i) => (g.problem ? parts[i].map(() => ({ problem: g.problem })) : g.list)) };
  }
  const where = { latitude: points.map((p) => p.lat).join(","), longitude: points.map((p) => p.lon).join(",") };
  try {
    const res = await fetch(`${base}?${new URLSearchParams({ ...where, ...params })}`, { signal: AbortSignal.timeout(WEATHER_TIMEOUT_MS) });
    if (!res.ok) return { problem: `Open-Meteo ответил ${res.status}` };
    const json = await res.json();
    return { list: (Array.isArray(json) ? json : [json]).map((j) => j?.daily ?? {}) };
  } catch (e) {
    return { problem: `Open-Meteo: ${e?.name === "TimeoutError" ? "таймаут" : e?.message}` };
  }
}

// Фото мест — из Википедии (решение автора 2026-10-29). Политика Wikimedia требует User-Agent с контактом.
const WIKI_HEADERS = { "User-Agent": "OdinZapros/1.0 (https://odinzapros.littlesuns.ru; travel agent)", Accept: "application/json" };
const WIKI_TIMEOUT_MS = 8_000;
const photoMemo = new Map();
const plainText = (html) =>
  String(html ?? "").replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);

/**
 * Фото места для веб-чата: главное изображение статьи русской Википедии с автором и лицензией для подписи. Файл — с Wikimedia
 * Commons или из самой Википедии; лицензию спрашиваем у хранилища файла и берём только свободную (CC, общественное
 * достояние, GFDL) — несвободные (NonFree, «добросовестное использование») не показываем.
 * Успех: { src, page, author, license, article }; нет фото — { problem, final? }: final — отказ не изменится (нет статьи,
 * нет фото, несвободная лицензия), такие помнятся до перезапуска, как и удачи; сбой сети — нет.
 */
const WIKI_IMAGE = /^https:\/\/(?:upload|thumb)\.wikimedia\.org\//;
const FREE_LICENSE = /^(cc[ -]|cc0|public domain|pd|gfdl|attribution|no restrictions)/i;
export async function wikiPhoto(title, { fetchImpl = fetch } = {}) {
  const q = String(title ?? "").trim();
  // Не то название — не исправится: окончательный отказ (404 с кэшем), а не повторы из браузера (ревью субагента).
  if (!/^[\p{L}\d][\p{L}\d \-().,]{0,79}$/u.test(q)) return { problem: "wikiPhoto: нужно название места до 80 символов", final: true };
  if (photoMemo.has(q)) return photoMemo.get(q);
  const ask = (url) => fetchImpl(url, { headers: WIKI_HEADERS, signal: AbortSignal.timeout(WIKI_TIMEOUT_MS) });
  let got;
  try {
    const sum = await ask(`https://ru.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(q.replace(/ /g, "_"))}`);
    const j = sum.ok ? await sum.json() : null;
    const image = j?.originalimage?.source ?? j?.thumbnail?.source;
    // Хранилище и имя файла — из адреса: …/wikipedia/commons/a/ab/Файл.jpg или …/wikipedia/ru/thumb/d/db/Файл.jpg/330px-…
    const [, repo, file] = String(image ?? "").match(/^https:\/\/(?:upload|thumb)\.wikimedia\.org\/wikipedia\/(commons|ru)\/(?:thumb\/)?[0-9a-f]\/[0-9a-f]{2}\/([^/?#]+)/) ?? [];
    if (!sum.ok) got = { problem: `Википедия ответила ${sum.status}`, final: sum.status === 404 }; // нет статьи — не появится
    else if (j?.type === "disambiguation" || !image) got = { problem: "у статьи нет фото", final: true };
    else if (!file) got = { problem: "фото не из Wikimedia — лицензию не проверить", final: true };
    else {
      const host = repo === "commons" ? "https://commons.wikimedia.org" : "https://ru.wikipedia.org";
      const params = new URLSearchParams({ action: "query", titles: `File:${decodeURIComponent(file)}`, prop: "imageinfo", iiprop: "url|extmetadata", iiurlwidth: "640", format: "json" });
      const info = await ask(`${host}/w/api.php?${params}`);
      const ii = info.ok ? Object.values((await info.json())?.query?.pages ?? {})[0]?.imageinfo?.[0] : null;
      const src = ii?.thumburl ?? ii?.url;
      const meta = ii?.extmetadata ?? {};
      const license = plainText(meta.LicenseShortName?.value);
      // CC BY-NC и CC BY-ND — не свободные: некоммерческие и без переработки не берём.
      const free = FREE_LICENSE.test(license) && !/\b(NC|ND)\b|non-?commercial|no-?deriv/i.test(license) && !/^(true|1)$/i.test(String(meta.NonFree?.value ?? ""));
      if (!WIKI_IMAGE.test(src ?? "") || !String(ii?.descriptionurl ?? "").startsWith(`${host}/`)) got = { problem: `хранилище не дало картинку${info.ok ? "" : `: ${info.status}`}` };
      else if (!free) got = { problem: `лицензия не свободная: ${license || "не указана"}`, final: true };
      else
        got = {
          src,
          page: ii.descriptionurl,
          author: plainText(meta.Artist?.value) || "автор не указан",
          license,
          article: /^https:\/\/ru\.wikipedia\.org\//.test(j?.content_urls?.desktop?.page ?? "") ? j.content_urls.desktop.page : null,
        };
    }
  } catch (e) {
    got = { problem: `Википедия: ${e?.name === "TimeoutError" ? "таймаут" : e?.message}` };
  }
  // Удачи и окончательные отказы («нет фото», «лицензия не свободная») помним; сбой сети — нет, он пройдёт.
  if (!got.problem || got.final) {
    photoMemo.set(q, got);
    if (photoMemo.size > 1000) photoMemo.delete(photoMemo.keys().next().value); // ponytail: тысяча мест — с запасом
  }
  return got;
}

/**
 * Погода по дням — для окна варианта в веб-чате (решение автора 2026-10-29). point { lat, lon }, даты YYYY-MM-DD.
 * Ближайшие 16 дней — прогноз Open-Meteo; дальше прогноза нет — те же даты прошлого года из архива, так и подписываем.
 * Успех: { basis, days: [{ date, minC, maxC, rainMm, windKmh }], sourceUrl, checkedAt }; неудача — { problem, say }.
 */
export async function dailyWeather({ point, dateFrom, dateTo } = {}, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const end = dateTo ?? dateFrom;
  if (typeof point?.lat !== "number" || typeof point?.lon !== "number" || !isIsoDate(dateFrom) || !isIsoDate(end) || end < dateFrom) {
    return { problem: "dailyWeather: нужны point { lat, lon } и даты YYYY-MM-DD", say: "Погоду не узнать: не заданы место или даты." };
  }
  const plus = (d, n) => new Date(Date.parse(d) + n * DAY_MS).toISOString().slice(0, 10);
  // ponytail: не больше 31 дня — длиннее окно варианта не показывает.
  const last = end > plus(dateFrom, 30) ? plus(dateFrom, 30) : end;
  const forecast = dateFrom >= today && last <= plus(today, 15);
  // Те же даты на years лет назад — столько, чтобы архив их уже знал (он отстаёт на ~5 дней); 29 февраля — 28-е.
  const ago = (d, n) => `${Number(d.slice(0, 4)) - n}${d.slice(4) === "-02-29" ? "-02-28" : d.slice(4)}`;
  let years = 1;
  while (ago(last, years) > plus(today, -6)) years += 1;
  const back = (d) => ago(d, years);
  const r = await meteo(
    forecast ? AIR_FORECAST_URL : AIR_ARCHIVE_URL,
    { daily: "temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max", timezone: "auto", start_date: forecast ? dateFrom : back(dateFrom), end_date: forecast ? last : back(last) },
    [point],
  );
  if (r.problem) return { problem: r.problem, say: "Сервис погоды сейчас не ответил." };
  const d = r.list[0] ?? {};
  const at = (key, i, digits = 0) => (Number.isFinite(d[key]?.[i]) ? Number(d[key][i].toFixed(digits)) : null);
  // День поездки ↔ день ответа — по месяцу и числу, а не по порядку: в невисокосном году нет 29 февраля, берём 28-е.
  const index = new Map((d.time ?? []).map((t, i) => [forecast ? t : t.slice(5), i]));
  const tripDays = [];
  for (let day = dateFrom; day <= last; day = plus(day, 1)) tripDays.push(day);
  const days = tripDays
    .map((date) => [date, index.get(forecast ? date : date.slice(5)) ?? (date.slice(5) === "02-29" ? index.get("02-28") : undefined)])
    .filter(([, i]) => i !== undefined)
    .map(([date, i]) => ({ date, minC: at("temperature_2m_min", i), maxC: at("temperature_2m_max", i), rainMm: at("precipitation_sum", i, 1), windKmh: at("wind_speed_10m_max", i) }));
  if (days.length === 0) return { problem: "Open-Meteo: пустой ответ", say: "Погоду на эти даты узнать не удалось." };
  const basis = forecast ? "прогноз" : years === 1 ? "в прошлом году в эти дни" : `в эти дни ${back(dateFrom).slice(0, 4)} года`;
  return { basis, days, sourceUrl: "https://open-meteo.com/", checkedAt: new Date().toISOString() };
}

/**
 * points — [{ lat, lon }]; dateFrom..dateTo — даты YYYY-MM-DD, общие для всех точек; only — "air" или "sea", если нужно одно
 * поле (море по сотне кандидатов, воздух — по пятёрке показанных: лимит Open-Meteo — 600 точек в минуту); today — для тестов.
 * Успех: { results } — по точке { air?, sea? }: air — { maxC, rainyDays, days, basis } или { problem, say };
 * sea — { c, basis } или { problem }; c: число — температура воды, null — моря нет. Неудача целиком: { problem, say }.
 */
export async function weatherFor({ points, dateFrom, dateTo, only } = {}, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const okPoint = (p) => typeof p?.lat === "number" && typeof p?.lon === "number";
  if (!Array.isArray(points) || points.length === 0 || !points.every(okPoint) || !isIsoDate(dateFrom) || (dateTo !== undefined && !isIsoDate(dateTo))) {
    return { problem: "weatherFor: нужны points [{ lat, lon }] и даты YYYY-MM-DD", say: "Погоду не узнать: не заданы место или даты." };
  }
  const w = weatherWindows({ dateFrom, dateTo }, today);
  const ask = (base, daily, win, pts) => meteo(base, { daily, timezone: "auto", start_date: win.start, end_date: win.end }, pts);
  const archiveBasis = `среднее за ${ARCHIVE_YEARS} года на те же даты`;
  const seaBasis = "по прошлому году на те же даты";

  // Точка за точкой: прогноз, если он есть и не пустой, иначе архив — одним запросом на всех, кому не хватило.
  async function field(base, forecastBase, daily, key, archive, basis) {
    const out = points.map(() => null);
    if (w.forecast) {
      const f = await ask(forecastBase, daily, w.forecast, points);
      // Прогноз моря короче прогноза воздуха (≈8 дней): неполный по дням прогноз не берём, точка идёт в архив.
      const days = Math.round((Date.parse(w.forecast.end) - Date.parse(w.forecast.start)) / DAY_MS) + 1;
      if (!f.problem) f.list.forEach((d, i) => !d.problem && valuesInWindow(d, key, w.monthDays).length >= days && (out[i] = { daily: d, basis: "прогноз" }));
    }
    const missing = out.flatMap((o, i) => (o ? [] : [i]));
    if (missing.length > 0) {
      const a = await ask(base, daily, archive, missing.map((i) => points[i]));
      missing.forEach((i, k) => (out[i] = a.problem ? { problem: a.problem } : a.list[k]?.problem ? { problem: a.list[k].problem } : { daily: a.list[k] ?? {}, basis }));
    }
    return out;
  }
  const SEA = "sea_surface_temperature_max";
  const [air, sea] = await Promise.all([
    only === "sea" ? null : field(AIR_ARCHIVE_URL, AIR_FORECAST_URL, "temperature_2m_max,precipitation_sum", "temperature_2m_max", w.archive, archiveBasis),
    only === "air" ? null : field(SEA_URL, SEA_URL, SEA, SEA, w.seaArchive, seaBasis),
  ]);

  const days = Math.round((Date.parse(dateTo ?? dateFrom) - Date.parse(dateFrom)) / DAY_MS) + 1;
  const airOf = (a) => {
    if (a.problem) return { problem: a.problem, say: "Сервис погоды сейчас не ответил." };
    const rain = valuesInWindow(a.daily, "precipitation_sum", w.monthDays);
    const maxC = mean(valuesInWindow(a.daily, "temperature_2m_max", w.monthDays));
    return { maxC, rainyDays: rain.length === 0 ? null : Math.round((rain.filter((mm) => mm >= RAINY_MM).length / rain.length) * days), days, basis: a.basis };
  };
  const results = points.map((_, i) => ({
    ...(air ? { air: airOf(air[i]) } : {}),
    ...(sea ? { sea: sea[i].problem ? { problem: sea[i].problem } : { c: mean(valuesInWindow(sea[i].daily, SEA, w.monthDays)), basis: sea[i].basis } } : {}),
  }));
  const failed = (r) => (r.air ? r.air.problem : true) && (r.sea ? r.sea.problem : true);
  if (results.every(failed)) return { problem: (air ?? sea)[0].problem, say: "Сервис погоды сейчас не ответил." };
  return { results, sourceUrl: "https://open-meteo.com/", checkedAt: new Date().toISOString() };
}

// Курс валюты к рублю по правилу С6: ЦБ РФ на сегодня плюс 3% за конвертацию. Источник — официальный XML ЦБ
// (проверено 2026-10-27: USD 80,4909 ₽, есть RSD, UZS, KZT; кодировка windows-1251, ключ не нужен). Курс за день кэшируем.
const CBR_URL = "https://www.cbr.ru/scripts/XML_daily.asp";
const CBR_MARKUP = 1.03;
let cbrDay = null;
export async function rateToRub(currency, { fetchImpl = fetch, today = new Date().toISOString().slice(0, 10) } = {}) {
  const code = String(currency ?? "").trim().toUpperCase();
  if (code === "RUB") return { rate: 1, cbr: 1, code };
  if (!/^[A-Z]{3}$/.test(code)) return { problem: `валюта «${currency}» — нужен трёхбуквенный код (USD, EUR)`, say: "Не понял валюту бюджета." };
  if (cbrDay?.day !== today) {
    try {
      const res = await fetchImpl(CBR_URL, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return { problem: `ЦБ ответил ${res.status}`, say: "Курс ЦБ сейчас недоступен — повтори позже." };
      const xml = new TextDecoder("windows-1251").decode(await res.arrayBuffer());
      const rates = new Map();
      for (const [, c, nominal, value] of xml.matchAll(/<CharCode>([A-Z]{3})<\/CharCode><Nominal>(\d+)<\/Nominal><Name>[^<]*<\/Name><Value>([\d,]+)<\/Value>/g)) {
        rates.set(c, Number(value.replace(",", ".")) / Number(nominal));
      }
      cbrDay = { day: today, date: xml.match(/ValCurs Date="([\d.]+)"/)?.[1] ?? null, rates };
    } catch (e) {
      return { problem: `ЦБ: ${String(e.message).split("\n")[0]}`, say: "Курс ЦБ сейчас недоступен — повтори позже." };
    }
  }
  const cbr = cbrDay.rates.get(code);
  if (!cbr) return { problem: `у ЦБ нет курса ${code}`, say: `Курса ${code} у ЦБ нет — назови бюджет в рублях, долларах или евро.` };
  return { rate: cbr * CBR_MARKUP, cbr, code, date: cbrDay.date, sourceUrl: CBR_URL };
}
