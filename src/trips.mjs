// Задачи поверх живых источников: перебор вариантов делает код, модель выбирает и объясняет.
// Решения автора 2026-10-25: «писать тулы для ИИ под разные задачи», «я бы всё поменял на тулы» — у модели
// универсальный plan_trip и частичные find_tickets и find_lodging; варианты — самый дешёвый и самый быстрый;
// эталоны в поиске не участвуют (снимок подставляется вместо источников только в тестах).
import { readFileSync } from "node:fs";
import { DAY_MS, dailyWeather, isIsoDate, PLACE_GOALS, placesForGoal, rateToRub, routeCost, weatherFor } from "./sources.mjs";
import * as demo from "./demo.mjs";
import { remoteSources } from "./remote.mjs";

// Группа (rank) решает только порядок: у синих по Passport Index стран бывает нужна электронная виза — это не «без визы».
const noVisa = (v) => v.status === "visa free" || v.status === "visa on arrival";
// Решение автора 2026-10-27: даты для человека — дд.мм.гггг, а не 2026-11-10.
const dmy = (iso) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
const ISO_DAY = { test: (v) => isIsoDate(v) }; // строгая: 2026-02-31 — не дата (ревью Codex 2026-10-26)
const MAX_WINDOW_DAYS = 4;
const addDays = (day, n) => new Date(Date.parse(day) + n * DAY_MS).toISOString().slice(0, 10);
const rub = (o) => (o?.price?.currency === "RUB" && Number.isFinite(o.price.amount) ? o.price.amount : null);
const minutes = (o) => Math.round((Date.parse(o.arriveAt) - Date.parse(o.departAt)) / 60_000);
const inWindow = (iso, notBefore, notAfter) =>
  (!notBefore || Date.parse(iso) >= Date.parse(notBefore)) && (!notAfter || Date.parse(iso) <= Date.parse(notAfter));

// Режим данных (решение автора 2026-10-26): demo — база Большого Сочи без ключей и чтения страниц, по умолчанию;
// live — отдельный сервис services/live со всеми живыми источниками. Чего у демо нет (поезда Китая и Европы, билеты
// туда-обратно, визы), того нет и в наборе — задачи ниже такие источники пропускают.
export const DATA_MODE = process.env.DATA_MODE === "live" ? "live" : "demo";
export const SOURCES = {
  ...(DATA_MODE === "live" ? remoteSources(process.env.LIVE_SERVICE_URL || undefined) : demo),
  placesForGoal, weatherFor, dailyWeather, rateToRub,
  // «Сегодня» — зависимостью: тесты с подставными источниками живут на фиксированных датах и проверку прошлого не проходят.
  today: () => new Date().toISOString().slice(0, 10),
};

// Откуда и куда едет такси: аэропорт — по коду из справочника; вокзал и автовокзал — центр города с пометкой,
// координат станций у Расписаний нет (проверено 2026-10-25).
async function pointOf(deps, leg, city, side) {
  const code = side === "arrive" ? leg.arrivalAirport : leg.departureAirport;
  if (leg.transport === "plane" && code) {
    const point = await deps.airportCoordinates(code);
    if (point) return { point, label: `аэропорт ${code}`, key: code };
  }
  const c = await deps.findCity(city);
  if (typeof c?.coordinates?.lat !== "number") return null;
  return { point: [c.coordinates.lon, c.coordinates.lat], label: leg.transport === "plane" ? "аэропорт" : "вокзал", key: "center", approx: true };
}

// Багаж (С9): по умолчанию хватает ручной клади; «с багажом» — только тарифы, где он включён.
// У поездов поля нет — багаж они не ограничивают.
function baggageOk(o, baggage) {
  const covers = o.priceCovers?.baggage;
  if (!covers) return true;
  if (/без ручной клади/i.test(covers)) return false;
  return baggage !== "checked" || /и багаж/i.test(covers);
}

// Вид транспорта — жёсткое условие запроса (О1): «самый дешёвый, но только самолётом» не должен получить поезд.
const modeOk = (o, transport) => !Array.isArray(transport) || transport.length === 0 || transport.includes(o.transport);

// Дорога на день: поезда и автобусы из Расписаний (цены поездов — со страницы) и авиабилеты из кэша.
// Без цены вариант в сумму не сложить — такие идут отдельным списком. Одинаковые поиски не повторяем.
function legFinder(deps) {
  const memo = new Map();
  return (q) => {
    const key = `${q.from}|${q.to}|${q.date}|${q.component}`;
    if (!memo.has(key)) {
      memo.set(
        key,
        // Поезда Китая — trip.com (у Расписаний их нет); не Китай — источник сразу отвечает пустым списком.
        // Поезда Европы — trip.com: самый дешёвый поезд дня с ценой на дату (Германия, Испания, Великобритания).
        Promise.all([deps.liveSchedule(q), deps.liveFlights(q), deps.liveChinaTrains?.(q) ?? { offers: [] }, deps.liveEuropeTrains?.(q) ?? { offers: [] }]).then(([ground, air, china, europe]) => ({
          priced: [...(ground.offers ?? []), ...(air.offers ?? []), ...(china.offers ?? []), ...(europe.offers ?? [])].filter((o) => rub(o) !== null).sort((a, b) => rub(a) - rub(b)),
          unpriced: (ground.offers ?? []).filter((o) => rub(o) === null),
          // Сбой источника — не «рейсов нет»: причина доходит до «Проверено и отсеяно» (ревью 2026-10-26).
          // «Маршрута нет» (notFound) — не сбой; у каждого источника — свои виды транспорта (Расписания — все).
          failed: [[ground, null], [air, ["plane"]], [china, ["train"]], [europe, ["train"]]]
            .filter(([r]) => r?.problem && !r.notFound)
            .map(([r, modes]) => ({ say: r.say ?? r.problem, modes })),
        })),
      );
    }
    return memo.get(key);
  };
}

function checkPlace(p, today = null) {
  if (typeof p.from !== "string" || !p.from.trim()) return { problem: "from — нужен город отправления", say: "Не понял, откуда ехать." };
  if (!p.to && p.abroadOnly !== true) return { problem: "нужен to или abroadOnly", say: "Не понял, куда ехать." };
  const dateTo = p.dateTo ?? p.dateFrom;
  if (!ISO_DAY.test(p.dateFrom ?? "") || !ISO_DAY.test(dateTo ?? "") || dateTo < p.dateFrom) {
    return { problem: "dateFrom/dateTo — даты YYYY-MM-DD, dateTo не раньше dateFrom", say: "Не понял даты выезда." };
  }
  // Прошедшая дата — почти всегда не тот год: «на новогодние» в октябре модель отправила в январь прошедшего года и ходила
  // по кругу без цен (метрики 2026-10-26). Подсказываем ближайший такой день, а не молча ищем в прошлом.
  if (today && dateTo >= today && p.returnDate && p.returnDate < today) {
    return { problem: `returnDate ${p.returnDate} уже прошла`, say: `Дата возвращения ${p.returnDate} уже прошла, а выезд — нет: уточни дату возвращения.` };
  }
  if (today && dateTo < today) {
    let next = p.dateFrom;
    while (next < today) next = `${Number(next.slice(0, 4)) + 1}${next.slice(4)}`;
    return { problem: `dateFrom ${p.dateFrom} уже прошла`, say: `Дата ${p.dateFrom} уже прошла — если имелись в виду ближайшие, это ${next}; поправь год во всех датах и повтори.` };
  }
  return null;
}

async function destinations(p, deps) {
  // Города нет у источника — причиной сразу, а не «дороги нет»: в демо-режиме агент так узнаёт, что база — только Сочи.
  for (const name of [p.from, p.to]) {
    const c = name && deps.findCity ? await deps.findCity(name) : null;
    if (c?.notFound) return { problem: c.problem, say: c.say ?? `Не нашёл город «${name}».` };
  }
  if (p.to) return { cities: [{ name: p.to }] };
  return deps.nearestForeignCities(p.from, 6);
}

function windowDays(p) {
  const days = [];
  for (let d = p.dateFrom; d <= (p.dateTo ?? p.dateFrom) && days.length < MAX_WINDOW_DAYS; d = addDays(d, 1)) days.push(d);
  return days;
}

// Ночи на месте по фактическому маршруту (С8): ночь в пути — не ночь жилья; прилёт до 06:00 — ночь накануне;
// в 06:xx по умолчанию не нужна, но решает пользователь (nightBefore).
function stayFor(out, back, nightBefore, city = "городе назначения") {
  const arriveDay = out.arriveAt.slice(0, 10);
  const hour = Number(out.arriveAt.slice(11, 13));
  const eve = hour < 6 ? nightBefore !== false : hour === 6 ? nightBefore === true : false;
  const firstNight = eve ? addDays(arriveDay, -1) : arriveDay;
  const nights = Math.max(0, Math.round((Date.parse(back.departAt.slice(0, 10)) - Date.parse(firstNight)) / DAY_MS));
  const ask =
    hour === 6 && nightBefore === undefined
      ? // Модель 2026-10-26 спросила про «ночь в Москве перед выездом» — где эта ночь, говорим прямо.
        `прибытие в ${city} ${arriveDay} в ${out.arriveAt.slice(11, 16)} — спроси пользователя, бронировать ли жильё в ${city} ` +
        `с вечера накануне, чтобы заселиться сразу по приезде (иначе заселение обычно с 14:00), и повтори с nightBefore`
      : null;
  return { firstNight, nights, ask };
}

// План по дням — места под цель из OpenStreetMap. Пляж — от жилья (важна близость к морю), история и скалы — от центра
// города: в Казани от отеля в 4 км в «историю» попали стелы района, а не Кремль (2026-10-25). Скалы бывают за городом.
async function dayPlanFor(deps, v, goal) {
  let center = goal === "beach" ? v.lodging?.coordinates ?? null : null;
  if (!center) {
    const c = await deps.findCity(v.city);
    if (typeof c?.coordinates?.lat === "number") center = [c.coordinates.lon, c.coordinates.lat];
  }
  if (!center) return null;
  const r = await deps.placesForGoal({ center, goal, radiusM: goal === "climbing" ? 30_000 : 10_000, limit: 5 });
  if (r.problem || !r.places?.length) return null;
  return {
    id: `live_plan_${goal}_${center.map((x) => x.toFixed(3)).join("_")}`,
    component: "day_plan",
    title: `Под цель поездки рядом: ${r.places.map((pl) => `${pl.name} (${(pl.distanceM / 1000).toFixed(1).replace(".", ",")} км)`).join(", ")}`,
    sourceUrl: r.sourceUrl ?? r.places[0].sourceUrl ?? null,
    checkedAt: r.checkedAt ?? null,
    note: r.note ?? "Места из OpenStreetMap; платные входы и занятия в сумму не входят (С1)",
    live: true,
  };
}

/**
 * Поездка туда и обратно под ключ. Параметры повторяют условия эталонов:
 * from; to или abroadOnly; окно выезда dateFrom..dateTo (до 4 дней); stayNights или returnDate; guests — взрослых;
 * children и childrenAges — дети и их возраст; withPets, freeCancellation, breakfast — условия жилья;
 * baggage "hand" | "checked"; privateRoomOnly; лимиты maxLodgingPerNightRub, maxTransportRub (на всех), maxTotalRub;
 * окна arriveNotBefore/arriveNotAfter и returnDepartNotBefore/returnDepartNotAfter; nightBefore; goal; priority.
 * Успех: { variants: [{ label, city, totalRub, travelMinutes, nights, out, back, lodging, dayPlan, notes }], checked, days }.
 * Нужен ответ пользователя: { ask, problem }. Неудача: { problem, say }.
 */
// Билеты на всех: кэш и Расписания дают цену одного места, и до 2026-10-26 сумма поездки на двоих считала один билет.
// Детский тариф источники не показывают — считаем как взрослый, это верхняя граница; так и пишем.
// Ссылка Aviasales на поиск с составом: /search/MOW2111KZN2311 + «взрослые, дети 2–11, младенцы до 2» цифрами
// (проверено 2026-10-26: …KZN2311211 открывает поиск на 4 чел.). Решение автора 2026-10-26: детской цены в источниках нет —
// считаем как взрослых, но ссылка показывает точную цену на ваш состав.
export function aviasalesForParty(url, adults, ages) {
  const m = String(url ?? "").match(/^(https:\/\/www\.aviasales\.ru\/search\/[A-Z]{3}\d{4}[A-Z]{3})(\d+)(.*)$/);
  if (!m) return null;
  const dates = m[2].length >= 5 ? m[2].slice(0, 4) : ""; // у туда-обратно перед составом — дата возвращения
  const infants = ages.filter((a) => a < 2).length;
  const kids = ages.filter((a) => a >= 2 && a < 12).length;
  const grown = adults + ages.filter((a) => a >= 12).length;
  return `${m[1]}${dates}${grown}${kids}${infants}${m[3]}`;
}

function forTravelers(o, n, children, ages = [], adults = n - children) {
  if (n === 1) return o;
  const party = aviasalesForParty(o.sourceUrl, adults, ages);
  const note = party
    ? `; ссылка — поиск на ваш состав, сумма = цена места × ${n}` +
      (children > 0 ? "; детский тариф источник не показывает — посчитан как взрослый, точную цену покажет ссылка" : "")
    : // Ссылка источника — поиск на одного пассажира: так и пишем, сумму не прячем.
      `; ссылка — поиск на одного пассажира, сумма = цена места × ${n}` +
      (children > 0 ? "; детский тариф источник не показывает — посчитан как взрослый, у перевозчика может быть дешевле" : "");
  return {
    ...o,
    id: `${o.id}_x${n}`,
    title: `${o.title} — ${n} чел.`,
    price: rub(o) === null ? o.price : { ...o.price, amount: o.price.amount * n }, // без цены — так и остаётся без цены
    priceCovers: { ...o.priceCovers, travelers: n },
    ...(party ? { sourceUrl: party } : {}),
    note: `${o.note ?? `Цена за одно место × ${n}`}${note}`,
  };
}

// Объяснение выбора (ТЗ О4): почему подходит, чем пожертвовали, какие риски — из данных варианта, а не из головы модели.
const hourOf = (iso) => Number(iso?.slice(11, 13));
const rubOf = (o) => (o?.price?.currency === "RUB" ? o.price.amount : 0);
const daysOld = (day, now) => (day ? Math.floor((now - Date.parse(day)) / DAY_MS) : null);
export function explainVariant(v, other, { p = {}, checkedCount = 1, now = Date.now() } = {}) {
  const why = [];
  const sacrifices = [];
  const risks = [];
  const rubDiff = other ? Math.round(Math.abs(v.totalRub - other.totalRub)) : 0;
  const minDiff = other ? Math.abs(v.travelMinutes - other.travelMinutes) : 0;
  // У одного из вариантов часть без цены (автобус до курорта) — разница только по известным ценам (ревью Codex).
  const partial = [v, other].some((x) => x && [...legsOf(x.out), ...legsOf(x.back)].some((o) => o?.price === null));
  const known = partial ? " по известным ценам" : "";
  if (v.label.includes("дешёвый")) why.push(`самый дешёвый из ${checkedCount} проверенных вариантов с жильём`);
  if (v.label.includes("быстрый")) why.push(`самый быстрый: в дороге ${hoursOf(v.travelMinutes)} туда и обратно`);
  if (other && v.totalRub < other.totalRub) why.push(`дешевле другого варианта на ${rubDiff} ₽${known}`), sacrifices.push(`дольше в дороге на ${hoursOf(minDiff)}`);
  if (other && v.travelMinutes < other.travelMinutes) why.push(`быстрее другого варианта на ${hoursOf(minDiff)}`), sacrifices.push(`дороже на ${rubDiff} ₽${known}`);
  const asked = [p.breakfast && v.lodging?.breakfast && "с завтраком", p.freeCancellation && v.lodging?.freeCancelBefore && "с бесплатной отменой", p.withPets && v.lodging?.petsAllowed && "можно с животными"].filter(Boolean);
  if (asked.length > 0) why.push(`жильё ${asked.join(", ")}, как просили`);

  const l = v.lodging;
  if (l && l.privateRoom === false) sacrifices.push("кровать в общем номере, а не отдельный номер");
  // Удалённость от центра сама по себе не жертва: считаем от цели поездки (search-rules.md, ревью 2026-10-26).
  for (const leg of [v.out, v.back]) if (/только ручная кладь/.test(leg?.priceCovers?.baggage ?? "")) sacrifices.push(`${leg === v.out ? "туда" : "обратно"} только ручная кладь, багаж — за доплату`);

  // Риски заселения — по датам брони: при прилёте до 06:00 жильё уже взято с вечера накануне (С8), без жилья нечего и
  // предупреждать (ревью 2026-10-26).
  const arrive = hourOf(v.out?.arriveAt);
  const bookedEve = l?.priceCovers?.checkIn && v.out?.arriveAt && l.priceCovers.checkIn < v.out.arriveAt.slice(0, 10);
  if (l && arrive < 6) {
    if (bookedEve) why.push(`жильё с вечера накануне — при прилёте в ${v.out.arriveAt.slice(11, 16)} заселитесь сразу`);
    else risks.push(`прилёт ночью, в ${v.out.arriveAt.slice(11, 16)} — до заселения несколько часов`);
  } else if (l && arrive >= 22) risks.push(`прибытие поздно, в ${v.out.arriveAt.slice(11, 16)} — предупредите жильё о позднем заезде`);
  if (hourOf(v.back?.departAt) < 6) risks.push(`выезд обратно рано, в ${v.back.departAt.slice(11, 16)}`);
  if (l && l.freeCancelBefore === null) risks.push("жильё без бесплатной отмены — при смене планов деньги могут не вернуть");
  const stale = [v.out, v.back].map((o) => daysOld(o?.checkedAt?.slice(0, 10), now)).filter((d) => d !== null && d >= 2);
  if (stale.length > 0) risks.push(`цена билетов из кэша ${Math.max(...stale)} дн. назад — может измениться`);
  const allLegs = [...legsOf(v.out), ...legsOf(v.back)];
  // price: null — так Расписания отдают автобус без цены (часть стыковки до курорта).
  const bare = allLegs.filter((o) => o?.price === null);
  if (bare.length > 0) risks.push(`${bare.map((o) => String(o.title ?? "часть дороги").split(/[;,]/)[0]).join(", ")} — цену источник не даёт, в итог не входит: уточните у перевозчика`);
  if (allLegs.some((o) => /^Примерная цена Tutu/.test(o?.note ?? ""))) risks.push("цена поезда примерная — «от» по Tutu без привязки к дате, точная — по ссылке");
  if (allLegs.some((o) => /^Поезд и цена — как сегодня/.test(o?.note ?? ""))) risks.push("поезд по Китаю — время и цена как сегодня по trip.com, расписание на вашу дату проверьте по ссылке");
  // Стыковка через узлы (П1): доезд в сумме — это «почему»; отдельные билеты — риск.
  const via = [...new Set([...(v.out?.via ?? []), ...(v.back?.via ?? [])])];
  if (via.length > 0) {
    why.push(`стыковка ${viaText(via)} — доезд до узлов и от них ${bare.length > 0 ? "в сумме, кроме частей без цены (см. риски)" : "уже в сумме"}`);
    risks.push("билеты стыковки отдельные: опоздание на следующую часть перевозчик не покрывает — запас на пересадку смотрите в каждой части");
  }
  if (v.visa?.text) {
    const longer = noVisa(v.visa) && v.visa.days && v.nights + 1 > v.visa.days;
    if (noVisa(v.visa) && !longer) why.push(`виза: ${v.visa.text}`);
    else risks.push(`виза: ${v.visa.text}${longer ? " — а поездка дольше" : ""}`);
  }
  // Обратный в разы дороже — чаще всего в кэше на этот день только дорогой рейс (Telegram 2026-10-26: 9,5 тыс. туда и 53 тыс.
  // обратно). Не прячем, а подсказываем, что двигать.
  if (!v.back?.bundledWith && rubOf(v.back) > 3 * rubOf(v.out) && rubOf(v.out) > 0) {
    risks.push(`обратный билет в ${Math.round(rubOf(v.back) / rubOf(v.out))} раз дороже — на эту дату дешёвых рейсов в кэше нет, сдвиг возвращения на день-два может сильно удешевить`);
  }
  if (!v.localTransport && l) risks.push("доезд до жилья не посчитан — его нет в сумме");
  return { why, sacrifices, risks };
}

// Части поездки с разным жильём (просьба автора 2026-10-26: «у моря — крутой отель всё включено, когда гуляем — дешёвый»).
// resort — 5 звёзд, до пляжа 500 м, бассейн, «всё включено» по тарифу; resort-any — то же без «всё включено»; budget — дешевле.
const STAY_STYLES = {
  resort: { stars: 5, beachDistance: 500, pool: true, allInclusive: true },
  "resort-any": { stars: 5, beachDistance: 500, pool: true },
  budget: {},
};
/** Ночи по частям подряд от первой ночи; сумма частей подгоняется к ночам поездки последней частью. */
export function segmentsOf(stays, nights, city, firstNight) {
  if (!Array.isArray(stays) || stays.length === 0) return [{ city, nights, checkIn: firstNight, style: null }];
  const out = [];
  let used = 0;
  for (const [i, s] of stays.entries()) {
    const last = i === stays.length - 1;
    const n = last ? nights - used : Math.min(Math.max(1, Number(s?.nights) || 1), nights - used - (stays.length - 1 - i));
    if (n < 1) break;
    out.push({ city: typeof s?.city === "string" && s.city.trim() ? s.city.trim() : city, nights: n, checkIn: addDays(firstNight, used), style: STAY_STYLES[s?.style] ? s.style : null });
    used += n;
  }
  return out;
}

// ---- Стыковки через соседние узлы (правило П1; next-steps, задача 4 — решение автора 2026-10-27: обязательно) ----
// Поездка автора: Екатеринбург → Ханчжоу прямым ≈ 65 тыс. ₽, а поездом до Казани, рейсом в Шанхай и поездом в Ханчжоу —
// ≈ 48 тыс. ₽. Узлы вылета — крупные аэропорты России недалеко от города пользователя; узлы прилёта — города с аэропортом
// рядом с целью (справочник, airportCitiesNear). Сначала — дешёвые запросы кэша билетов по всем парам узлов; наземный
// доезд (Расписания, поезда Китая и Европы — заходы браузера и лимит ключа) — только к двум самым дешёвым рейсам.
// Вариант с узлом — такая же пара «туда — обратно», как прямая: самым дешёвым или самым быстрым он станет, только если
// окажется таким (С2, С3), а доезд до узлов — в сумме (С1).
// ponytail: узлы вылета — список вручную, по прямой до HUB_KM; добавлять города по мере надобности.
const HUBS = {
  Москва: [55.76, 37.62], "Санкт-Петербург": [59.94, 30.31], Казань: [55.79, 49.12], Екатеринбург: [56.84, 60.6],
  Новосибирск: [55.03, 82.92], Самара: [53.2, 50.15], Уфа: [54.74, 55.97], Тюмень: [57.15, 65.53], Пермь: [58.01, 56.25],
  "Нижний Новгород": [56.33, 44.0], Челябинск: [55.16, 61.4], "Ростов-на-Дону": [47.23, 39.72], Краснодар: [45.04, 38.98],
  Сочи: [43.6, 39.73], "Минеральные Воды": [44.21, 43.14], Красноярск: [56.01, 92.87], Иркутск: [52.29, 104.28],
  Владивосток: [43.12, 131.89], Хабаровск: [48.48, 135.08], Калининград: [54.71, 20.51], Омск: [54.99, 73.37],
};
const HUB_KM = 1500;
const HUB_LIMIT = 6;
const ARRIVAL_KM = 300;
const ARRIVAL_LIMIT = 6;
// Запас на пересадку — от доезда и паспортного контроля (решение автора 2026-10-27): после международного прилёта — час
// на паспортный контроль, дальше — дорога от аэропорта до города по OSRM. До рейса — дорога до аэропорта и 3 ч на
// регистрацию и досмотр на любой рейс (решение автора 2026-10-27). После внутреннего прилёта — 30 мин на выход и багаж
// (умолчание). Ждать в узле — не дольше суток.
const CHECK_IN_MIN = { domestic: 180, international: 180 };
const AFTER_LANDING_MIN = { domestic: 30, international: 60 };
const TRANSFER_FALLBACK_MIN = 60;
const MAX_WAIT_MIN = 24 * 60;

const sameCity = (a, b) => String(a ?? "").trim().toLowerCase().replace(/ё/g, "е") === String(b ?? "").trim().toLowerCase().replace(/ё/g, "е");
const kmBetween = (a, b) => {
  const r = (x) => (x * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lon - a.lon) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};

// Названия городов не склоняем («через Самара») — ставим их приложением к «узел», «узлы».
export const viaText = (via) => (via.length > 1 ? `через узлы ${via.slice(0, -1).join(", ")} и ${via.at(-1)}` : `через узел ${via[0]}`);

/** Части дороги в одну сторону: у стыковки — каждая нога, у прямой — она сама. */
export const legsOf = (o) => (Array.isArray(o?.legs) ? o.legs : o ? [o] : []);

// Цепочка ног — одно предложение для суммы, времени и проверок; в карточке и заказе — каждая нога отдельно, со своей ссылкой.
export function chainOffer(legs, component, via) {
  if (legs.length === 1) return legs[0];
  const flight = legs.find((l) => l.transport === "plane") ?? legs[0];
  const waits = legs.slice(1).map((l, i) => hoursOf(Math.round((Date.parse(l.departAt) - Date.parse(legs[i].arriveAt)) / 60_000)));
  return {
    id: legs.map((l) => l.id).join("+"),
    component,
    title: `${viaText(via)}: ${legs.map((l) => l.title.split(";")[0]).join(" → затем ")}`,
    route: { from: legs[0].route?.from, to: legs.at(-1).route?.to },
    transport: flight.transport,
    departAt: legs[0].departAt,
    arriveAt: legs.at(-1).arriveAt,
    price: { amount: legs.reduce((sum, l) => sum + rub(l), 0), currency: "RUB" },
    priceCovers: { ...flight.priceCovers },
    sourceUrl: flight.sourceUrl,
    checkedAt: legs.map((l) => l.checkedAt).filter(Boolean).sort()[0] ?? null,
    note: `Стыковка ${viaText(via)}, билеты отдельные: опоздание на следующую часть перевозчик не покрывает; запас на пересадку — ${waits.join(", ")}`,
    via,
    legs,
    live: legs.every((l) => l.live),
    ...(legs.some((l) => l.demo) ? { demo: true } : {}),
  };
}

// Самая дешёвая наземная нога в окне: к рейсу — прибыть в [from, to], от рейса — отправиться в [from, to] (мс).
// С ценой нет, а по расписанию есть (автобус Новокузнецк → Шерегеш: Расписания цену не дают) — берём ближайший к рейсу
// без цены: в итог он не входит, это сказано в рисках (решение автора 2026-10-28). Иначе курорт за 160 км не собрать.
// Только если разрешил вызывающий (bare): условия — в chainVia.
async function bridge(legs, q, dates, p, { arrive, depart, bare: allowBare = false }) {
  const found = [];
  const bare = [];
  const fits = (o) =>
    o.transport !== "plane" &&
    modeOk(o, p.transport) &&
    (!arrive || (Date.parse(o.arriveAt) >= arrive[0] && Date.parse(o.arriveAt) <= arrive[1])) &&
    (!depart || (Date.parse(o.departAt) >= depart[0] && Date.parse(o.departAt) <= depart[1]));
  for (const date of dates) {
    const { priced, unpriced = [] } = await legs({ ...q, date });
    found.push(...priced.filter(fits));
    // Только автобус без цены (решение автора — про автобус); поезд без цены — сбой страницы цен, цена не в рублях — не «без цены».
    bare.push(...unpriced.filter((o) => o.transport === "bus" && o.price === null && fits(o)));
  }
  if (found.length > 0) return found.sort((a, b) => rub(a) - rub(b))[0];
  if (!allowBare) return null;
  // К рейсу — прибыть попозже (меньше ждать в аэропорту), после прилёта — уехать пораньше.
  const near = arrive ? (o) => -Date.parse(o.arriveAt) : (o) => Date.parse(o.departAt);
  return bare.sort((a, b) => near(a) - near(b))[0] ?? null;
}

// Самый дешёвый рейс на каждую пару городов: кэш билетов, без Расписаний; по 8 запросов за раз.
async function hubFlights(deps, cityPairs, date, component, p) {
  const out = [];
  for (let i = 0; i < cityPairs.length; i += 8) {
    const chunk = cityPairs.slice(i, i + 8);
    const got = await Promise.all(chunk.map(([from, to]) => deps.liveFlights({ from, to, date, component })));
    got.forEach((r, j) => {
      const flight = (r?.offers ?? []).filter((o) => rub(o) !== null && baggageOk(o, p.baggage)).sort((a, b) => rub(a) - rub(b))[0];
      if (flight) out.push({ a: chunk[j][0], b: chunk[j][1], flight });
    });
  }
  return out.sort((x, y) => rub(x.flight) - rub(y.flight));
}

/**
 * Пары «туда — обратно», где хотя бы одна сторона — стыковка через узел. direct — уже собранные прямые пары: от них
 * считается, что такое «дешевле». Неудачи — строками в checked.
 */
async function viaHubs(p, deps, { legs, days, party, returnDate, stayNights, noNights, direct, checked }) {
  if (!p.to || !modeOk({ transport: "plane" }, p.transport) || !deps.findCity) return [];
  const home = await deps.findCity(p.from);
  const at = home?.coordinates;
  const dep =
    typeof at?.lat === "number"
      ? Object.entries(HUBS)
          .filter(([name]) => !sameCity(name, p.from) && !sameCity(name, p.to))
          .map(([name, [lat, lon]]) => ({ name, km: kmBetween(at, { lat, lon }) }))
          .filter((h) => h.km <= HUB_KM)
          .sort((x, y) => x.km - y.km)
          .slice(0, HUB_LIMIT)
          .map((h) => h.name)
      : [];
  const near = deps.airportCitiesNear ? await deps.airportCitiesNear(p.to, { radiusKm: ARRIVAL_KM, limit: ARRIVAL_LIMIT }) : null;
  const arr = (near?.cities ?? []).map((c) => c.name).filter((n) => !sameCity(n, p.from) && !dep.some((d) => sameCity(d, n)));
  if (dep.length === 0 && arr.length === 0) return [];

  // Прямая дорога в одну сторону: у билетов туда-обратно одним заказом — половина пары.
  const side = (c, s) => (c.back.bundledWith ? (rub(c.out) + rub(c.back)) / 2 : rub(c[s]));
  const base = (s) => Math.min(Infinity, ...direct.map((c) => side(c, s)));
  const hours = (iso, h) => Date.parse(iso) + h * 60_000;
  // Страна и центр города — один раз на город; доезд центр ↔ аэропорт — один раз на пару (OSRM).
  const cityInfo = new Map([[p.from, Promise.resolve(home)]]);
  const info = (name) => (cityInfo.has(name) ? cityInfo.get(name) : cityInfo.set(name, deps.findCity(name)).get(name));
  const transfers = new Map();
  // toAirport: до рейса — центр → аэропорт, после прилёта — аэропорт → центр (односторонние улицы; ревью Codex 2026-10-27).
  const transfer = (city, code, toAirport) => {
    const key = `${city}|${code}|${toAirport}`;
    if (!transfers.has(key)) {
      transfers.set(key, (async () => {
        const [c, airport] = await Promise.all([info(city), code && deps.airportCoordinates ? deps.airportCoordinates(code) : null]);
        const center = typeof c?.coordinates?.lat === "number" ? [c.coordinates.lon, c.coordinates.lat] : null;
        if (!center || !Array.isArray(airport)) return TRANSFER_FALLBACK_MIN;
        const r = await (deps.routeCost ?? routeCost)({ from: toAirport ? center : airport, to: toAirport ? airport : center, tariff: { base: 0, includedKm: 0, includedMin: 0, perKm: 0, perMin: 0 } });
        return Number.isFinite(r?.minutes) ? Math.round(r.minutes) : TRANSFER_FALLBACK_MIN;
      })());
    }
    return transfers.get(key);
  };
  // Международный — города рейса в разных странах; страна неизвестна — считаем международным: запас больше, а не меньше.
  const international = async (a, b) => {
    const [x, y] = await Promise.all([info(a), info(b)]);
    return !x?.countryCode || !y?.countryCode || x.countryCode !== y.countryCode;
  };
  // Цепочка start → [a] → рейс a → b → [end]: наземный доезд до узла вылета и от узла прилёта.
  const chainVia = async (start, end, a, b, flight, component) => {
    const fDay = flight.departAt.slice(0, 10);
    const aDay = flight.arriveAt.slice(0, 10);
    // Часть без цены (автобус до курорта) — только без жёсткого бюджета (неизвестная цена его не проходит, С-бюджет) и когда
    // прямой дороги с ценой в эту сторону в этот день нет: иначе цепочка без части цены выглядела бы дешевле (ревью Codex).
    const bare =
      p.maxTransportRub === undefined &&
      p.maxTotalRub === undefined &&
      // Даты — вылета и прилёта: рейс через ночь, прямая с ценой могла быть на день прилёта (ревью Codex).
      !(await Promise.all([...new Set([fDay, aDay])].map((date) => legs({ from: start, to: end, date, component })))).flatMap((r) => r.priced).some(
        (o) =>
          modeOk(o, p.transport) &&
          baggageOk(o, p.baggage) &&
          (component === "transport_out" ? inWindow(o.arriveAt, p.arriveNotBefore, p.arriveNotAfter) : inWindow(o.departAt, p.returnDepartNotBefore, p.returnDepartNotAfter)),
      );
    const kind = (await international(a, b)) ? "international" : "domestic";
    const before = sameCity(a, start) ? 0 : CHECK_IN_MIN[kind] + (await transfer(a, flight.departureAirport, true));
    const pre = sameCity(a, start)
      ? null
      : await bridge(legs, { from: start, to: a, component }, [addDays(fDay, -1), fDay], p, { arrive: [hours(flight.departAt, -MAX_WAIT_MIN), hours(flight.departAt, -before)], bare });
    if (!sameCity(a, start) && !pre) return { why: `${start} → ${a}: наземного доезда к рейсу ${flight.departAt.slice(11, 16)} ${dmy(fDay)} с ценой нет` };
    // После прилёта — только если доезд к рейсу нашёлся: иначе OSRM спрашивать незачем.
    const after = sameCity(b, end) ? 0 : AFTER_LANDING_MIN[kind] + (await transfer(b, flight.arrivalAirport, false));
    const post = sameCity(b, end)
      ? null
      : await bridge(legs, { from: b, to: end, component }, [aDay, addDays(aDay, 1)], p, { depart: [hours(flight.arriveAt, after), hours(flight.arriveAt, MAX_WAIT_MIN)], bare });
    if (!sameCity(b, end) && !post) return { why: `${b} → ${end}: наземной дороги после прилёта ${flight.arriveAt.slice(11, 16)} ${dmy(aDay)} с ценой нет` };
    const via = [pre && a, post && b].filter(Boolean);
    const offer = chainOffer([pre, flight, post].filter(Boolean).map(party), component, via);
    const why = [
      pre && `к рейсу заложено ${hoursOf(before)}: дорога до аэропорта и ${hoursOf(CHECK_IN_MIN[kind])} на регистрацию и досмотр`,
      post && `после прилёта — ${hoursOf(after)}: ${kind === "international" ? "час на паспортный контроль" : `${hoursOf(AFTER_LANDING_MIN[kind])} на выход и багаж`} и дорога до вокзала`,
    ].filter(Boolean);
    return { offer: { ...offer, note: `${offer.note}; ${why.join("; ")}` } };
  };
  const pairsOf = (froms, tos, skip) => froms.flatMap((x) => tos.map((y) => [x, y])).filter(([x, y]) => !(sameCity(x, skip[0]) && sameCity(y, skip[1])));
  // Две самые дешёвые цепочки в одну сторону на день: сначала рейс дешевле прямой дороги, потом доезд.
  const chains = async (start, end, froms, tos, date, component, limit) => {
    // Рейс дороже прямой дороги — с доездом тем более не дешевле: такие отсекаем до заходов в Расписания (ревью Codex
    // 2026-10-27: порога сверх этого П1 не задаёт).
    const flights = (await hubFlights(deps, pairsOf(froms, tos, [start, end]), date, component, p)).filter((x) => rub(party(x.flight)) < base(component === "transport_out" ? "out" : "back"));
    const got = [];
    let fails = 0;
    // Доезда к рейсу может не быть — пробуем следующий по цене, но не больше вдвое: каждый доезд — Расписания и браузер.
    // ponytail: рейс подороже с дешёвым поездом за этим пределом не соберётся — расширять, если хватит лимита ключа.
    for (const { a, b, flight } of flights.slice(0, limit * 2)) {
      if (got.length >= limit) break;
      const c = await chainVia(start, end, a, b, flight, component);
      if (c.offer) got.push(c.offer);
      // Две строки на сторону хватит: дальше это шум в «Проверено и отсеяно».
      else if (fails++ < 2) checked.push(`${viaText([a, b].filter((x) => !sameCity(x, start) && !sameCity(x, end)))}: рейс ${a} → ${b} за ${Math.round(rub(party(flight)))} ₽ есть, но ${c.why}`);
    }
    return got;
  };

  const outs = [];
  for (const date of days.slice(0, 2)) outs.push(...(await chains(p.from, p.to, [p.from, ...dep], [p.to, ...arr], date, "transport_out", 2)));
  // Поезд к рейсу накануне не должен начинать поездку раньше окна выезда (ревью Codex 2026-10-27).
  const fitOut = outs.filter((o) => o.departAt.slice(0, 10) >= days[0] && !noNights(o) && inWindow(o.arriveAt, p.arriveNotBefore, p.arriveNotAfter));

  // Обратно — прямой дорогой или тоже через узлы; на каждый день возвращения — один поиск.
  const backsOn = new Map();
  const backs = (day) => {
    if (!backsOn.has(day)) {
      backsOn.set(day, (async () => {
        const { priced } = await legs({ from: p.to, to: p.from, date: day, component: "transport_back" });
        const plain = priced.filter((b) => modeOk(b, p.transport) && baggageOk(b, p.baggage)).map(party);
        return [...plain, ...(await chains(p.to, p.from, [p.to, ...arr], [p.from, ...dep], day, "transport_back", 2))];
      })());
    }
    return backsOn.get(day);
  };
  const pick = (out, list, day) => {
    // Обратно — не раньше дня возвращения: поезд к рейсу накануне сократил бы поездку (ревью Codex 2026-10-27).
    const ok = list.filter((b) => b.departAt.slice(0, 10) >= day && Date.parse(b.departAt) > Date.parse(out.arriveAt) && inWindow(b.departAt, p.returnDepartNotBefore, p.returnDepartNotAfter));
    return [...new Set([[...ok].sort((x, y) => rub(x) - rub(y))[0], [...ok].sort((x, y) => minutes(x) - minutes(y))[0]])].filter(Boolean);
  };
  const result = [];
  for (const out of fitOut) {
    const day = returnDate ?? addDays(out.arriveAt.slice(0, 10), stayNights);
    for (const back of pick(out, await backs(day), day)) result.push({ city: p.to, out, back });
  }
  // Прямо туда, обратно через узел: обратного прямого в этот день может не быть или он в разы дороже.
  const plainOut = [...direct].filter((c) => !c.back.bundledWith).sort((x, y) => rub(x.out) - rub(y.out))[0];
  if (plainOut) {
    const day = returnDate ?? addDays(plainOut.out.arriveAt.slice(0, 10), stayNights);
    for (const back of pick(plainOut.out, (await backs(day)).filter((b) => b.legs), day)) result.push({ city: p.to, out: plainOut.out, back });
  }
  return result.filter((c) => p.maxTransportRub === undefined || rub(c.out) + rub(c.back) <= p.maxTransportRub);
}

export async function planTrip(p = {}, deps = SOURCES) {
  const today = await deps.today?.();
  const bad = checkPlace(p, today);
  if (bad) return bad;
  const { from, returnDate, stayNights, guests = 1, childrenAges = [], withPets = false, freeCancellation = false, breakfast = false } = p;
  // Решение автора 2026-10-26: «с ребёнком» — сначала возраст (от него билеты и место в номере), номер — только отдельный.
  if ((p.children ?? 0) > childrenAges.length) {
    return { ask: "Сколько лет ребёнку? От возраста зависят билеты и место в номере.", problem: "children без childrenAges" };
  }
  const travelers = guests + childrenAges.length;
  // Отдельный номер по умолчанию (решение 2026-10-28: на новогодние предлагалась кровать в общем номере на 12 человек);
  // кровать — только если согласились (privateRoomOnly: false, поле lodging: bed_ok). С детьми отдельный требует и liveLodging.
  const privateRoomOnly = p.privateRoomOnly !== false;
  if (returnDate !== undefined ? !ISO_DAY.test(returnDate) || returnDate < p.dateFrom : !Number.isInteger(stayNights) || stayNights < 0 || stayNights > 14) {
    return { problem: "нужен stayNights (целое 0–14) или returnDate (YYYY-MM-DD, не раньше выезда)", say: "Не понял, на сколько поездка." };
  }
  // Окно, начатое в прошлом, — с сегодняшнего дня (до предела окна от него, а не от прошлой даты).
  const days = windowDays(today && p.dateFrom < today ? { ...p, dateFrom: today } : p).filter((d) => !p.returnDate || d <= p.returnDate);
  const noNights = (out) => returnDate !== undefined && returnDate > p.dateFrom && out.arriveAt?.slice(0, 10) >= returnDate;
  const near = await destinations(p, deps);
  if (near.problem) return { problem: near.problem, say: near.say };

  const legs = legFinder(deps);
  const checked = [];
  const pairs = [];
  for (const city of near.cities) {
    const outs = [];
    const noPrice = [];
    const failed = new Set();
    for (const date of days) {
      const { priced, unpriced, failed: down } = await legs({ from, to: city.name, date, component: "transport_out" });
      for (const f of down) if (!f.modes || f.modes.some((m) => modeOk({ transport: m }, p.transport))) failed.add(f.say);
      noPrice.push(...unpriced.filter((o) => modeOk(o, p.transport) && inWindow(o.arriveAt, p.arriveNotBefore, p.arriveNotAfter)));
      outs.push(
        ...priced
          .filter((o) => modeOk(o, p.transport) && baggageOk(o, p.baggage) && inWindow(o.arriveAt, p.arriveNotBefore, p.arriveNotAfter))
          .map((o) => forTravelers(o, travelers, childrenAges.length, childrenAges)),
      );
    }
    if (outs.length === 0) {
      // «Поездов нет» и «цену не снять» — разное: во втором случае поезда есть, и пользователь купит по ссылке (веха 10).
      const noFare = noPrice.find((o) => /снять не удалось/.test(o.note ?? ""));
      const mode = p.transport?.length ? ` (${p.transport.join(", ")})` : "";
      const down = failed.size > 0 ? `; не ответили источники: ${[...failed].join("; ")}` : "";
      checked.push(
        noFare
          ? `${city.name}: рейсы туда${mode} на ${days.join(", ")} есть (${noPrice.length}), но цену снять не удалось — ${noFare.note.match(/\((.+)\)/)?.[1] ?? "источник не ответил"}; расписание и цены: ${noFare.sourceUrl}${down}`
          : `${city.name}: дороги туда с ценой${mode} на ${days.join(", ")} нет${noPrice.length ? `; без цены в источнике — ${noPrice.length}` : ""}${down}`,
      );
      continue;
    }
    // Обратный путь — для двух самых дешёвых вариантов туда и самого быстрого: каждый поиск поездов — заход браузера.
    // С 14 по 16-е — значит с ночёвкой: поезд на 40 часов с приездом 16-го «самым дешёвым» не считаем (демо 2026-10-27:
    // 0 ночей и 75 часов в дороге против 2 ночей самолётом).
    const late = outs.filter((o) => noNights(o));
    if (late.length) checked.push(`${city.name}: ${late.length} вариантов туда приезжают в день возвращения ${returnDate} — ночевать некогда`);
    const stays = outs.filter((o) => !noNights(o));
    if (stays.length === 0) continue;
    const fastestOut = [...stays].sort((a, b) => minutes(a) - minutes(b))[0];
    for (const out of new Set([...[...stays].sort((a, b) => rub(a) - rub(b)).slice(0, 2), fastestOut])) {
      const backDay = returnDate ?? addDays(out.arriveAt.slice(0, 10), stayNights);
      const { priced } = await legs({ from: city.name, to: from, date: backDay, component: "transport_back" });
      const backs = priced
        .filter(
          (b) =>
            Date.parse(b.departAt) > Date.parse(out.arriveAt) &&
            modeOk(b, p.transport) &&
            baggageOk(b, p.baggage) &&
            inWindow(b.departAt, p.returnDepartNotBefore, p.returnDepartNotAfter),
        )
        .map((b) => forTravelers(b, travelers, childrenAges.length, childrenAges));
      if (backs.length === 0) {
        checked.push(`${city.name}: обратно ${backDay} с ценой нет`);
        continue;
      }
      for (const back of new Set([backs[0], [...backs].sort((a, b) => minutes(a) - minutes(b))[0]])) {
        if (p.maxTransportRub !== undefined && rub(out) + rub(back) > p.maxTransportRub) {
          checked.push(`${city.name}: дорога дороже лимита ${p.maxTransportRub} ₽`);
          continue;
        }
        pairs.push({ city: city.name, out, back });
      }
    }
  }

  // Билеты туда-обратно одним заказом — наравне с парами из билетов в одну сторону: у части направлений обратного
  // билета в одну сторону в кэше нет, а туда-обратно есть (Анталья, веб-чат 2026-10-26). Только для самолёта.
  if (deps.liveRoundTrips && modeOk({ transport: "plane" }, p.transport)) {
    for (const city of near.cities) {
      let found = 0;
      for (const date of days) {
        // Ночи — от прибытия, как у билетов в одну сторону: ночной рейс прилетает назавтра, поэтому спрашиваем обе
        // обратные даты и оставляем ту, что даёт ровно stayNights (ревью 2026-10-26).
        const backDays = returnDate ? [returnDate] : [addDays(date, stayNights), addDays(date, stayNights + 1)];
        const answers = await Promise.all(backDays.map((d) => deps.liveRoundTrips({ from, to: city.name, date, returnDate: d })));
        const fit = answers.flatMap((a) => a.pairs ?? []).filter(
          ({ out, back }) =>
            out.arriveAt &&
            back.departAt &&
            back.arriveAt &&
            (returnDate || back.departAt.slice(0, 10) === addDays(out.arriveAt.slice(0, 10), stayNights)) &&
            !noNights(out) &&
            Date.parse(back.departAt) > Date.parse(out.arriveAt) &&
            baggageOk(out, p.baggage) &&
            inWindow(out.arriveAt, p.arriveNotBefore, p.arriveNotAfter) &&
            inWindow(back.departAt, p.returnDepartNotBefore, p.returnDepartNotAfter),
        );
        const lateRt = answers.flatMap((a) => a.pairs ?? []).filter(({ out }) => noNights(out)).length;
        if (lateRt) checked.push(`${city.name}: ${lateRt} билетов туда-обратно прилетают в день возвращения ${returnDate} — ночевать некогда`);
        const fastestRt = [...fit].sort((a, b) => minutes(a.out) + minutes(a.back) - minutes(b.out) - minutes(b.back))[0];
        for (const pair of new Set([...fit.slice(0, 2), fastestRt].filter(Boolean))) {
          const out = forTravelers(pair.out, travelers, childrenAges.length, childrenAges);
          const back = { ...forTravelers(pair.back, travelers, childrenAges.length, childrenAges), bundledWith: out.id };
          if (p.maxTransportRub !== undefined && rub(out) > p.maxTransportRub) continue;
          pairs.push({ city: city.name, out, back });
          found += 1;
        }
      }
      // Город спасла пара «туда-обратно» — «дороги туда нет» в отсеянном только запутает пользователя.
      if (found > 0) for (let i = checked.length - 1; i >= 0; i -= 1) if (/^(дороги|обратно|рейсы туда)/.test(checked[i].slice(city.name.length + 2)) && checked[i].startsWith(`${city.name}: `)) checked.splice(i, 1);
    }
  }

  // Стыковки через соседние узлы (П1): в тот же список пар — дальше они соревнуются с прямыми на равных.
  pairs.push(...(await viaHubs(p, deps, { legs, days, party: (o) => forTravelers(o, travelers, childrenAges.length, childrenAges), returnDate, stayNights, noNights, direct: [...pairs], checked })));
  // Пара с частью без цены (автобус до курорта) — после полностью посчитанных: неполная сумма не обходит честную
  // в «самом дешёвом», но и не отсеивается до жилья — у честной жилья может не найтись (ревью Codex 2026-10-28).
  const whole = (c) => ![...legsOf(c.out), ...legsOf(c.back)].some((o) => o?.price === null);

  // Жильё — только для кандидатов в «самый дешёвый» и «самый быстрый»: каждый поиск жилья — заход браузера.
  const cost = (c) => rub(c.out) + rub(c.back);
  const time = (c) => minutes(c.out) + minutes(c.back);
  // Порядок, а не сумма: неполная пара — после полностью посчитанных; одно место ей всё равно оставляем — у честных
  // жилья может не найтись (ревью Codex 2026-10-28).
  const byCost = [...pairs].sort((a, b) => Number(!whole(a)) - Number(!whole(b)) || cost(a) - cost(b));
  const shortlist = [...new Set([...byCost.slice(0, 3), [...pairs].sort((a, b) => time(a) - time(b))[0], byCost.find((c) => !whole(c))])].filter(Boolean);
  const stays = new Map();
  // Жильё части поездки; одинаковые запросы не повторяем — каждый поиск жилья это заход браузера.
  const stayIn = (seg) => {
    const key = `${seg.city}|${seg.checkIn}|${seg.nights}|${seg.style ?? ""}`;
    // Источник уже лёг в этом вызове — к нему не ходим: каждый заход ждёт до 150 с, четыре кандидата упирались в предел хода (ревью 2026-10-28).
    if (!stays.has(key) && lodgingDown) return Promise.resolve({ problem: "источник жилья не ответил раньше в этом вызове", say: "не проверено — сервис жилья не ответил раньше", sourceDown: true });
    if (!stays.has(key)) {
      const style = STAY_STYLES[seg.style] ?? {};
      // «В центре» — тот же предел, что у find_lodging: без него модель теряла условие при переходе к plan_trip (прод 2026-10-27).
      const distance = p.maxDistanceKm !== undefined ? { maxDistanceKm: p.maxDistanceKm } : {};
      // Квартиру просили — вкладка «Апартаменты и квартиры», как у plan_move (ревью Codex 2026-10-27: иначе приходил отель).
      const aparts = p.apartments === true ? { apartments: true } : {};
      stays.set(key, deps.liveLodging({ city: seg.city, checkIn: seg.checkIn, nights: seg.nights, guests, childrenAges, privateRoomOnly, withPets, freeCancellation, breakfast, ...distance, ...style, ...aparts }));
    }
    return stays.get(key);
  };
  const full = [];
  // Жильё не нашлось ни у одного кандидата — ссылки на аренду для первой такой части (её город и даты; решение автора 2026-10-27).
  let noStayAt = null;
  let stayFound = false;
  // Источник жилья не ответил (sourceDown) — это сбой, а не «не уложились»: без пометки модель советовала поднять бюджет
  // (Telegram 2026-10-28). Повтора нет: выдача и так ждёт до 150 с, второй заход удвоил бы ход. Пустая выдача и ошибки
  // параметров — не сбой: там ослабить условия как раз нужно (ревью 2026-10-28).
  let lodgingDown = null;
  const privateByDefault = p.privateRoomOnly === undefined && childrenAges.length === 0;
  let privateRoomBlocked = false;
  for (const c of shortlist) {
    const notes = [];
    const { firstNight, nights, ask } = stayFor(c.out, c.back, p.nightBefore, c.city);
    if (ask) notes.push(ask);
    let lodging = null;
    let privateAlt = null;
    const moreStays = [];
    if (nights > 0) {
      let failed = false;
      const segments = segmentsOf(p.stays, nights, c.city, firstNight);
      // Частей больше, чем ночей, — причина, а не поездка без жилья (ревью 2026-10-26).
      if (segments.reduce((sum, x) => sum + x.nights, 0) !== nights) {
        checked.push(`${c.city}: частей жилья (${p.stays.length}) больше, чем ночей (${nights}) — назовите меньше частей`);
        continue;
      }
      for (const [i, seg] of segments.entries()) {
        const found = await stayIn(seg);
        const fits = (o) => rub(o) !== null && (p.maxLodgingPerNightRub === undefined || rub(o) / seg.nights <= p.maxLodgingPerNightRub);
        let pick = (found.offers ?? []).find(fits) ?? null;
        // Курорт без «всё включено» в 20 самых дешёвых — берём курорт без него, но говорим об этом.
        if (!pick && seg.style === "resort" && !found.sourceDown) {
          const plain = await stayIn({ ...seg, style: "resort-any" });
          pick = (plain.offers ?? []).find(fits) ?? null;
          if (pick) notes.push(`${seg.city}, ${seg.checkIn}: «всё включено» среди пятизвёздочных у моря с бассейном не нашлось — взят курорт с питанием «${pick.meal?.join(", ") || "без питания"}»`);
        }
        if (!pick) {
          const limit = p.maxLodgingPerNightRub !== undefined ? ` до ${p.maxLodgingPerNightRub} ₽ за ночь` : "";
          const wants = [privateRoomOnly && "отдельный номер", withPets && "с животными", freeCancellation && "с бесплатной отменой", breakfast && "с завтраком", seg.style === "resort" && "курорт у моря"].filter(Boolean);
          const why = [found.say, found.dropped?.length ? `отсеяно ${found.dropped.join(", ")}` : null].filter(Boolean).join("; ");
          checked.push(`${seg.city}: жильё на ${seg.nights} ноч. с ${seg.checkIn}${limit}${wants.length ? ` ${wants.join(", ")}` : ""} не нашлось${why ? ` — ${why}` : ""}`);
          noStayAt ??= { city: seg.city, countryCode: found.region?.countryCode, checkIn: seg.checkIn, nights: seg.nights, guests };
          // Причину — своими словами: say живого сервиса советует «переключи DATA_MODE», это не для пользователя (ревью 2026-10-28).
          if (found.sourceDown) lodgingDown ??= "сервис жилья (Ostrovok) не ответил";
          // Отдельный номер взят по умолчанию — кровать могла бы подойти; с детьми и «не хочу хостел» её не предлагаем.
          if (privateByDefault && !found.problem) privateRoomBlocked = true;
          failed = true;
          break;
        }
        stayFound = true;
        if (i === 0) {
          lodging = pick;
          // Согласились на кровать в общем номере (bed_ok) — самое дешёвое, а рядом цена отдельного номера. Без согласия кроватей
          // в выдаче нет (решение 2026-10-28; прежнее 2026-10-26 «самое дешёвое, даже кровать» отменено).
          if (!pick.privateRoom) privateAlt = (found.offers ?? []).find((o) => fits(o) && o.privateRoom) ?? null;
        } else moreStays.push(pick);
        if (!pick.privateRoom) notes.push(i === 0 && privateAlt ? `это кровать в общем номере; отдельный номер — ${privateAlt.title}, ${Math.round(rub(privateAlt))} ₽` : `${seg.city}, ${dmy(seg.checkIn)}: кровать в общем номере`);
        const before = i === 0 ? c.city : segments[i - 1].city;
        if (seg.city !== before) notes.push(`переезд ${before} → ${seg.city} к ${dmy(seg.checkIn)} не посчитан — его нет в сумме`);
      }
      if (segments.at(-1).city !== c.city) notes.push(`обратный переезд ${segments.at(-1).city} → ${c.city} к вылету не посчитан — его нет в сумме`);
      if (failed) continue;
      if (withPets) notes.push("у жилья отметка «можно с животными» — вес, доплату и правила уточните у отеля, перевозку животного — у перевозчика");
    }
    // Доезд (С4, С5): такси от аэропорта или вокзала до жилья и обратно по тарифу Яндекс Такси города.
    let localTransport = null;
    // Несколько отелей: такси «аэропорт — первый отель» и «последний — аэропорт» по одному отелю не посчитать честно.
    if (lodging && moreStays.length > 0) notes.push("доезд при нескольких отелях не посчитан: от аэропорта до первого, между отелями и от последнего до аэропорта");
    if (lodging && moreStays.length === 0) {
      // У стыковки такси — от последней ноги туда и к первой ноге обратно.
      const [arrival, departure] = await Promise.all([pointOf(deps, legsOf(c.out).at(-1), c.city, "arrive"), pointOf(deps, legsOf(c.back)[0], c.city, "depart")]);
      const taxi = arrival && departure ? await deps.liveTaxi({ city: c.city, arrival, departure, lodging }) : { say: "доезд не посчитать: не нашлись координаты" };
      if (taxi.offer) localTransport = taxi.offer;
      else notes.push(taxi.say);
    }
    const totalRub = cost(c) + (lodging ? rub(lodging) : 0) + moreStays.reduce((sum, o) => sum + rub(o), 0) + (localTransport ? rub(localTransport) : 0);
    if (p.maxTotalRub !== undefined && totalRub > p.maxTotalRub) {
      checked.push(`${c.city}: ${Math.round(totalRub)} ₽ — дороже общего лимита ${p.maxTotalRub} ₽`);
      if (lodging && privateByDefault) privateRoomBlocked = true;
      continue;
    }
    full.push({ city: c.city, totalRub, travelMinutes: time(c), nights, travelers, out: c.out, back: c.back, lodging, moreStays, privateAlt, localTransport, dayPlan: null, notes });
  }
  if (full.length === 0) return { variants: [], checked: [...new Set(checked)], days, rentals: !stayFound && noStayAt ? rentalLinks(noStayAt) : [], ...(lodgingDown ? { lodgingDown, lodgingPartial: stayFound } : {}), ...(privateRoomBlocked ? { privateRoomBlocked } : {}) };

  // Варианты (С2): самый дешёвый и самый быстрый; совпали — один. Приоритет решает, какой первым.
  const fullPrice = (v) => (whole(v) ? 0 : 1); // вариант с частью без цены — дешёвым только если других нет
  const cheapest = [...full].sort((a, b) => fullPrice(a) - fullPrice(b) || a.totalRub - b.totalRub || a.travelMinutes - b.travelMinutes)[0];
  const fastest = [...full].sort((a, b) => a.travelMinutes - b.travelMinutes || a.totalRub - b.totalRub)[0];
  const variants =
    cheapest === fastest
      ? [{ ...cheapest, label: "самый дешёвый и самый быстрый" }]
      : p.priority === "fastest"
        ? [{ ...fastest, label: "самый быстрый" }, { ...cheapest, label: "самый дешёвый" }]
        : [{ ...cheapest, label: "самый дешёвый" }, { ...fastest, label: "самый быстрый" }];
  if (PLACE_GOALS.includes(p.goal)) for (const v of variants) v.dayPlan = await dayPlanFor(deps, v, p.goal);
  // Виза в страну назначения — в «Почему» или «Риски» (просьба автора 2026-10-26: учитывать визы при выборе поездки).
  if (deps.visaFor) {
    for (const v of variants) {
      const c = await deps.findCity(v.city);
      const visa = c?.countryCode ? await deps.visaFor(String(p.passport ?? "RU").toUpperCase(), c.countryCode, v.out.arriveAt?.slice(0, 10)) : null;
      if (visa?.text) v.visa = visa;
    }
  }
  for (const v of variants) Object.assign(v, explainVariant(v, variants.find((x) => x !== v), { p, checkedCount: full.length }));
  return { variants, checked: [...new Set(checked)], days };
}

/**
 * Только дорога: туда в окне дат и, если есть returnDate, обратно. Самые дешёвые с ценой; без цены — отдельно.
 * Успех: { outs, backs, unpriced, checked, days }. Неудача: { problem, say }.
 */
export async function findTickets(p = {}, deps = SOURCES) {
  const today = await deps.today?.();
  const bad = checkPlace(p, today);
  if (bad) return bad;
  // Как в planTrip: ребёнок без возраста — сначала вопрос, а не билет на одного меньше (ревью Codex 2026-10-27).
  if ((p.children ?? 0) > (p.childrenAges ?? []).length) {
    const ask = p.children > 1 ? `Сколько лет каждому из ${p.children} детей? От возраста зависит билет.` : "Сколько лет ребёнку? От возраста зависит билет.";
    return { ask, problem: "children без childrenAges" };
  }
  if (p.returnDate !== undefined && (!ISO_DAY.test(p.returnDate) || p.returnDate < p.dateFrom)) {
    return { problem: "returnDate — дата YYYY-MM-DD, не раньше выезда", say: "Не понял дату возвращения." };
  }
  // Окно, начатое в прошлом, — с сегодняшнего дня (до предела окна от него, а не от прошлой даты).
  const days = windowDays(today && p.dateFrom < today ? { ...p, dateFrom: today } : p).filter((d) => !p.returnDate || d <= p.returnDate);
  const near = await destinations(p, deps);
  if (near.problem) return { problem: near.problem, say: near.say };
  const legs = legFinder(deps);
  const outs = [];
  const backs = [];
  const unpriced = [];
  const checked = [];
  const cityOf = new Map();
  for (const city of near.cities) {
    let found = 0;
    const failed = new Set();
    for (const date of days) {
      const r = await legs({ from: p.from, to: city.name, date, component: "transport_out" });
      const ok = r.priced.filter((o) => modeOk(o, p.transport) && baggageOk(o, p.baggage) && inWindow(o.arriveAt, p.arriveNotBefore, p.arriveNotAfter));
      for (const o of ok) cityOf.set(o, city.name);
      outs.push(...ok);
      unpriced.push(...r.unpriced);
      for (const f of r.failed) if (!f.modes || f.modes.some((m) => modeOk({ transport: m }, p.transport))) failed.add(f.say);
      found += ok.length;
    }
    if (found === 0) checked.push(`${city.name}: дороги туда с ценой на ${days.join(", ")} нет${failed.size > 0 ? `; не ответили источники: ${[...failed].join("; ")}` : ""}`);
    else if (p.returnDate) {
      const r = await legs({ from: city.name, to: p.from, date: p.returnDate, component: "transport_back" });
      const ok = r.priced.filter((b) => modeOk(b, p.transport) && baggageOk(b, p.baggage));
      for (const b of ok) cityOf.set(b, city.name);
      backs.push(...ok);
    }
  }
  // Репетиция 2026-10-27: «вернуться в тот же день» дало обратный рейс раньше прилёта. Обратно — из того же города и после прилёта;
  // самая дешёвая такая пара — по всем кандидатам, до лимита списка.
  const fits = (o, b) => cityOf.get(o) === cityOf.get(b) && Date.parse(b.departAt) > Date.parse(o.arriveAt);
  const okBacks = backs.filter((b) => outs.some((o) => fits(o, b)));
  let pair = null;
  for (const o of outs) for (const b of okBacks) if (fits(o, b) && (!pair || rub(o) + rub(b) < rub(pair[0]) + rub(pair[1]))) pair = [o, b];
  const byPrice = (a, b) => rub(a) - rub(b);
  // Билеты на всех, как в planTrip: «билеты на двоих» до 2026-10-26 считались на одного.
  const ages = p.childrenAges ?? [];
  const party = (o) => forTravelers(o, (p.guests ?? 1) + ages.length, ages.length, ages);
  const all = (list) => list.sort(byPrice).slice(0, 8).map(party);
  return { outs: all(outs), backs: all(okBacks), pair: pair && pair.map(party), unpriced: unpriced.slice(0, 5), checked, days };
}

// ---- Вдохновение (ТЗ О2): пользователь не знает, куда ехать ----
// Кандидаты — самые дешёвые направления из кэша билетов, погода — Open-Meteo; порядок и «почему» считает код.
export const WARM_SEA_LABEL = "от 24 °C";
const SHORT_TRAVEL_HOURS = 5; // решение автора 2026-10-26: «без долгих перелётов» без числа — до 5 ч в одну сторону
const WARM_SEA_C = 24; // решение автора 2026-10-26: тёплое море — от 24 °C; ниже — вниз списка с пометкой, а не вон
// Лимит Open-Meteo — 600 точек в минуту. С каждым днём выезда в месяце пул вырос вдвое, и в первые 150 по цене из Москвы
// в декабре не попадали Гоа, Пхукет, Шри-Ланка, Мальдивы (живой кэш 2026-10-27) — берём 300, а города, где Marine ответил
// «моря нет», запоминаем на процесс: берег не меняется, и следующий подбор спрашивает море только у новых городов.
const SEA_CANDIDATES = 300;
const INLAND = new Set();
const inlandKey = (d) => d.code ?? `${d.coordinates?.lat},${d.coordinates?.lon}`;
// Решение автора 2026-10-27: сияние — Мурманск, Кировск; Териберка — через Мурманск. Коды — Travelpayouts (проверено 27.10).
// ponytail: два города — что одобрил автор; Архангельск, Салехард, Норильск в кэше есть, добавить по его решению.
const AURORA = { MMK: "Мурманск", KVK: "Кировск (Апатиты)" };
const AURORA_NOTE = "сияние видно только тёмной ясной ночью, сезон — с сентября по март; прогноз сияния и облачности не проверяли";
// Горы и лыжи (2026-10-27: на «горы у моря» из Екатеринбурга подбор выдал Уфу и Самару — характера места кроме моря и сияния
// не было). Рельеф вокруг городов с аэропортом посчитан заранее по карте высот ETOPO1 (geo/collect-relief.mjs):
// [высота центра, самая высокая клетка в 50 км, км до неё, то же в 100 км, км до неё]. Нет файла — причина, а не пусто.
const RELIEF = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../geo/relief.json", import.meta.url), "utf8")).cities ?? {};
  } catch {
    return null;
  }
})();
// Горнолыжные курорты (2026-10-28): до Шерегеша и Домбая 150–200 км от аэропорта — по рельефу у города их не видно.
// Список ручной, подъёмники (OpenStreetMap), аэропорты-узлы и доезд (OSRM) собраны заранее: geo/collect-resorts.mjs.
// Нет файла — подбор работает по одному рельефу. «В горы» — только курорты с горами от 900 м в 8 км (topM, ETOPO1 занижает
// вершины: Нисеко 963 м): Хвалынск и Красное Озеро — лыжи, но не горы (живьём 2026-10-28 пришли на «горы из Екатеринбурга»).
const RESORT_MOUNTAINS_M = 900;
// Узел курорта — не дальше 5 ч по дороге и не больше чем в полтора раза (+30 мин) дольше лучшего: иначе из Петербурга
// Игора шла через Петрозаводск (7 ч), а без билетов в Минводы Домбай — через Сочи (590 км; ревью 2026-10-28).
const RESORT_ROAD_MAX_MIN = 300;
const RESORTS = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../geo/resorts.json", import.meta.url), "utf8")).resorts ?? [];
  } catch {
    return [];
  }
})();
// Горы — в 50 км от 1000 м и на 600 м выше города, либо в 100 км от 2000 м. Так Екатеринбург (499 м), Стамбул (836 м в 50 км,
// 1793 м в 99 км) и Дубай — не горы, а Сочи, Тбилиси, Алматы, Анталья, Кировск — горы (сверено по файлу 2026-10-27).
const MOUNTAINS_NEAR_M = 1000;
const ABOVE_CITY_M = 600;
const MOUNTAINS_FAR_M = 2000;
// Лыжи — горы от 1100 м в сезон: сетка 1′ занижает вершины, Хибины у Кировска выходят 1131 м.
const SKI_M = 1100;
// Сезон катания по полушарию: декабрь–апрель на севере, июнь–сентябрь на юге. Снег и подъёмники не проверяем — так и пишем.
const skiSeason = (month, lat) => (lat >= 0 ? [12, 1, 2, 3, 4] : [6, 7, 8, 9]).includes(month);
export function reliefOf(d, relief = RELIEF) {
  const r = relief?.[d.code];
  if (!r) return null;
  const [center, near, nearKm, far, farKm] = r;
  const closeBy = near >= MOUNTAINS_NEAR_M && near - (center ?? 0) >= ABOVE_CITY_M;
  // В ответ — ближняя вершина, если горы рядом; иначе дальняя: «до 3090 м в 94 км» честнее, чем «горы» без расстояния.
  const [top, km] = closeBy ? [near, nearKm] : [far, farKm];
  return { center, top, km, mountains: closeBy || far >= MOUNTAINS_FAR_M };
}
// Билеты — до узла, а место, погода и виза — курорта; code убираем, чтобы память моря не смешала курорт с городом-узлом.
function asResort(d) {
  const [best, ...others] = d.resorts;
  const { code, relief, resorts, ...rest } = d;
  return {
    ...rest,
    city: best.name,
    countryCode: best.countryCode,
    coordinates: best.coordinates,
    resort: { lifts: best.lifts, topM: best.topM, hub: d.city, hubCode: code, roadKm: best.hub.roadKm, roadMin: best.hub.roadMin, border: best.hub.countryCode !== best.countryCode, others: others.map((r) => r.name) },
  };
}
const plusDays = (day, n) => new Date(Date.parse(day) + n * DAY_MS).toISOString().slice(0, 10);
function windowOf(departure, stayNights) {
  if (departure.length === 10) return [departure, plusDays(departure, stayNights)];
  const [y, m] = departure.split("-").map(Number);
  return [`${departure}-01`, new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)];
}
const hoursOf = (m) => (m < 60 ? `${m} мин` : `${Math.floor(m / 60)} ч${m % 60 ? ` ${m % 60} мин` : ""}`);
const listOf = (ds) => `${ds.slice(0, 5).map((d) => d.city).join(", ")}${ds.length > 5 ? ` и ещё ${ds.length - 5}` : ""}`;

function whyOf(d, { limitH, wantSea }) {
  const why = [
    `${dmy(d.departAt)} — ${dmy(d.returnAt)}, ночей ${d.nights}`,
    `билеты туда-обратно${d.resort ? ` до ${d.resort.hub}` : ""} от ${Math.round(d.priceRub)} ₽ (кэш Aviasales${d.checkedAt ? ` от ${dmy(d.checkedAt)}` : ""})`,
  ];
  if (Number.isFinite(d.minutesTo)) {
    // Пересадки — в каждую сторону: «прямой» у Аланьи 2026-10-26 был только туда, обратно — через Стамбул.
    // null — кэш не сказал, сколько пересадок: «прямой» без данных не пишем (ревью 2026-10-26).
    const legs = (n) => (n == null ? "" : n ? `, пересадок ${n}` : ", прямой");
    const back = Number.isFinite(d.minutesBack) ? `; обратно ${hoursOf(d.minutesBack)}${legs(d.transfersBack)}` : "";
    why.push(`в пути туда ${hoursOf(d.minutesTo)}${legs(d.transfers)}${back}${limitH ? ` — в пределах ${limitH} ч` : ""}`);
  }
  const { air, sea } = d.weather;
  if (air?.problem) why.push(`погоду узнать не удалось: ${air.say}`);
  else if (air?.maxC != null) why.push(`днём около ${air.maxC} °C${air.rainyDays !== null ? `, дней с осадками ~${air.rainyDays} из ${air.days}` : ""} (${air.basis})`);
  if (d.visa?.text) why.push(`виза (паспорт ${d.passport}): ${d.visa.text}${noVisa(d.visa) && d.visa.days && d.nights + 1 > d.visa.days ? ` — поездка дольше безвиза` : ""}`);
  if (d.relief?.mountains) {
    const where = d.relief.km === 0 ? "сам город в горах" : `в ${d.relief.km} км от города`;
    why.push(`горы: до ${d.relief.top} м ${where} (по карте высот, вершины на ней ниже настоящих)`);
  }
  if (d.resorts?.length > 0) why.push(`горнолыжные курорты рядом: ${d.resorts.map((r) => `${r.name} (${r.hub.roadKm} км)`).join(", ")}`);
  if (d.resort) {
    const r = d.resort;
    why.push(
      `горнолыжный курорт, подъёмников в OpenStreetMap — ${r.lifts}${r.topM >= RESORT_MOUNTAINS_M ? `, горы до ${r.topM} м` : ", равнинный"}${
        // Аэропорт у самого курорта (Вейл, Белокуриха) — «0 км по дороге» не пишем.
        r.roadKm < 15 ? `; аэропорт рядом — ${r.hub}` : `; от ${r.hub} ${r.roadKm} км по дороге, около ${hoursOf(r.roadMin)}${r.border ? ", через границу" : ""} — доезд в цену не входит`
      }`,
    );
    if (r.others.length > 0) why.push(`рядом ещё: ${r.others.join(", ")}`);
    why.push("снег и работу подъёмников на эти даты не проверяли");
  }
  if (d.ski && !d.resort) why.push("для лыж — горы выше 1100 м в сезон; есть ли курорт, снег и подъёмники — не проверяли");
  if (sea?.problem) why.push("температуру моря узнать не удалось");
  else if (typeof sea?.c === "number") why.push(`море ${sea.c} °C (${sea.basis})${wantSea && sea.c < WARM_SEA_C ? ` — прохладное, ниже ${WARM_SEA_C} °C` : ""}`);
  return why;
}

// Погода на общее окно запроса пачкой: у кого нет координат — с причиной, сбой всей пачки — у каждого.
// Температура моря — по городу и окну дат на 6 часов: архив прошлых лет не меняется, прогноз за 6 ч — почти. Без этого второй
// подбор моря в ту же минуту упирался в минутный лимит Open-Meteo (429) — 300 городов с архивом по месяцу (живьём 2026-10-27).
const SEA_TTL_MS = 6 * 3_600_000;
const seaMemo = new Map();
// Ключ — город и окно дат, новых окон за день сотни: просроченное выкидываем, иначе память растёт весь срок процесса.
const SEA_MEMO_MAX = 20_000;
function rememberSea(key, sea) {
  if (seaMemo.size >= SEA_MEMO_MAX) {
    for (const [k, v] of seaMemo) if (Date.now() - v.at >= SEA_TTL_MS) seaMemo.delete(k);
    while (seaMemo.size >= SEA_MEMO_MAX) seaMemo.delete(seaMemo.keys().next().value);
  }
  seaMemo.set(key, { sea, at: Date.now() });
}
async function weatherOf(deps, list, window, only) {
  const memoKey = (d) => `${d.code ?? `${d.coordinates?.lat},${d.coordinates?.lon}`}|${window[0]}|${window[1]}`;
  const remembered = (d) => {
    const m = only === "sea" ? seaMemo.get(memoKey(d)) : null;
    return m && Date.now() - m.at < SEA_TTL_MS ? m.sea : null;
  };
  // Память — один раз на вызов: запись, истёкшая между фильтром и ответом, давала «у города нет координат» (ревью 2026-10-28).
  const known = new Map(list.map((d) => [d, remembered(d)]));
  const located = list.filter((d) => typeof d.coordinates?.lat === "number" && !known.get(d));
  const r = located.length > 0 ? await deps.weatherFor({ points: located.map((d) => d.coordinates), dateFrom: window[0], dateTo: window[1], only }) : null;
  const fail = (say) => ({ ...(only !== "sea" ? { air: { problem: say, say } } : {}), ...(only !== "air" ? { sea: { problem: say } } : {}) });
  return list.map((d) => {
    if (known.get(d)) return { sea: known.get(d) };
    const i = located.indexOf(d);
    if (i < 0) return fail("у города нет координат");
    if (r?.problem) return fail(r.say);
    // Сбой по точке не запоминаем — в следующий раз спросим снова.
    if (only === "sea" && r.results[i].sea && !r.results[i].sea.problem) rememberSea(memoKey(d), r.results[i].sea);
    return r.results[i];
  });
}

/**
 * Направления под размытый запрос. from, departure (YYYY-MM-DD или YYYY-MM), stayNights — обязательны.
 * warmSea — нужно тёплое море; sea — море любое; mountains — горы рядом; ski — горы для лыж в сезон (по geo/relief.json);
 * shortTravel — «без долгих перелётов»; maxTravelHours — названный предел; maxTicketsRub.
 * Успех: { destinations: [{ city, countryCode, priceRub, departAt, returnAt, nights, minutesTo, weather, why }], checked }.
 * Неудача: { problem, say }.
 */
export async function suggestDestinations(p = {}, deps = SOURCES) {
  // Кандидаты — только авиабилеты: «куда-нибудь на поезде» самолётами не подменяем (ревью 2026-10-26).
  if (Array.isArray(p.transport) && p.transport.length > 0 && !p.transport.includes("plane")) {
    return {
      problem: "suggest_destinations подбирает направления только по авиабилетам, а самолёт исключён",
      say: "Подбирать направления я умею только по авиабилетам. Назови город — соберу поездку поездом или автобусом.",
    };
  }
  const country = p.country === undefined ? null : String(p.country).trim().toUpperCase();
  if (country !== null && !/^[A-Z]{2}$/.test(country)) {
    return { problem: "country — двухбуквенный код страны ISO, например KZ", say: "Не понял, в какой стране искать." };
  }
  const limitHours = p.maxTravelHours ?? (p.shortTravel === true ? SHORT_TRAVEL_HOURS : null);
  const offers = await deps.cheapDestinations({ from: p.from, departure: p.departure, stayNights: p.stayNights, abroadOnly: p.abroadOnly === true, maxMinutes: limitHours ? limitHours * 60 : null, departureUntil: p.departureUntil ?? null });
  if (offers.problem) return { problem: offers.problem, say: offers.say };
  const checked = offers.missedDays ? [`кэш билетов не ответил за ${offers.missedDays} из ${offers.askedDays} дней выезда — часть направлений могла не попасть`] : [];
  const drop = (pool, keep, why) => {
    const out = pool.filter((d) => !keep(d));
    if (out.length > 0) checked.push(`${why}: ${listOf(out)}`);
    return pool.filter(keep);
  };
  const limitH = p.maxTravelHours ?? (p.shortTravel === true ? SHORT_TRAVEL_HOURS : null);
  // «Куда угодно в Казахстане» (Telegram 2026-10-26: без фильтра агент выдал Самару, Уфу и Москву) — только эта страна.
  // Отсеянные города других стран не перечисляем: их сотни.
  let pool = offers.destinations;
  if (country) {
    pool = pool.filter((d) => d.countryCode === country);
    if (pool.length === 0) return { destinations: [], checked: [`в ${country} на эти даты направлений в кэше билетов нет`], countryEmpty: true };
  }
  // Предел — в каждую сторону: короткий рейс туда и 12 часов обратно — это «долгий перелёт» (ревью 2026-10-26).
  if (limitH) pool = drop(pool, (d) => d.minutesTo <= limitH * 60 && d.minutesBack <= limitH * 60, `дольше ${limitH} ч в пути`);
  if (p.maxTicketsRub !== undefined) pool = drop(pool, (d) => d.priceRub <= p.maxTicketsRub, `билеты дороже ${p.maxTicketsRub} ₽`);
  // Северное сияние (решение автора 2026-10-27): только города, где его смотрят, — по коду из кэша билетов.
  if (p.goal === "aurora") {
    pool = pool.filter((d) => AURORA[d.code] || Object.values(AURORA).includes(d.city));
    if (pool.length === 0) return { destinations: [], checked: [`под северное сияние (${Object.values(AURORA).join(", ")}) на эти даты билетов в кэше нет`] };
  }
  // Горы и лыжи — по рельефу у всего пула сразу: он посчитан заранее, сеть не нужна.
  const wantSki = p.ski === true;
  if (p.mountains === true || wantSki) {
    const relief = deps.relief ?? RELIEF;
    const resorts = deps.resorts ?? RESORTS;
    if (!relief && resorts.length === 0) return { problem: "нет geo/relief.json и geo/resorts.json", say: "Горы сейчас определить не могу — назови город, соберу поездку туда." };
    const month = Number((p.departure ?? "").slice(5, 7));
    // Курорт — к узлу с билетами в кэше: сначала узел в стране курорта (иначе «по России» приходил Гудаури через Владикавказ),
    // затем ближайший по дороге; у узла курорты — по числу подъёмников. Курорт рядом с городом вылета — не перелёт, его не берём.
    const codes = new Set(pool.map((d) => d.code));
    const origin = offers.origin ?? null;
    const byHub = new Map();
    // Сезон — по месяцу самого рейса, а не началу диапазона: «на лыжи до конца января» с departure ноябрь иначе пусто (ревью 2026-10-28).
    const monthOf = (d) => Number(d?.departAt?.slice(5, 7)) || month;
    const byCode = new Map(pool.map((d) => [d.code, d]));
    for (const r of resorts) {
      if (!wantSki && !(r.topM >= RESORT_MOUNTAINS_M)) continue;
      if (country && r.countryCode !== country) continue;
      if (p.abroadOnly === true && origin?.countryCode && r.countryCode === origin.countryCode) continue;
      const reach = Math.min(RESORT_ROAD_MAX_MIN, (r.hubs[0]?.roadMin ?? 0) * 1.5 + 30);
      const hubs = r.hubs.filter((h) => h.roadMin <= reach);
      if (origin?.code && hubs.some((h) => h.code === origin.code)) continue;
      const [hub] = hubs.filter((h) => codes.has(h.code) && (!wantSki || skiSeason(monthOf(byCode.get(h.code)), r.coordinates.lat))).sort((a, b) => (a.countryCode !== r.countryCode) - (b.countryCode !== r.countryCode));
      if (hub) byHub.set(hub.code, [...(byHub.get(hub.code) ?? []), { ...r, hub }]);
    }
    for (const list of byHub.values()) list.sort((a, b) => b.lifts - a.lifts);
    pool = pool.map((d) => ({ ...d, relief: reliefOf(d, relief), resorts: byHub.get(d.code) ?? [] }));
    pool = drop(pool, (d) => d.resorts.length > 0 || d.relief?.mountains === true, "гор рядом нет");
    if (wantSki) pool = drop(pool, (d) => d.resorts.length > 0 || (d.relief.top >= SKI_M && skiSeason(monthOf(d), d.coordinates?.lat ?? 0)), "для лыж горы ниже 1100 м или не сезон");
    // На лыжи и когда сам город не в горах (Новокузнецк) — вместо узла показываем курорт; горный город (Сочи) — сам, с курортами в «почему».
    // С морем — тоже город: курорт в горах проверился бы на море по своей точке и выпал (Роза Хутор вместо Сочи; ревью 2026-10-28).
    const withSea = p.warmSea === true || p.sea === true;
    pool = pool.map((d) => (d.resorts.length > 0 && !withSea && (wantSki || !d.relief?.mountains) ? asResort(d) : { ...d, ski: wantSki }));
    // На лыжи: горный курорт, затем равнинный (Игора, Губаха), затем город, где горы просто высокие; внутри — порядок цены.
    const skiRank = (d) => (!d.resort ? 2 : d.resort.topM >= RESORT_MOUNTAINS_M ? 0 : 1);
    if (wantSki) pool.sort((a, b) => skiRank(a) - skiRank(b));
    if (pool.length === 0) return { destinations: [], checked };
  }

  // Визы (решения автора 2026-10-26): паспорт по умолчанию — РФ; страны с визой не исключаем, а помечаем и опускаем вниз.
  const passport = String(p.passport ?? "RU").toUpperCase();
  // Окончание безвиза сверяем с днём прилёта по местному времени назначения: ночной рейс 31.10 приземляется уже 01.11,
  // а вечерний на запад — ещё 31.10 (ревью 2026-10-26). Нет местного прилёта — вылет плюс длительность по часам вылета.
  const landing = (d) =>
    d.arriveLocal?.slice(0, 10) ??
    (d.departAt && Number.isFinite(d.minutesTo) ? new Date(Date.parse(`${d.departAt.slice(0, 19)}Z`) + d.minutesTo * 60_000).toISOString().slice(0, 10) : d.departAt?.slice(0, 10));
  pool = await Promise.all(pool.map(async (d) => ({ ...d, passport, visa: deps.visaFor ? await deps.visaFor(passport, d.countryCode, landing(d)) : null })));
  const visaRank = (d) => d.visa?.rank ?? 0;
  pool.sort((a, b) => visaRank(a) - visaRank(b)); // сортировка устойчивая: внутри одного визового режима — прежний порядок

  // Погода — на общее окно запроса: «в ноябре» — весь месяц, конкретный день — даты поездки; так она считается пачкой.
  // Тёплое море решает порядок, поэтому его проверяем у всех кандидатов, а воздух — только у показанных.
  // Погода — на месяц самого варианта: при «любые до 1 января» декабрьский рейс не должен получить октябрьское море
  // (ревью 2026-10-26). Без диапазона — одно окно на всех, как раньше.
  const window = windowOf(p.departure, p.stayNights);
  const weatherFor = async (items, only) => {
    if (!p.departureUntil) return weatherOf(deps, items, window, only);
    const out = new Array(items.length);
    const groups = new Map();
    items.forEach((d, i) => {
      const month = d.departAt?.slice(0, 7) ?? p.departure.slice(0, 7);
      groups.set(month, [...(groups.get(month) ?? []), i]);
    });
    // Месяцы независимы — запросы параллельно, а не друг за другом (ревью 2026-10-26).
    await Promise.all(
      [...groups].map(async ([month, idx]) => {
        const got = await weatherOf(deps, idx.map((i) => items[i]), windowOf(month, p.stayNights), only);
        idx.forEach((i, k) => (out[i] = got[k]));
      }),
    );
    return out;
  };
  const limit = p.limit ?? 5;
  const wantSea = p.warmSea === true;
  // «На море», «горы у моря» без «тёплого» — море нужно, температура только для справки.
  const anySea = wantSea || p.sea === true;
  let list = pool.slice(0, anySea ? SEA_CANDIDATES : limit).map((d) => ({ ...d, weather: {} }));
  if (anySea) {
    const unknown = list.filter((d) => !INLAND.has(inlandKey(d)));
    const sea = await weatherFor(unknown, "sea");
    unknown.forEach((d, i) => {
      d.weather.sea = sea[i].sea;
      if (!sea[i].sea?.problem && sea[i].sea?.c === null) INLAND.add(inlandKey(d));
    });
    list.forEach((d) => (d.weather.sea ??= { c: null, basis: "моря нет — проверено раньше" }));
    // c: null без problem — Marine ответил, что моря нет.
    list = drop(list, (d) => d.weather.sea.problem || d.weather.sea.c !== null, "моря нет");
    // Сбой погоды моря — не «море есть»: при 429 «горы у моря» отдавали Алматы, «тёплое море» — Казань (ревью 2026-10-28).
    // Не узнали ни у кого — причина; у части — непроверенные убираем, а не ставим наравне с морскими.
    const failed = list.find((d) => d.weather.sea.problem);
    if (failed && !list.some((d) => typeof d.weather.sea.c === "number")) {
      return { problem: `температура моря: ${failed.weather.sea.problem}`, say: "Сервис погоды моря сейчас не ответил — повтори через минуту." };
    }
    list = drop(list, (d) => !d.weather.sea.problem, "море не проверить — сервис погоды не ответил");
    const group = (d) => (!wantSea ? 0 : d.weather.sea.c >= WARM_SEA_C ? 0 : typeof d.weather.sea.c === "number" ? 1 : 2);
    list.sort((a, b) => visaRank(a) - visaRank(b) || group(a) - group(b) || a.priceRub - b.priceRub);
    list = list.slice(0, limit);
  }
  const air = await weatherFor(list, "air");
  list.forEach((d, i) => (d.weather.air = air[i].air));
  const aurora = (d) => (p.goal !== "aurora" ? [] : [AURORA_NOTE, ...(d.city === AURORA.MMK || d.code === "MMK" ? ["Териберка — от Мурманска на машине, эта дорога не посчитана"] : [])]);
  const destinations = list.map((d) => ({ ...d, why: [...whyOf(d, { limitH, wantSea }), ...aurora(d)], ...(wantSea ? { warmSea: d.weather.sea.c >= WARM_SEA_C } : {}) }));
  return { destinations, checked };
}

// ---- Состыковки перед оформлением (ТЗ О5, метрика «ошибки в состыковках») ----
// Код собирает пакет так, чтобы ошибок не было; проверка — страховка на стыке модулей, она же считает метрику.
export function checkConnections(v) {
  const errors = [];
  const warnings = [];
  const arriveDay = v.out?.arriveAt?.slice(0, 10);
  const departDay = v.back?.departAt?.slice(0, 10);
  if (!arriveDay || !departDay) return { errors: ["у дороги нет времени прибытия или отъезда — состыковки не проверить"], warnings };
  if (Date.parse(v.back.departAt) <= Date.parse(v.out.arriveAt)) errors.push("обратный выезд не позже прибытия");
  // Стыковка через узел: следующая часть — не раньше, чем через час после прибытия предыдущей.
  for (const leg of [v.out, v.back]) {
    const parts = legsOf(leg);
    for (let i = 1; i < parts.length; i += 1) {
      const gap = (Date.parse(parts[i].departAt) - Date.parse(parts[i - 1].arriveAt)) / 60_000;
      if (!(gap >= 60)) errors.push(`пересадка ${parts[i - 1].route?.to ?? ""} ${parts[i - 1].arriveAt.slice(11, 16)} → ${parts[i].departAt.slice(11, 16)} — меньше часа`);
    }
  }
  const l = v.lodging;
  const chain = [l, ...(v.moreStays ?? [])].filter(Boolean);
  const checkIn = l?.priceCovers?.checkIn;
  const checkOut = chain.at(-1)?.priceCovers?.checkOut;
  // Несколько отелей подряд: выезд из одного — заезд в следующий, без дыр и наложений.
  for (let i = 1; i < chain.length; i += 1) {
    const prevOut = chain[i - 1].priceCovers?.checkOut;
    const nextIn = chain[i].priceCovers?.checkIn;
    if (prevOut && nextIn && prevOut !== nextIn) errors.push(`между жильём выезд ${prevOut}, а заезд ${nextIn} — ${prevOut < nextIn ? "ночь без жилья" : "ночи наложились"}`);
  }
  if (l && checkIn && checkOut) {
    if (checkIn > arriveDay) errors.push(`заселение ${checkIn} позже прибытия ${arriveDay} — ночь без жилья`);
    if (checkIn < addDays(arriveDay, -1)) errors.push(`заселение ${checkIn} раньше нужного — лишняя ночь до прибытия ${arriveDay}`);
    if (checkOut > departDay) errors.push(`жильё до ${checkOut}, а отъезд ${departDay} — лишняя ночь`);
    // Отъезд после полуночи при выезде из жилья накануне вечером — обычное дело, это не ошибка, а предупреждение.
    if (checkOut < departDay) {
      if (checkOut === addDays(departDay, -1) && Number(v.back.departAt.slice(11, 13)) < 6) warnings.push(`из жилья — ${checkOut}, отъезд ночью в ${v.back.departAt.slice(11, 16)}`);
      else errors.push(`выезд из жилья ${checkOut} раньше отъезда ${departDay} — ночь без жилья`);
    }
  }
  if (l && !v.localTransport) warnings.push("доезд до жилья не посчитан");
  return { errors, warnings };
}

/**
 * Переезд или поездка в одну сторону с долгим жильём (Telegram 2026-10-27, Белград: plan_trip всегда считает обратную
 * дорогу и не больше 14 ночей — агент взял обратный билет за 30 400 ₽ и койку на 14 ночей). Дорога только туда — та же,
 * что у find_tickets; жильё — с дня прибытия на nights ночей (1–30). Бюджет на всё жильё — в любой валюте: в рубли его
 * переводит код по курсу ЦБ плюс 3% (С6), а не модель.
 * Успех: { out, fastest, lodging, nights, totalRub, budget, notes, checked }. Неудача: { problem, say }.
 */
export async function planMove(p = {}, deps = SOURCES) {
  if (!p.to) return { problem: "нужен to — город, куда едем", say: "Куда переезжаем?" };
  const nights = p.nights ?? 30;
  if (!Number.isInteger(nights) || nights < 1 || nights > 30) return { problem: "nights — целое от 1 до 30", say: "Жильё ищу на срок до 30 ночей." };
  let tickets = await findTickets({ ...p, returnDate: undefined }, deps);
  if (tickets.ask || tickets.problem) return tickets;
  // На точный день цены в кэше часто нет (Екатеринбург — Белград: 10–13.11 нет, 08.11 есть) — для переезда берём три
  // дня после, потом три дня до (не раньше сегодня) и прямо говорим об этом.
  const shifted = tickets.outs.length === 0 && !p.dateTo && ISO_DAY.test(p.dateFrom ?? "");
  const day = (n) => new Date(Date.parse(p.dateFrom) + n * DAY_MS).toISOString().slice(0, 10);
  if (shifted) tickets = await findTickets({ ...p, returnDate: undefined, dateTo: day(3) }, deps);
  if (shifted && tickets.outs?.length === 0) {
    const today = (await deps.today?.()) ?? new Date().toISOString().slice(0, 10);
    const start = day(-3) < today ? today : day(-3);
    if (start < p.dateFrom) tickets = await findTickets({ ...p, returnDate: undefined, dateFrom: start, dateTo: day(-1) }, deps);
  }
  if (tickets.ask || tickets.problem) return tickets;
  const out = tickets.outs[0];
  if (!out) return { problem: "дороги с ценой нет", say: `Дороги туда с ценой на ${tickets.days.join(", ")} нет.`, checked: tickets.checked };
  // ponytail: «быстрее» — среди восьми самых дешёвых, что отдаёт findTickets; это подсказка рядом с самым дешёвым, а не выбор.
  const fastest = [...tickets.outs].sort((a, b) => minutes(a) - minutes(b))[0];
  let budget = null;
  if (p.maxLodgingTotal) {
    const fx = await (deps.rateToRub ?? rateToRub)(p.maxLodgingTotal.currency);
    if (fx.problem) return fx;
    budget = { ...p.maxLodgingTotal, rub: Math.round(p.maxLodgingTotal.amount * fx.rate), fx };
  }
  const travelers = (p.guests ?? 1) + (p.childrenAges ?? []).length;
  // С8, как в plan_trip: прилёт до 06:00 — жильё с вечера накануне только с согласия пользователя (nightBefore), иначе
  // спрашиваем, а не оставляем без номера до заселения (ревью Codex 2026-10-27).
  const arrival = out.arriveAt.slice(0, 10);
  const early = Number(out.arriveAt.slice(11, 13)) < 6;
  const checkIn = early && p.nightBefore === true ? new Date(Date.parse(arrival) - DAY_MS).toISOString().slice(0, 10) : arrival;
  const found = await deps.liveLodging({
    city: p.to, checkIn, nights, guests: p.guests ?? 1, childrenAges: p.childrenAges ?? [], privateRoomOnly: p.privateRoomOnly !== false,
    withPets: p.withPets === true, freeCancellation: p.freeCancellation === true, breakfast: p.breakfast === true,
    // Переезд — квартиры и апартаменты, а не отели, если пользователь сам не попросил отель (2026-10-27).
    apartments: p.apartments !== false,
    ...(p.maxDistanceKm !== undefined ? { maxDistanceKm: p.maxDistanceKm } : {}),
  });
  const rentals = rentalLinks({ city: p.to, countryCode: found.region?.countryCode, checkIn, nights, guests: p.guests ?? 1 });
  // Пустая выдача Ostrovok — не провал переезда: билет найден, жилья на Ostrovok нет — так и говорим, рядом ссылки на аренду.
  const priced = found.problem ? [] : (found.offers ?? []).filter((o) => rub(o) !== null);
  // Сбой источника — не «жилья нет» (ревью Codex 2026-10-27); пустая выдача дважды — уже ответ Ostrovok.
  const lodgingFailed = Boolean(found.problem) && !/пуста/.test(found.problem);
  const lodging = priced.find((o) => !budget || rub(o) <= budget.rub) ?? null;
  const notes = [];
  if (early && p.nightBefore === undefined) notes.push(`прибытие в ${out.arriveAt.slice(11, 16)} — бронировать ли жильё с вечера накануне? Без этого до заселения номера нет (повтори plan_move с nightBefore)`);
  if (shifted) notes.push(`на ${dmy(p.dateFrom)} дороги с ценой нет — взят ближайший день, ${dmy(out.departAt.slice(0, 10))}`);
  const checked = [...tickets.checked];
  if (!lodging) {
    const cheapest = priced[0];
    checked.push(
      lodgingFailed
        ? `${p.to}: жильё не загрузилось — ${found.say}`
        : found.problem
        ? `${p.to}: на Ostrovok жилья на ${nights} ноч. с ${dmy(checkIn)} нет — ${found.say}`
        : cheapest
          ? `${p.to}: самое дешёвое жильё на ${nights} ноч. — ${Math.round(rub(cheapest))} ₽, дороже бюджета ${budget.rub} ₽`
          : `${p.to}: жилья на ${nights} ноч. с ${dmy(checkIn)} по условиям${p.privateRoomOnly !== false ? " (отдельный номер)" : ""} нет${found.dropped?.length ? ` — отсеяно ${found.dropped.join(", ")}` : ""}`,
    );
  } else if (!lodging.privateRoom) notes.push("это кровать в общем номере");
  if (nights === 30) notes.push("жильё на 30 ночей — дольше выдача Ostrovok не ищет; дальше — продлевать на месте или искать аренду");
  return { out, fastest, lodging, nights, travelers, checkIn, totalRub: rub(out) + (lodging ? rub(lodging) : 0), budget, notes, checked, rentals, lodgingFailed };
}

/**
 * Ссылки на поиск аренды вне Ostrovok — только с RENTALS=on (решение автора 2026-10-27: по умолчанию агент «для Островка»,
 * но квартиры для переезда нужны и там, где Ostrovok их не продаёт). Это поиск, а не предложение: цен агент не видел и
 * не называет. По России — Суточно.ру (у Белграда подменяет город Москвой — 2026-10-27) и, на месяц и дольше, Авито
 * «на длительный срок»; за границей — Booking с фильтром «Апартаменты» (ht_id=201). Партнёрскими ссылки делает
 * partnered() в agent.mjs через API Travelpayouts. Адреса проверены в браузере 2026-10-27.
 */
// Авито — город в адресе по его правилам; проверены в браузере 2026-10-27: Москва, Петербург, Екатеринбург, Нижний Новгород,
// Ростов-на-Дону. ponytail: короткий список крупных городов, остальные — только Суточно.ру.
const AVITO_CITY = {
  москва: "moskva", "санкт-петербург": "sankt-peterburg", казань: "kazan", екатеринбург: "ekaterinburg", "нижний новгород": "nizhniy_novgorod",
  новосибирск: "novosibirsk", краснодар: "krasnodar", сочи: "sochi", самара: "samara", уфа: "ufa", пермь: "perm", челябинск: "chelyabinsk",
  "ростов-на-дону": "rostov-na-donu", воронеж: "voronezh", волгоград: "volgograd", красноярск: "krasnoyarsk", тюмень: "tyumen",
  омск: "omsk", калининград: "kaliningrad", владивосток: "vladivostok", иркутск: "irkutsk",
};
export function rentalLinks({ city, countryCode, checkIn, nights, guests = 1 }, env = process.env) {
  if (env.RENTALS !== "on" || !city || !ISO_DAY.test(checkIn ?? "")) return [];
  const checkOut = new Date(Date.parse(checkIn) + nights * DAY_MS).toISOString().slice(0, 10);
  const russia = [{
    name: countryCode === "RU" ? "Суточно.ру" : "Суточно.ру (по России)",
    url: `https://sutochno.ru/front/searchapp/search?${new URLSearchParams({ term: city, occupied: `${checkIn};${checkOut}`, guests_adults: String(guests) })}`,
  }];
  const avito = AVITO_CITY[city.trim().toLowerCase().replace(/ё/g, "е")];
  if (avito && nights >= 28) russia.push({ name: "Авито, на длительный срок", url: `https://www.avito.ru/${avito}/kvartiry/sdam/na_dlitelnyy_srok-ASgBAgICAkSSA8gQ8AeQUg` });
  if (countryCode === "RU") return russia;
  // Страна неизвестна (жильё не загрузилось) — и российские, и заграничная ссылка, а не угаданная (ревью Codex 2026-10-27).
  if (!countryCode) return [...russia, booking(city, checkIn, checkOut, guests)];
  return [booking(city, checkIn, checkOut, guests)];
}

function booking(city, checkIn, checkOut, guests) {
  const q = new URLSearchParams({ ss: city, checkin: checkIn, checkout: checkOut, group_adults: String(guests), no_rooms: "1", nflt: "ht_id=201" });
  return { name: "Booking", url: `https://www.booking.com/searchresults.ru.html?${q}` };
}
