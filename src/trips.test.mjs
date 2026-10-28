// Самопроверка сборки поездки на подменённых источниках — без сети и браузера.
import { test } from "node:test";
import assert from "node:assert/strict";
import { aviasalesForParty, segmentsOf, checkConnections, explainVariant, findTickets, planMove, planTrip, rentalLinks, suggestDestinations } from "./trips.mjs";

// Вид транспорта: у фейковых самолётов есть багаж в тарифе, у поездов — нет; этим и различаем.
const addDaysT = (day, n) => new Date(Date.parse(day) + n * 86400e3).toISOString().slice(0, 10);
const leg = (id, component, from, to, departAt, arriveAt, amount, baggage) => ({
  id, component, title: id, route: { from, to }, departAt, arriveAt, price: { amount, currency: "RUB" },
  priceCovers: baggage ? { baggage } : {}, transport: baggage ? "plane" : "train", live: true,
});

// По мотивам визарана из веб-чата 2026-10-25: в Шымкент ходит поезд (дёшево, долго) и летит самолёт (дорого, быстро),
// до Худжанда — ничего.
function fakeSources() {
  const calls = { lodging: [], places: [] };
  const deps = {
    nearestForeignCities: async () => ({ cities: [{ name: "Худжанд", countryCode: "TJ", km: 119 }, { name: "Шымкент", countryCode: "KZ", km: 119 }] }),
    liveSchedule: async (q) => {
      if (q.from === "Ташкент" && q.to === "Шымкент") {
        return { offers: [leg(`train_out_${q.date}`, "transport_out", "Ташкент", "Шымкент", `${q.date}T14:41:00+05:00`, `${q.date}T21:05:00+05:00`, q.date === "2026-09-15" ? 1364 : 1500)] };
      }
      if (q.from === "Шымкент" && q.to === "Ташкент") {
        return { offers: [leg(`train_back_${q.date}`, "transport_back", "Шымкент", "Ташкент", `${q.date}T06:25:00+05:00`, `${q.date}T12:58:00+05:00`, 1376)] };
      }
      return { offers: [] };
    },
    liveFlights: async (q) => {
      if (q.from === "Ташкент" && q.to === "Шымкент" && q.date === "2026-09-15") {
        return { offers: [leg("fly_out", "transport_out", "Ташкент", "Шымкент", "2026-09-15T10:00:00+05:00", "2026-09-15T11:00:00+05:00", 9000, "только ручная кладь")] };
      }
      if (q.from === "Шымкент" && q.date === "2026-09-17") {
        return { offers: [leg("fly_back", "transport_back", "Шымкент", "Ташкент", "2026-09-17T15:00:00+05:00", "2026-09-17T16:00:00+05:00", 8000, "только ручная кладь")] };
      }
      return { offers: [] };
    },
    liveLodging: async (q) => {
      calls.lodging.push(`${q.city} ${q.checkIn} ${q.nights}`);
      return { offers: [{ id: `hotel_${q.checkIn}_${q.nights}`, component: "lodging", title: "Отель", price: { amount: 2626 * q.nights, currency: "RUB" }, live: true }] };
    },
    findCity: async () => ({ coordinates: { lat: 42.32, lon: 69.59 } }),
    airportCoordinates: async () => [69.28, 41.26],
    liveTaxi: async (q) => ({
      offer: { id: `taxi_${q.lodging.id}`, component: "local_transport", title: `Такси: ${q.arrival.label} → жильё`, price: { amount: 500, currency: "RUB" }, forLodgingIds: [q.lodging.id], live: true },
    }),
    placesForGoal: async (q) => {
      calls.places.push(q.goal);
      return { places: [{ name: "Цитадель Шымкента", distanceM: 1200 }], sourceUrl: "https://www.openstreetmap.org/" };
    },
  };
  return { deps, calls };
}

test("planTrip: самый дешёвый — поездом, самый быстрый — самолётом; сумма, ночи и план по дням считает код", async () => {
  const { deps, calls } = fakeSources();
  const r = await planTrip({ from: "Ташкент", abroadOnly: true, dateFrom: "2026-09-15", dateTo: "2026-09-16", stayNights: 2, goal: "history" }, deps);
  assert.equal(r.problem, undefined);
  const [cheap, fast] = r.variants;
  assert.equal(cheap.label, "самый дешёвый");
  assert.deepEqual([cheap.out.id, cheap.back.id, cheap.lodging.id], ["train_out_2026-09-15", "train_back_2026-09-17", "hotel_2026-09-15_2"]);
  assert.equal(cheap.totalRub, 1364 + 1376 + 2626 * 2 + 500, "в сумме и дорога, и жильё, и такси (С1)");
  assert.deepEqual(cheap.localTransport.forLodgingIds, [cheap.lodging.id], "такси посчитано для выбранного жилья");
  assert.match(cheap.localTransport.title, /вокзал/, "поезд приходит на вокзал, а не в аэропорт");
  assert.equal(fast.label, "самый быстрый");
  assert.deepEqual([fast.out.id, fast.back.id], ["fly_out", "fly_back"]);
  assert.equal(fast.travelMinutes, 120);
  assert.match(cheap.dayPlan.title, /Цитадель Шымкента \(1,2 км\)/);
  assert.ok(r.checked.some((c) => c.startsWith("Худжанд")), "что проверено и отсеяно — тоже в ответе");
  assert.ok(calls.lodging.length <= 4, "жильё ищется только для короткого списка кандидатов");

  // «Самый дешёвый, но только самолётом»: поезд дешевле, но вид транспорта — жёсткое условие.
  const planeOnly = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2, transport: ["plane"] }, deps);
  assert.deepEqual(planeOnly.variants.map((v) => [v.out.id, v.back.id]), [["fly_out", "fly_back"]], "ни одного поезда ни туда, ни обратно");

  const fastFirst = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2, priority: "fastest" }, deps);
  assert.equal(fastFirst.variants[0].label, "самый быстрый", "приоритет «быстрее» ставит быстрый вариант первым");
});

test("planTrip: лимиты отсекают, прибытие в 06:xx просит спросить про ночь, без ночей жильё не ищется, входы — данными", async () => {
  const { deps, calls } = fakeSources();
  const limited = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2, maxTotalRub: 5000 }, deps);
  assert.equal(limited.variants.length, 0);
  assert.ok(limited.checked.some((c) => /дороже общего лимита 5000/.test(c)));

  deps.liveFlights = async () => ({ offers: [] });
  deps.liveSchedule = async (q) =>
    q.from === "Ташкент"
      ? { offers: [leg("early", "transport_out", "Ташкент", "Шымкент", "2026-09-15T01:00:00+05:00", "2026-09-15T06:30:00+05:00", 1000)] }
      : { offers: [leg("late", "transport_back", "Шымкент", "Ташкент", `${q.date}T18:00:00+05:00`, `${q.date}T23:00:00+05:00`, 1000)] };
  const early = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 1 }, deps);
  assert.match(early.variants[0].notes.join(" "), /бронировать ли жильё в Шымкент с вечера накануне/);
  assert.equal(early.variants[0].nights, 1, "без ответа пользователя ночь накануне при 06:xx не берём");
  const withEve = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 1, nightBefore: true }, deps);
  assert.equal(withEve.variants[0].nights, 2);

  calls.lodging.length = 0;
  const sameDay = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 0 }, deps);
  assert.equal(sameDay.variants[0].lodging, null);
  assert.deepEqual(calls.lodging, []);

  assert.match((await planTrip({ from: "Ташкент", dateFrom: "2026-09-15", stayNights: 2 }, deps)).problem, /to или abroadOnly/);
  assert.match((await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15" }, deps)).problem, /stayNights/);
});

test("findTickets: туда и обратно по возрастанию цены, багаж «с багажом» отсекает тарифы без него", async () => {
  const { deps } = fakeSources();
  const r = await findTickets({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", returnDate: "2026-09-17" }, deps);
  assert.deepEqual(r.outs.map((o) => o.id), ["train_out_2026-09-15", "fly_out"]);
  assert.deepEqual(r.backs.map((o) => o.id), ["train_back_2026-09-17", "fly_back"]);
  const bag = await findTickets({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", baggage: "checked" }, deps);
  assert.deepEqual(bag.outs.map((o) => o.id), ["train_out_2026-09-15"], "у самолёта только ручная кладь, у поезда багаж не ограничен");
  // «Билеты на двоих и ребёнка» — цена места × 3, а не за одного.
  const party = await findTickets({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", returnDate: "2026-09-17", guests: 2, childrenAges: [7] }, deps);
  assert.equal(party.outs[0].price.amount, r.outs[0].price.amount * 3);
  assert.equal(party.backs[0].priceCovers.travelers, 3);
  assert.match(party.outs[0].title, /— 3 чел\.$/);
  assert.match((await findTickets({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", guests: 2, children: 1 }, deps)).ask, /Сколько лет ребёнку/);
  assert.match((await findTickets({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", children: 2, childrenAges: [5] }, deps)).ask, /каждому из 2 детей/);
  // «Вернуться в тот же день»: поезд обратно в 06:25 уходит раньше любого прилёта (самолёт — 11:00), его не предлагаем.
  const sameDay = await findTickets({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", returnDate: "2026-09-15" }, deps);
  assert.deepEqual(sameDay.backs, []);
  assert.equal(sameDay.pair, null);
  assert.deepEqual(r.pair.map((o) => o.id), ["train_out_2026-09-15", "train_back_2026-09-17"]);
  // abroadOnly: Худжанд и Шымкент — обратно только из того же города, куда приехали.
  const cross = await findTickets({ from: "Ташкент", abroadOnly: true, dateFrom: "2026-09-15", returnDate: "2026-09-17" }, {
    ...deps,
    liveSchedule: async (q) => ({ offers: q.from === "Ташкент" ? [leg(`out_${q.to}`, "transport_out", "Ташкент", q.to, "2026-09-15T08:00:00+05:00", "2026-09-15T12:00:00+05:00", q.to === "Худжанд" ? 100 : 2000)] : [leg(`back_${q.from}`, "transport_back", q.from, "Ташкент", "2026-09-17T08:00:00+05:00", "2026-09-17T12:00:00+05:00", q.from === "Шымкент" ? 100 : 3000)] }),
    liveFlights: async () => ({ offers: [] }),
  });
  assert.equal(cross.pair[0].route.to, cross.pair[1].route.from, "туда и обратно — один город");
});

// Вдохновение: Анталья — тёплое море, Сочи — прохладное, Ереван — без моря, Шарм — 6 ч, Бангкок — 9 ч, у Дубая сбой погоды.
function fakeDestinations() {
  const d = (city, priceRub, minutesTo, minutesBack = minutesTo) => ({
    city, countryCode: "XX", coordinates: { lat: priceRub / 1000, lon: 0 }, priceRub, minutesTo, minutesBack, transfers: 0, transfersBack: city === "Сочи" ? 1 : 0,
    departAt: "2026-11-10T08:00:00+03:00", returnAt: "2026-11-17T20:00:00+03:00", nights: 7, checkedAt: "2026-10-25",
  });
  const sea = { 20: 25, 12: 17, 15: null, 25: 26, 40: 29, 22: 26 };
  const windows = [];
  return {
    cheapDestinations: async () => ({
      destinations: [d("Сочи", 12000, 150), d("Ереван", 15000, 180), d("Анталья", 20000, 240), d("Шарм-эль-Шейх", 25000, 360), d("Дубай", 30000, 300), d("Бангкок", 40000, 540), d("Хургада", 22000, 280, 720)],
    }),
    // У Дубая (lat 30) не отвечает ни воздух, ни море.
    weatherFor: async ({ points, dateFrom, dateTo, only }) => {
      windows.push([dateFrom, dateTo, only, points.length]);
      return {
        results: points.map(({ lat }) =>
          only === "sea"
            ? { sea: lat === 30 ? { problem: "Open-Meteo: таймаут" } : { c: sea[lat], basis: "прогноз" } }
            : { air: lat === 30 ? { problem: "Open-Meteo: таймаут", say: "Сервис погоды сейчас не ответил." } : { maxC: 25, rainyDays: 1, days: 8, basis: "прогноз" } }),
      };
    },
    windows,
  };
}

test("suggestDestinations: без моря — вон, прохладное — вниз с пометкой, сбой погоды моря — не наравне с морскими, предел времени отсекает", async () => {
  const deps = fakeDestinations();
  const r = await suggestDestinations({ from: "Москва", departure: "2026-11", stayNights: 7, warmSea: true, shortTravel: true }, deps);
  // Дубай: погода моря не ответила — не выдаём наравне с морскими (ревью 2026-10-28: при 429 «тёплое море» — Казань).
  assert.deepEqual(r.destinations.map((x) => x.city), ["Анталья", "Сочи"]);
  assert.match(r.checked.join("; "), /море не проверить — сервис погоды не ответил: Дубай/);
  assert.match(r.checked.join("; "), /дольше 5 ч в пути: Шарм-эль-Шейх, Бангкок, Хургада/, "обратно 12 ч — тоже долго");
  assert.match(r.checked.join("; "), /моря нет: Ереван/);
  assert.match(r.destinations[1].why.join("; "), /море 17 °C \(прогноз\) — прохладное, ниже 24 °C/);
  assert.doesNotMatch(r.destinations[0].why.join("; "), /прохладное/);
  assert.deepEqual(deps.windows.slice(0, 2), [["2026-11-01", "2026-11-30", "sea", 4], ["2026-11-01", "2026-11-30", "air", 2]],
    "«в ноябре» — весь месяц; море пачкой по всем кандидатам, воздух — только по показанным");
  await suggestDestinations({ from: "Москва", departure: "2026-11-10", stayNights: 7 }, deps);
  assert.deepEqual(deps.windows.at(-1).slice(0, 2), ["2026-11-10", "2026-11-17"], "конкретный день — даты поездки");

  const longer = await suggestDestinations({ from: "Москва", departure: "2026-11", stayNights: 7, warmSea: true, maxTravelHours: 7 }, deps);
  assert.deepEqual(longer.destinations.map((x) => x.city), ["Анталья", "Шарм-эль-Шейх", "Сочи"], "названный предел сильнее «без долгих»; Хургада обратно 12 ч");

  const anySea = await suggestDestinations({ from: "Москва", departure: "2026-11", stayNights: 7 }, deps);
  assert.equal(anySea.destinations[0].city, "Сочи", "без запроса моря — просто по цене, Ереван на месте");
  assert.match(anySea.destinations[0].why.join("; "), /в пути туда 2 ч 30 мин, прямой; обратно 2 ч 30 мин, пересадок 1;/, "пересадки — в каждую сторону");
  assert.equal(anySea.destinations.length, 5);
});

test("suggestDestinations: горы — по рельефу, горы у моря — оба признака, лыжи — высота и сезон (2026-10-27: «горы у моря» → Уфа)", async () => {
  const d = (code, lat, priceRub) => ({ code, city: code, countryCode: "XX", coordinates: { lat, lon: 2 }, priceRub, minutesTo: 180, minutesBack: 180, transfers: 0, transfersBack: 0, departAt: "2026-12-10T08:00:00+03:00", returnAt: "2026-12-17T20:00:00+03:00", nights: 7 });
  // [высота центра, самая высокая клетка в 50 км, км, то же в 100 км, км]
  const relief = { UFA: [162, 267, 48, 758, 99], AER: [7, 2300, 46, 3090, 94], TBS: [626, 1938, 38, 3635, 99], MRV: [310, 1050, 46, 1080, 97], ALA: [867, 900, 30, 2100, 90], IST: [1, 836, 50, 1793, 99] };
  const deps = {
    relief,
    resorts: [],
    cheapDestinations: async () => ({ destinations: [d("UFA", 54.1, 7000), d("AER", 43.6, 9000), d("TBS", 41.7, 15000), d("MRV", 44.2, 8000), d("ALA", 43.2, 20000), d("NOREL", 50.1, 5000), d("IST", 41.0, 6000)] }),
    // Море — у Сочи (AER) и у «Уфы» для проверки, что без гор она всё равно не пройдёт.
    weatherFor: async ({ points, only }) => ({
      results: points.map(({ lat }) => (only === "sea" ? { sea: { c: lat === 43.6 ? 14 : lat === 54.1 ? 10 : null, basis: "прогноз" } } : { air: { maxC: 5, rainyDays: 0, days: 8, basis: "прогноз" } })),
    }),
  };
  const q = { from: "Екатеринбург", departure: "2026-12", stayNights: 7 };
  const hills = await suggestDestinations({ ...q, mountains: true }, deps);
  assert.deepEqual(hills.destinations.map((x) => x.code), ["AER", "TBS", "MRV", "ALA"], "порядок источника; Уфа и город без рельефа — вон");
  assert.match(hills.checked.join("; "), /гор рядом нет: UFA, NOREL, IST/, "Стамбул: 836 м в 50 км и 1793 м в 99 км — не горы");
  assert.match(hills.destinations[0].why.join("; "), /горы: до 2300 м в 46 км от города/);
  assert.deepEqual([hills.destinations[3].relief.top, hills.destinations[3].relief.km], [2100, 90], "рядом невысоко — горы по дальней вершине, с её расстоянием");

  const seaHills = await suggestDestinations({ ...q, mountains: true, sea: true }, deps);
  assert.deepEqual(seaHills.destinations.map((x) => x.code), ["AER"], "горы у моря — Сочи; холодное море не помеха без warmSea");
  assert.doesNotMatch(seaHills.destinations[0].why.join("; "), /прохладное/);

  const ski = await suggestDestinations({ ...q, ski: true }, deps);
  assert.deepEqual(ski.destinations.map((x) => x.code), ["AER", "TBS", "ALA"], "Минводы — 1080 м, ниже лыжных");
  assert.match(ski.destinations[0].why.join("; "), /есть ли курорт, снег и подъёмники — не проверяли/);
  // Сезон — по месяцу рейса: июльские рейсы в северные горы — не сезон, а «до конца января» с началом в ноябре — сезон.
  const july = async () => ({ destinations: (await deps.cheapDestinations()).destinations.map((x) => ({ ...x, departAt: "2027-07-10T08:00:00+03:00" })) });
  const summer = await suggestDestinations({ ...q, departure: "2027-07", ski: true }, { ...deps, cheapDestinations: july });
  const range = await suggestDestinations({ ...q, departure: "2026-11", departureUntil: "2027-01-31", ski: true }, deps);
  assert.deepEqual(range.destinations.map((x) => x.code), ["AER", "TBS", "ALA"], "рейсы в декабре — сезон, хотя диапазон начат в ноябре");
  assert.deepEqual(summer.destinations, []);
  assert.match(summer.checked.join("; "), /не сезон/);

  const noFile = await suggestDestinations({ ...q, mountains: true }, { ...deps, relief: undefined });
  assert.ok(noFile.destinations, "без deps.relief — файл из репозитория или причина, но не исключение");
});

test("suggestDestinations: курорты — через узел с билетами; на лыжи курорт вместо узла, в горы — горный город сам (2026-10-28: Шерегеш не виден)", async () => {
  const d = (code, lat, priceRub) => ({ code, city: code, countryCode: "RU", coordinates: { lat, lon: 2 }, priceRub, minutesTo: 240, minutesBack: 240, transfers: 0, transfersBack: 0, departAt: "2027-01-10T08:00:00+03:00", returnAt: "2027-01-17T20:00:00+03:00", nights: 7 });
  const relief = { NOZ: [203, 627, 39, 1397, 96], AER: [7, 2300, 46, 3090, 94], TBS: [626, 1938, 38, 3635, 99], OVB: [150, 200, 40, 300, 90] };
  const resort = (name, countryCode, lat, lifts, hubs, topM = 2000) => ({ name, aka: [], countryCode, coordinates: { lat, lon: 3 }, lifts, topM, hubs });
  const resorts = [
    // У Шерегеша ближайший узел — Горно-Алтайск без билетов в кэше: берём следующий, Новокузнецк.
    resort("Шерегеш", "RU", 52.9, 24, [{ code: "RGK", city: "Горно-Алтайск", countryCode: "RU", roadKm: 120, roadMin: 100 }, { code: "NOZ", city: "Новокузнецк", countryCode: "RU", roadKm: 150, roadMin: 130 }]),
    resort("Газпром Поляна", "RU", 43.69, 20, [{ code: "AER", city: "AER", countryCode: "RU", roadKm: 50, roadMin: 60 }]),
    resort("Роза Хутор", "RU", 43.67, 30, [{ code: "AER", city: "AER", countryCode: "RU", roadKm: 45, roadMin: 55 }]),
    resort("Гудаури", "GE", 42.47, 15, [{ code: "OVB", city: "OVB", countryCode: "RU", roadKm: 78, roadMin: 80 }]),
    // Узел за 7 ч при лучшем в 1,5 ч — не узел (ревью 2026-10-28: Игора через Петрозаводск).
    resort("Далёкий", "RU", 50, 40, [{ code: "XXX", city: "XXX", countryCode: "RU", roadKm: 90, roadMin: 90 }, { code: "TBS", city: "TBS", countryCode: "GE", roadKm: 500, roadMin: 420 }]),
    resort("Тредбо", "AU", -36.5, 20, [{ code: "TBS", city: "TBS", countryCode: "GE", roadKm: 120, roadMin: 120 }]),
    // Равнинный курорт у самого дешёвого узла: на лыжи — после горных, «в горы» — не попадает.
    resort("Красное Озеро", "RU", 60.5, 19, [{ code: "LED", city: "LED", countryCode: "RU", roadKm: 103, roadMin: 90 }], 118),
  ];
  const deps = {
    relief,
    resorts,
    cheapDestinations: async () => ({ destinations: [d("NOZ", 53.8, 9000), d("AER", 43.6, 10000), d("TBS", 41.7, 15000), d("OVB", 55.0, 6000), d("LED", 59.9, 3000)] }),
    weatherFor: async ({ points, only }) => ({ results: points.map(({ lat }) => (only === "sea" ? { sea: { c: lat === 43.6 ? 9 : null, basis: "архив" } } : { air: { maxC: -8, rainyDays: 3, days: 8, basis: "архив" } })) }),
  };
  const q = { from: "Москва", departure: "2027-01", stayNights: 7 };
  const ski = await suggestDestinations({ ...q, ski: true }, deps);
  assert.deepEqual(ski.destinations.map((x) => x.city), ["Шерегеш", "Роза Хутор", "Гудаури", "Красное Озеро", "TBS"], "горные курорты, равнинный, город, у Сочи — с большим числом подъёмников; Тредбо в январе не сезон");
  const sheregesh = ski.destinations[0];
  assert.equal(sheregesh.code, undefined, "у курорта нет кода — память моря и виза не смешаются с узлом");
  assert.deepEqual([sheregesh.resort.hub, sheregesh.resort.roadKm, sheregesh.priceRub], ["NOZ", 150, 9000]);
  const why = ski.destinations.map((x) => x.why.join("; "));
  assert.match(why[0], /до NOZ от 9000 ₽/);
  assert.match(why[0], /подъёмников в OpenStreetMap — 24, горы до 2000 м; от NOZ 150 км по дороге, около 2 ч 10 мин/);
  assert.match(why[3], /подъёмников в OpenStreetMap — 19, равнинный/);
  assert.match(why[1], /рядом ещё: Газпром Поляна/);
  assert.match(why[2], /через границу/);
  assert.doesNotMatch(why[0], /есть ли курорт/, "курорт с подъёмниками — не «не проверяли»");
  assert.match(why[4], /есть ли курорт, снег и подъёмники — не проверяли/);

  const hills = await suggestDestinations({ ...q, mountains: true }, deps);
  assert.deepEqual(hills.destinations.map((x) => x.city), ["Шерегеш", "AER", "TBS", "Гудаури"], "порядок источника; Новокузнецк и Новосибирск сами не горы — их курорты; Красное Озеро — не горы");
  assert.match(hills.checked.join("; "), /гор рядом нет: LED/);

  // «По России» — без Гудаури; из Петербурга Красное Озеро — не перелёт; «лыжи у моря» — Сочи сам, а не Роза Хутор без моря.
  assert.ok(!(await suggestDestinations({ ...q, ski: true, country: "RU" }, deps)).destinations.some((x) => x.city === "Гудаури"));
  const fromLed = { ...deps, cheapDestinations: async (a) => ({ ...(await deps.cheapDestinations(a)), origin: { code: "LED", countryCode: "RU" } }) };
  assert.ok(!(await suggestDestinations({ ...q, ski: true }, fromLed)).destinations.some((x) => x.city === "Красное Озеро"));
  const seaSki = await suggestDestinations({ ...q, ski: true, sea: true }, deps);
  assert.deepEqual(seaSki.destinations.map((x) => x.city), ["AER"]);
  assert.match(seaSki.destinations[0].why.join("; "), /горнолыжные курорты рядом: Роза Хутор/);
  assert.match(hills.destinations[1].why.join("; "), /горнолыжные курорты рядом: Роза Хутор \(45 км\), Газпром Поляна \(50 км\)/);
});

test("suggestDestinations: море второй раз не спрашиваем — ни «моря нет», ни температуру; сбой — спрашиваем снова (2026-10-27)", async () => {
  const d = (code, lat) => ({ code, city: code, countryCode: "XX", coordinates: { lat, lon: 1 }, priceRub: 10000 + lat, minutesTo: 120, minutesBack: 120, transfers: 0, transfersBack: 0, departAt: "2026-11-10T08:00:00+03:00", returnAt: "2026-11-17T20:00:00+03:00", nights: 7 });
  const asked = [];
  const deps = {
    cheapDestinations: async () => ({ destinations: [d("ИНЛ", 61.1), d("МОР", 62.2), d("СБОЙ", 63.3)] }),
    weatherFor: async ({ points, only }) => {
      if (only === "sea") asked.push(points.map((pt) => pt.lat));
      return { results: points.map(({ lat }) => (only === "sea" ? { sea: lat === 61.1 ? { c: null, basis: "прогноз" } : lat === 63.3 ? { problem: "таймаут" } : { c: 26, basis: "прогноз" } } : { air: { maxC: 25, rainyDays: 0, days: 8, basis: "прогноз" } })) };
    },
  };
  const q = { from: "Москва", departure: "2026-11", stayNights: 7, warmSea: true };
  const first = await suggestDestinations(q, deps);
  const second = await suggestDestinations(q, deps);
  assert.deepEqual(asked, [[61.1, 62.2, 63.3], [63.3]]);
  assert.deepEqual(second.destinations.map((x) => x.code), first.destinations.map((x) => x.code));
  assert.match(second.checked.join("; "), /моря нет: ИНЛ/);
});

test("suggestDestinations: названа страна — только её города; нет таких — пометка, а не чужие (Telegram 2026-10-26, Казахстан)", async () => {
  const deps = fakeDestinations();
  const inner = deps.cheapDestinations;
  deps.cheapDestinations = async (q) => {
    const r = await inner(q);
    return { destinations: r.destinations.map((d) => ({ ...d, countryCode: "RU" })).concat([
      { ...r.destinations[0], city: "Алматы", countryCode: "KZ", priceRub: 30000 }, { ...r.destinations[0], city: "Астана", countryCode: "KZ", priceRub: 25000 },
    ]).sort((a, b) => a.priceRub - b.priceRub) };
  };
  const kz = await suggestDestinations({ from: "Екатеринбург", departure: "2026-11-10", stayNights: 2, country: "kz" }, deps);
  assert.deepEqual(kz.destinations.map((x) => x.city), ["Астана", "Алматы"]);
  const none = await suggestDestinations({ from: "Екатеринбург", departure: "2026-11-10", stayNights: 2, country: "UZ" }, deps);
  assert.deepEqual(none.destinations, []);
  assert.match(none.checked.join(), /в UZ на эти даты направлений в кэше билетов нет/);
  assert.equal(none.countryEmpty, true);
  const pricey = await suggestDestinations({ from: "Екатеринбург", departure: "2026-11-10", stayNights: 2, country: "KZ", maxTicketsRub: 1000 }, deps);
  assert.deepEqual(pricey.destinations, []);
  assert.equal(pricey.countryEmpty, undefined, "в стране есть, отсеял бюджет — это не «в стране пусто» (ревью Codex)");
  assert.match(pricey.checked.join(), /билеты дороже 1000 ₽: Астана, Алматы/);
  assert.match((await suggestDestinations({ from: "Екатеринбург", departure: "2026-11-10", stayNights: 2, country: "Казахстан" }, deps)).problem, /двухбуквенный/);
});

test("suggestDestinations: сбой источника — данными с причиной", async () => {
  const r = await suggestDestinations({ from: "Москва", departure: "2026-11", stayNights: 7 }, { cheapDestinations: async () => ({ problem: "HTTP 500", say: "Живой источник билетов не ответил." }) });
  assert.deepEqual(r, { problem: "HTTP 500", say: "Живой источник билетов не ответил." });
});

test("suggestDestinations: «только поездом» — честный отказ данными, самолёты не подменяют; неизвестные пересадки — не «прямой»", async () => {
  const train = await suggestDestinations({ from: "Москва", departure: "2026-11", stayNights: 7, transport: ["train"] }, { cheapDestinations: async () => assert.fail("в кэш билетов не ходим") });
  assert.match(train.say, /только по авиабилетам/);
  const deps = {
    cheapDestinations: async () => ({
      destinations: [{ city: "Сочи", countryCode: "RU", coordinates: { lat: 43.6, lon: 39.7 }, priceRub: 6400, minutesTo: 225, minutesBack: 230, transfers: null, transfersBack: null, departAt: "2026-11-22T08:00:00+03:00", returnAt: "2026-11-29T20:00:00+03:00", nights: 7 }],
    }),
    weatherFor: async ({ points }) => ({ results: points.map(() => ({ air: { maxC: 17, rainyDays: 3, days: 8, basis: "прогноз" } })) }),
  };
  const r = await suggestDestinations({ from: "Москва", departure: "2026-11", stayNights: 7, transport: ["plane", "train"] }, deps);
  const why = r.destinations[0].why.join("; ");
  assert.match(why, /в пути туда 3 ч 45 мин; обратно 3 ч 50 мин/);
  assert.doesNotMatch(why, /прямой/);
});

test("planTrip: билеты — на всех; «с ребёнком» без возраста — вопрос; общий номер — с отдельным рядом; с животным — пометка", async () => {
  const { deps, calls } = fakeSources();
  const lodgingArgs = [];
  deps.liveLodging = async (q) => {
    lodgingArgs.push(q);
    const o = (id, amount, privateRoom) => ({ id, component: "lodging", title: id, price: { amount, currency: "RUB" }, privateRoom, live: true });
    return { offers: [o("dorm", 2000, false), o("room", 5000, true)] };
  };
  const base = { from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2, transport: ["train"] };

  const two = await planTrip({ ...base, guests: 2 }, deps);
  const [v] = two.variants;
  assert.equal(v.travelers, 2);
  assert.deepEqual([v.out.price.amount, v.back.price.amount], [1364 * 2, 1376 * 2], "билеты на двоих, а не на одного");
  assert.equal(v.totalRub, 1364 * 2 + 1376 * 2 + 2000 + 500);
  assert.match(v.out.title, /2 чел\./);
  assert.match(v.out.note, /ссылка — поиск на одного пассажира, сумма = цена места × 2/);
  assert.match(v.notes.join("; "), /кровать в общем номере; отдельный номер — room, 5000 ₽/);

  const ask = await planTrip({ ...base, children: 1 }, deps);
  assert.match(ask.ask, /Сколько лет ребёнку/);

  const family = await planTrip({ ...base, guests: 2, children: 1, childrenAges: [7], withPets: true }, deps);
  assert.deepEqual(lodgingArgs.at(-1).childrenAges, [7]);
  assert.equal(lodgingArgs.at(-1).withPets, true);
  assert.equal(family.variants[0].travelers, 3);
  assert.match(family.variants[0].out.note, /детский тариф источник не показывает/);
  assert.match(family.variants[0].notes.join("; "), /«можно с животными»/);
  assert.ok(calls);
});

test("explainVariant: почему, чем пожертвовали и риски — из данных варианта (ТЗ О4)", () => {
  const leg = (departAt, arriveAt, baggage, checkedAt) => ({ departAt, arriveAt, priceCovers: { baggage }, checkedAt });
  const cheap = {
    label: "самый дешёвый", totalRub: 30000, travelMinutes: 600,
    out: leg("2026-11-22T23:00:00+03:00", "2026-11-23T03:10:00+03:00", "только ручная кладь", "2026-10-20"),
    back: leg("2026-11-29T05:00:00+03:00", "2026-11-29T08:00:00+03:00", "ручная кладь и багаж 1 место до 23 кг", "2026-10-25"),
    lodging: { privateRoom: false, distanceKm: 18.5, freeCancelBefore: null, breakfast: true, priceCovers: { checkIn: "2026-11-23" } },
    localTransport: null,
  };
  const fast = { label: "самый быстрый", totalRub: 34500, travelMinutes: 420, out: leg("2026-11-22T10:00:00+03:00", "2026-11-22T13:00:00+03:00"), back: leg("2026-11-29T15:00:00+03:00", "2026-11-29T18:00:00+03:00"), lodging: { privateRoom: true, freeCancelBefore: "2026-11-20", breakfast: true }, localTransport: {} };
  const now = Date.parse("2026-10-26T12:00:00Z");
  const e = explainVariant(cheap, fast, { p: { breakfast: true }, checkedCount: 4, now });
  assert.deepEqual(e.why, ["самый дешёвый из 4 проверенных вариантов с жильём", "дешевле другого варианта на 4500 ₽", "жильё с завтраком, как просили"]);
  assert.deepEqual(e.sacrifices, ["дольше в дороге на 3 ч", "кровать в общем номере, а не отдельный номер", "туда только ручная кладь, багаж — за доплату"], "далеко от центра — не жертва");
  assert.deepEqual(e.risks, [
    "прилёт ночью, в 03:10 — до заселения несколько часов",
    "выезд обратно рано, в 05:00",
    "жильё без бесплатной отмены — при смене планов деньги могут не вернуть",
    "цена билетов из кэша 6 дн. назад — может измениться",
    "доезд до жилья не посчитан — его нет в сумме",
  ]);
  // Жильё взято с вечера накануне — ночной прилёт уже не риск, а довод «за».
  const eve = explainVariant({ ...cheap, lodging: { ...cheap.lodging, priceCovers: { checkIn: "2026-11-22" } } }, fast, { now });
  assert.ok(eve.why.includes("жильё с вечера накануне — при прилёте в 03:10 заселитесь сразу"));
  assert.ok(!eve.risks.some((r) => r.startsWith("прилёт ночью")));
  // Без жилья — ни «до заселения», ни «предупредите жильё».
  const noStay = explainVariant({ ...fast, out: { ...fast.out, arriveAt: "2026-11-22T23:30:00+03:00" }, lodging: null }, cheap, { now });
  assert.ok(!noStay.risks.some((r) => /жильё|заселени/.test(r)));
  const f = explainVariant(fast, cheap, { now });
  assert.deepEqual(f.sacrifices, ["дороже на 4500 ₽"]);
  assert.deepEqual(f.risks, [], "дневные рейсы, отмена есть, доезд посчитан — рисков нет");
});

test("checkConnections: прибытие, заселение, выезд и отъезд стыкуются; ночной отъезд — предупреждение, а не ошибка", () => {
  const v = (arriveAt, departAt, checkIn, checkOut, taxi = true) => ({
    out: { arriveAt }, back: { departAt }, lodging: { priceCovers: { checkIn, checkOut } }, localTransport: taxi ? {} : null,
  });
  assert.deepEqual(checkConnections(v("2026-11-22T13:00:00+03:00", "2026-11-29T15:00:00+03:00", "2026-11-22", "2026-11-29")), { errors: [], warnings: [] });
  assert.deepEqual(checkConnections(v("2026-11-22T03:10:00+03:00", "2026-11-29T15:00:00+03:00", "2026-11-21", "2026-11-29")).errors, [], "ночь накануне при раннем прилёте — не лишняя");
  assert.match(checkConnections(v("2026-11-22T13:00:00+03:00", "2026-11-29T15:00:00+03:00", "2026-11-23", "2026-11-29")).errors[0], /ночь без жилья/);
  assert.match(checkConnections(v("2026-11-22T13:00:00+03:00", "2026-11-29T15:00:00+03:00", "2026-11-22", "2026-11-30")).errors[0], /лишняя ночь/);
  const night = checkConnections(v("2026-11-22T13:00:00+03:00", "2026-11-30T00:40:00+03:00", "2026-11-22", "2026-11-29", false));
  assert.deepEqual(night.errors, []);
  assert.deepEqual(night.warnings, ["из жилья — 2026-11-29, отъезд ночью в 00:40", "доезд до жилья не посчитан"]);
  assert.match(checkConnections(v("2026-11-22T13:00:00+03:00", "2026-11-22T10:00:00+03:00", "2026-11-22", "2026-11-22")).errors[0], /обратный выезд/);
});

test("planTrip: билет туда-обратно одним заказом собирается, когда обратного билета в одну сторону нет", async () => {
  const { deps } = fakeSources();
  deps.liveFlights = async () => ({ offers: [] });
  deps.liveSchedule = async () => ({ offers: [] });
  deps.liveRoundTrips = async (q) => {
    const out = { id: "rt_out", component: "transport_out", title: "рейс туда", transport: "plane", departAt: `${q.date}T07:00:00+03:00`, arriveAt: `${q.date}T11:00:00+03:00`, price: { amount: 32218, currency: "RUB" }, priceCovers: { baggage: "только ручная кладь" }, live: true };
    const back = { id: "rt_back", component: "transport_back", title: "рейс обратно", transport: "plane", departAt: `${q.returnDate}T12:00:00+03:00`, arriveAt: `${q.returnDate}T16:00:00+03:00`, price: { amount: 0, currency: "RUB" }, priceCovers: {}, bundledWith: "rt_out", live: true };
    return { pairs: [{ out, back }] };
  };
  const r = await planTrip({ from: "Москва", to: "Анталья", dateFrom: "2026-11-01", stayNights: 7, guests: 2 }, deps);
  const [v] = r.variants;
  assert.ok(v, `пакет собран; отсеяно: ${r.checked?.join("; ")}`);
  assert.equal(v.out.price.amount, 32218 * 2, "цена пары — за двоих");
  assert.equal(v.back.price.amount, 0);
  assert.equal(v.back.bundledWith, v.out.id, "после пересчёта на двоих пара по-прежнему ссылается на свой билет туда");
  assert.equal(v.back.departAt.slice(0, 10), "2026-11-08");
});

test("planTrip: туда-обратно при ночном рейсе — ночи от прибытия; спасённый парой город не значится в отсеянном", async () => {
  const { deps } = fakeSources();
  deps.liveFlights = async () => ({ offers: [] });
  deps.liveSchedule = async () => ({ offers: [] });
  const asked = [];
  deps.liveRoundTrips = async (q) => {
    asked.push(q.returnDate);
    const out = { id: `o_${q.returnDate}`, component: "transport_out", title: "рейс туда", transport: "plane", departAt: `${q.date}T23:30:00+03:00`, arriveAt: "2026-11-02T03:30:00+03:00", price: { amount: 30000, currency: "RUB" }, priceCovers: {}, live: true };
    const back = { id: `b_${q.returnDate}`, component: "transport_back", title: "рейс обратно", transport: "plane", departAt: `${q.returnDate}T12:00:00+03:00`, arriveAt: `${q.returnDate}T16:00:00+03:00`, price: { amount: 0, currency: "RUB" }, priceCovers: {}, bundledWith: `o_${q.returnDate}`, live: true };
    return { pairs: [{ out, back }] };
  };
  const r = await planTrip({ from: "Москва", to: "Анталья", dateFrom: "2026-11-01", stayNights: 7 }, deps);
  assert.deepEqual(asked, ["2026-11-08", "2026-11-09"]);
  assert.equal(r.variants[0].back.departAt.slice(0, 10), "2026-11-09", "прилёт 02.11 + 7 ночей = обратно 09.11, а не 08.11");
  assert.ok(!r.checked.some((c) => c.startsWith("Анталья: дороги")), r.checked.join("; "));
});

test("planTrip: поезда есть, но цену не снять — причина и ссылка, а не «дороги нет» (веха 10)", async () => {
  const deps = {
    liveSchedule: async () => ({
      offers: [{ id: "t", title: "поезд 024М", transport: "train", departAt: "2026-11-21T20:00:00+03:00", arriveAt: "2026-11-22T08:00:00+03:00", price: null, sourceUrl: "https://rasp.yandex.ru/search/train/?x", note: "Расписание из Яндекс Расписаний; цену со страницы снять не удалось (Яндекс показал проверку «Вы не робот» — автоматически цену не снять) — проверь по ссылке" }],
    }),
    liveFlights: async () => ({ offers: [] }),
  };
  const r = await planTrip({ from: "Москва", to: "Казань", dateFrom: "2026-11-21", stayNights: 2, transport: ["train"] }, deps);
  assert.equal(r.variants.length, 0);
  const late = await planTrip({ from: "Москва", to: "Казань", dateFrom: "2026-11-21", stayNights: 2, transport: ["train"], arriveNotAfter: "2026-11-21T23:00:00+03:00" }, deps);
  assert.doesNotMatch(late.checked[0], /цену снять не удалось/, "поезд вне окна прибытия — не «есть, но без цены»");
  assert.match(r.checked[0], /^Казань: рейсы туда \(train\) на 2026-11-21 есть \(1\), но цену снять не удалось — Яндекс показал проверку «Вы не робот» — автоматически цену не снять; расписание и цены: https:\/\/rasp\.yandex\.ru\/search\/train\/\?x$/);
});

test("planTrip: сбой источника дороги — причиной в отсеянном, а не «рейсов нет» (ревью 2026-10-26)", async () => {
  const deps = {
    liveSchedule: async () => ({ offers: [] }),
    liveFlights: async () => ({ offers: [] }),
    liveChinaTrains: async () => ({ problem: "trip.com ответил HTTP 503", say: "trip.com сейчас не ответил." }),
  };
  const r = await planTrip({ from: "Шанхай", to: "Ханчжоу", dateFrom: "2026-11-05", stayNights: 2, transport: ["train"] }, deps);
  assert.match(r.checked[0], /дороги туда с ценой \(train\) на 2026-11-05 нет; не ответили источники: trip\.com сейчас не ответил\.$/);
  const planes = await planTrip({ from: "Шанхай", to: "Ханчжоу", dateFrom: "2026-11-05", stayNights: 2, transport: ["plane"] }, deps);
  assert.doesNotMatch(planes.checked[0], /trip\.com/, "сбой поиска поездов не касается «только самолётом»");
  const missing = await planTrip({ from: "Шанхай", to: "Ханчжоу", dateFrom: "2026-11-05", stayNights: 2, transport: ["train"] }, { ...deps, liveChinaTrains: async () => ({ problem: "404", notFound: true, say: "У trip.com нет поездов на этом маршруте." }) });
  assert.doesNotMatch(missing.checked[0], /не ответили/, "маршрута нет — не сбой");
});

test("planTrip: прошедшая дата — подсказка про ближайший такой день, а не поиск в прошлом (метрики 2026-10-26)", async () => {
  const year = Number(new Date().toISOString().slice(0, 4));
  const r = await planTrip({ from: "Екатеринбург", to: "Казань", dateFrom: `${year - 1}-01-02`, stayNights: 5 }, { today: () => `${year}-10-26` });
  assert.match(r.problem, /уже прошла/);
  assert.match(r.say, new RegExp(`это ${year + 1}-01-02`));
  const asked = [];
  const deps = { today: () => `${year}-10-26`, liveSchedule: async (q) => (asked.push(q.date), { offers: [] }), liveFlights: async () => ({ offers: [] }) };
  await planTrip({ from: "Москва", to: "Казань", dateFrom: `${year}-10-25`, dateTo: `${year}-10-27`, stayNights: 1 }, deps);
  assert.deepEqual([...new Set(asked)], [`${year}-10-26`, `${year}-10-27`], "окно, начатое вчера, ищется с сегодняшнего дня");
  asked.length = 0;
  await planTrip({ from: "Москва", to: "Казань", dateFrom: `${year}-10-20`, dateTo: `${year}-10-27`, stayNights: 1 }, deps);
  assert.deepEqual([...new Set(asked)], [`${year}-10-26`, `${year}-10-27`], "давно начатое окно не съедается пределом в прошлом");
  const back = await planTrip({ from: "Москва", to: "Казань", dateFrom: `${year}-10-20`, dateTo: `${year}-10-30`, returnDate: `${year}-10-25` }, deps);
  assert.match(back.say ?? "", /^Дата возвращения [\d-]+ уже прошла, а выезд — нет/, "прошедшая дата возвращения — своя причина, год выезда не трогаем");
});

test("ссылка Aviasales на ваш состав: взрослые, дети 2–11, младенцы до 2 (решение автора 2026-10-26)", () => {
  assert.equal(aviasalesForParty("https://www.aviasales.ru/search/TAS1509ALA1?t=x", 2, [6, 1]), "https://www.aviasales.ru/search/TAS1509ALA211?t=x");
  assert.equal(aviasalesForParty("https://www.aviasales.ru/search/MOW2111KZN23111", 2, [14]), "https://www.aviasales.ru/search/MOW2111KZN2311300", "туда-обратно: дата возвращения сохранена; 14 лет — взрослый");
  assert.equal(aviasalesForParty("https://rasp.yandex.ru/search/", 2, []), null, "не Aviasales — ссылку не трогаем");
});

test("визы: в подборе направлений визовые страны ниже и с пометкой; в варианте безвиз — «Почему», виза — «Риски» (решения автора 2026-10-26)", async () => {
  const dest = (city, countryCode, priceRub) => ({ city, countryCode, priceRub, departAt: "2026-12-01T08:00:00+03:00", returnAt: "2026-12-08T20:00:00+03:00", nights: 7, minutesTo: 240, minutesBack: 240, transfers: 0, transfersBack: 0, checkedAt: "2026-10-25" });
  const deps = {
    cheapDestinations: async () => ({ destinations: [dest("Ларнака", "CY", 20000), dest("Ереван", "AM", 25000)] }),
    weatherFor: async ({ points }) => ({ results: points.map(() => ({ air: { maxC: 20, rainyDays: 2, days: 8, basis: "среднее" } })) }),
    visaFor: async (passport, country) => (country === "CY" ? { status: "visa required", rank: 2, text: "нужна виза — оформлять заранее, одобрение не гарантировано" } : { status: "visa free", rank: 0, days: 180, text: "без визы до 180 дней" }),
  };
  const r = await suggestDestinations({ from: "Москва", departure: "2026-12", stayNights: 7 }, deps);
  assert.deepEqual(r.destinations.map((d) => d.city), ["Ереван", "Ларнака"], "дешевле, но с визой — ниже, не исключён");
  assert.match(r.destinations[1].why.join("; "), /виза \(паспорт RU\): нужна виза/);

  const v = { label: "самый дешёвый", totalRub: 1000, travelMinutes: 100, nights: 40, out: { arriveAt: "2026-12-01T12:00:00+04:00" }, back: { departAt: "2027-01-10T10:00:00+04:00" }, notes: [], visa: { status: "visa free", rank: 0, days: 30, text: "без визы до 30 дней" } };
  assert.match(explainVariant(v, null).risks.join("; "), /виза: без визы до 30 дней — а поездка дольше/);
  assert.match(explainVariant({ ...v, nights: 5 }, null).why.join("; "), /виза: без визы до 30 дней/);
  // Синяя у Passport Index Индия — в первой группе, но электронная виза — это риск, а не «Почему» (решение автора 2026-10-27).
  const india = { ...v, nights: 5, visa: { status: "e-visa", rank: 0, days: 30, text: "нужна электронная виза до 30 дней — оформить заранее" } };
  assert.match(explainVariant(india, null).risks.join("; "), /виза: нужна электронная виза/);
});

test("обратный билет в разы дороже — риск с подсказкой сдвинуть возвращение (Telegram 2026-10-26)", () => {
  const leg = (amount) => ({ price: { amount, currency: "RUB" } });
  const v = { label: "самый дешёвый", totalRub: 70000, travelMinutes: 700, nights: 10, out: { ...leg(9548), arriveAt: "2026-10-28T04:20:00+03:00" }, back: { ...leg(53506), departAt: "2026-11-07T03:55:00+03:00" }, notes: [] };
  assert.match(explainVariant(v, null).risks.join("; "), /обратный билет в 6 раз дороже — на эту дату дешёвых рейсов в кэше нет/);
  assert.doesNotMatch(explainVariant({ ...v, back: { ...v.back, bundledWith: "x" } }, null).risks.join("; "), /обратный билет/, "туда-обратно одним билетом — не тот случай");
});

test("подбор по диапазону месяцев: погода — на месяц самого варианта (ревью 2026-10-26)", async () => {
  const dest = (city, departAt) => ({ city, countryCode: "TR", priceRub: 20000, departAt, returnAt: departAt, nights: 7, minutesTo: 300, minutesBack: 300, transfers: 0, transfersBack: 0, coordinates: { lat: 36, lon: 30 } });
  const windows = [];
  const deps = {
    cheapDestinations: async () => ({ destinations: [dest("Анталья", "2026-11-08T08:00:00+03:00"), dest("Аланья", "2026-12-08T08:00:00+03:00")] }),
    weatherFor: async ({ points, dateFrom }) => (windows.push(dateFrom), { results: points.map(() => ({ air: { maxC: dateFrom.startsWith("2026-12") ? 18 : 22, rainyDays: 1, days: 30, basis: "среднее" } })) }),
  };
  const r = await suggestDestinations({ from: "Казань", departure: "2026-11", departureUntil: "2027-01-01", stayNights: 7 }, deps);
  assert.deepEqual(r.destinations.map((d) => d.weather.air.maxC), [22, 18], "у декабрьского — декабрьская погода");
  assert.deepEqual([...new Set(windows.map((w) => w.slice(0, 7)))].sort(), ["2026-11", "2026-12"]);
});

test("разное жильё под части поездки: курорт «всё включено» и дешёвое подряд, сумма и состыковки (просьба автора 2026-10-26)", async () => {
  assert.deepEqual(segmentsOf([{ nights: 2, style: "resort" }, { nights: 4, style: "budget" }, { nights: 9 }], 10, "Анталья", "2026-11-08").map((x) => [x.nights, x.checkIn, x.style]), [
    [2, "2026-11-08", "resort"], [4, "2026-11-10", "budget"], [4, "2026-11-14", null],
  ], "последняя часть добирает ночи до поездки");
  const leg = (id, departAt, arriveAt) => ({ id, title: `рейс ${id}`, transport: "plane", departAt, arriveAt, price: { amount: 10000, currency: "RUB" }, priceCovers: {}, sourceUrl: "https://www.aviasales.ru/", live: true });
  const asked = [];
  const deps = {
    liveSchedule: async () => ({ offers: [] }),
    liveFlights: async (q) => ({ offers: [q.component === "transport_out" ? leg("o", `${q.date}T08:00:00+03:00`, `${q.date}T12:00:00+03:00`) : leg("b", `${q.date}T16:00:00+03:00`, `${q.date}T20:00:00+03:00`)] }),
    liveLodging: async (q) => {
      asked.push(q);
      const out = new Date(Date.parse(q.checkIn) + q.nights * 86_400_000).toISOString().slice(0, 10);
      const resort = q.stars === 5;
      if (resort && q.allInclusive) return { offers: [] }; // «всё включено» в выдаче нет — должен быть курорт без него
      return { offers: [{ id: `h${q.checkIn}${resort}`, title: resort ? "Курорт" : "Хостел", price: { amount: resort ? 30000 : 3000, currency: "RUB" }, privateRoom: true, meal: resort ? ["breakfast"] : [], priceCovers: { checkIn: q.checkIn, checkOut: out, nights: q.nights }, sourceUrl: "https://ostrovok.ru/", live: true }] };
    },
    findCity: async () => ({ coordinates: { lat: 36.9, lon: 30.7 } }),
    airportCoordinates: async () => null,
    liveTaxi: async () => ({ problem: "тест", say: "доезд не посчитать" }),
    placesForGoal: async () => ({ places: [] }),
  };
  const r = await planTrip({ from: "Казань", to: "Анталья", dateFrom: "2026-11-08", stayNights: 6, stays: [{ nights: 2, style: "resort" }, { nights: 4, style: "budget" }] }, deps);
  const [v] = r.variants;
  assert.equal(v.lodging.title, "Курорт");
  assert.deepEqual(v.moreStays.map((l) => [l.title, l.priceCovers.checkIn]), [["Хостел", "2026-11-10"]]);
  assert.equal(v.totalRub, 20000 + 30000 + 3000);
  assert.match(v.notes.join("; "), /«всё включено» среди пятизвёздочных у моря с бассейном не нашлось/);
  assert.deepEqual(checkConnections(v).errors, []);
  assert.deepEqual(asked.filter((q) => q.stars === 5).map((q) => [q.beachDistance, q.pool, Boolean(q.allInclusive)]), [[500, true, true], [500, true, false]]);
  assert.match(v.notes.join("; "), /доезд при нескольких отелях не посчитан/);
  const many = await planTrip({ from: "Казань", to: "Анталья", dateFrom: "2026-11-08", stayNights: 2, stays: [{ nights: 1 }, { nights: 1 }, { nights: 1 }] }, deps);
  assert.match(many.checked.join("; "), /частей жилья \(3\) больше, чем ночей \(2\)/);
  const away = await planTrip({ from: "Казань", to: "Анталья", dateFrom: "2026-11-08", stayNights: 4, stays: [{ nights: 2, city: "Кемер" }, { nights: 2 }] }, deps);
  assert.match(away.variants[0].notes.join("; "), /переезд Анталья → Кемер к 08\.11\.2026[\s\S]*переезд Кемер → Анталья к 10\.11\.2026/);
  const gap = { ...v, moreStays: [{ ...v.moreStays[0], priceCovers: { ...v.moreStays[0].priceCovers, checkIn: "2026-11-11" } }] };
  assert.match(checkConnections(gap).errors.join("; "), /выезд 2026-11-10, а заезд 2026-11-11 — ночь без жилья/);
});

test("северное сияние: только Мурманск и Кировск из кэша, с оговоркой о погоде и Териберкой (решение автора 2026-10-27)", async () => {
  const dest = (code, city, priceRub) => ({ code, city, countryCode: code === "MSQ" ? "BY" : "RU", priceRub, departAt: "2026-11-28T08:00:00+03:00", returnAt: "2026-12-01T20:00:00+03:00", nights: 3, minutesTo: 120, minutesBack: 120, transfers: 0, transfersBack: 0, checkedAt: "2026-10-26" });
  const deps = {
    cheapDestinations: async () => ({ destinations: [dest("MSQ", "Минск", 7529), dest("MMK", "Мурманск", 10206), dest("ARH", "Архангельск", 12253)] }),
    weatherFor: async ({ points }) => ({ results: points.map(() => ({ air: { maxC: -5, rainyDays: 3, days: 4, basis: "среднее" } })) }),
  };
  const r = await suggestDestinations({ from: "Москва", departure: "2026-11-28", stayNights: 3, goal: "aurora" }, deps);
  assert.deepEqual(r.destinations.map((d) => d.city), ["Мурманск"], "Минск дешевле, но сияния там нет");
  assert.match(r.destinations[0].why.join("; "), /тёмной ясной ночью[\s\S]*Териберка — от Мурманска/);
  const none = await suggestDestinations({ from: "Москва", departure: "2026-11-28", stayNights: 3, goal: "aurora" }, { ...deps, cheapDestinations: async () => ({ destinations: [dest("MSQ", "Минск", 7529)] }) });
  assert.match(none.checked[0], /под северное сияние/);
});

test("planTrip: с датой возвращения позже выезда вариант с приездом в день возвращения не предлагается (демо 2026-10-27)", async () => {
  const { deps } = fakeSources();
  const schedule = deps.liveSchedule;
  deps.liveSchedule = async (q) =>
    q.from === "Ташкент" && q.to === "Шымкент"
      ? { offers: [leg("slow_out", "transport_out", "Ташкент", "Шымкент", "2026-09-15T19:45:00+05:00", "2026-09-17T12:00:00+05:00", 500)] }
      : schedule(q);
  const r = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", returnDate: "2026-09-17" }, deps);
  assert.ok(r.variants?.length > 0, JSON.stringify(r).slice(0, 300));
  assert.ok(r.variants.every((v) => v.out.id !== "slow_out" && v.nights > 0), "дешёвый поезд без ночи отброшен");
  assert.match(r.checked.join("; "), /приезжают в день возвращения 2026-09-17 — ночевать некогда/);
});

test("planTrip: «не дальше N км» доходит до поиска жилья (прод 2026-10-27: «в центре» терялось)", async () => {
  const { deps } = fakeSources();
  const asked = [];
  const lodging = deps.liveLodging;
  deps.liveLodging = async (q) => (asked.push(q), lodging(q));
  await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2, maxDistanceKm: 3 }, deps);
  assert.ok(asked.length > 0 && asked.every((q) => q.maxDistanceKm === 3), JSON.stringify(asked));
});

test("planMove: переезд — дорога только туда, жильё на срок, бюджет в долларах переводит код (Telegram 2026-10-27)", async () => {
  const { deps } = fakeSources();
  const asked = [];
  deps.liveLodging = async (q) => (asked.push(q), {
    offers: [
      { id: "bed", component: "lodging", title: "Хостел — кровать в общем номере", price: { amount: 9000, currency: "RUB" }, privateRoom: false },
      { id: "flat", component: "lodging", title: "Апартаменты в центре", price: { amount: 40000, currency: "RUB" }, privateRoom: true },
      { id: "lux", component: "lodging", title: "Люкс", price: { amount: 90000, currency: "RUB" }, privateRoom: true },
    ].filter((o) => !q.privateRoomOnly || o.privateRoom),
  });
  deps.rateToRub = async (c) => (c === "USD" ? { rate: 100, cbr: 97, code: "USD", date: "27.10.2026" } : { problem: "нет курса", say: "нет курса" });
  const r = await planMove({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", nights: 30, privateRoomOnly: true, maxLodgingTotal: { amount: 500, currency: "USD" } }, deps);
  assert.equal(r.problem, undefined, r.say);
  assert.equal(r.out.component, "transport_out");
  assert.equal(r.lodging.id, "flat", "дешевле бюджета 50 000 ₽ и отдельный");
  assert.equal(r.budget.rub, 50000);
  assert.equal(asked[0].nights, 30);
  assert.equal(asked[0].checkIn, r.out.arriveAt.slice(0, 10), "жильё с дня прибытия");
  const early = { ...deps, liveSchedule: async (x) => ({ offers: x.from === "Ташкент" ? [{ ...(await deps.liveSchedule(x)).offers[0], departAt: "2026-09-14T22:00:00+05:00", arriveAt: "2026-09-15T04:30:00+05:00" }] : [] }) };
  asked.length = 0;
  const e1 = await planMove({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", nights: 10 }, early);
  assert.match(e1.notes.join("; "), /прибытие в 04:30 — бронировать ли жильё с вечера накануне/);
  assert.equal(asked.at(-1).checkIn, "2026-09-15");
  await planMove({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", nights: 10, nightBefore: true }, early);
  assert.equal(asked.at(-1).checkIn, "2026-09-14", "с ночи накануне");
  assert.equal(r.totalRub, r.out.price.amount + 40000);
  const tight = await planMove({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", privateRoomOnly: true, maxLodgingTotal: { amount: 100, currency: "USD" } }, deps);
  assert.equal(tight.lodging, null);
  assert.match(tight.checked.join("; "), /дороже бюджета 10000 ₽/);
  assert.match((await planMove({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", nights: 45 }, deps)).problem, /до 30|1 до 30/);
  deps.liveLodging = async () => ({ problem: "живой сервис: таймаут", say: "Живой источник сбоит — повтори чуть позже." });
  const down = await planMove({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15" }, deps);
  assert.equal(down.lodgingFailed, true, "сбой источника — не «жилья нет»");
  assert.match(down.checked.join("; "), /жильё не загрузилось/);
});

test("rentalLinks: только с RENTALS=on; Россия — Суточно.ру и Авито на месяц, заграница — Booking (решение автора 2026-10-27)", () => {
  const q = { city: "Казань", countryCode: "RU", checkIn: "2026-11-10", nights: 30, guests: 1 };
  assert.deepEqual(rentalLinks(q, {}), [], "по умолчанию — только Ostrovok");
  const [sut, avito] = rentalLinks(q, { RENTALS: "on" });
  assert.equal(sut.name, "Суточно.ру");
  assert.match(sut.url, /^https:\/\/sutochno\.ru\/front\/searchapp\/search\?term=%D0%9A.*occupied=2026-11-10%3B2026-12-10&guests_adults=1$/);
  assert.equal(avito.url, "https://www.avito.ru/kazan/kvartiry/sdam/na_dlitelnyy_srok-ASgBAgICAkSSA8gQ8AeQUg");
  assert.equal(rentalLinks({ ...q, nights: 7 }, { RENTALS: "on" }).length, 1, "на неделю Авито не нужен");
  assert.deepEqual(rentalLinks({ ...q, countryCode: undefined }, { RENTALS: "on" }).map((x) => x.name), ["Суточно.ру (по России)", "Авито, на длительный срок", "Booking"], "страна неизвестна — все");
  const [abroad] = rentalLinks({ ...q, city: "Белград", countryCode: "RS" }, { RENTALS: "on" });
  assert.equal(abroad.name, "Booking");
  assert.match(abroad.url, /ss=%D0%91.*checkin=2026-11-10&checkout=2026-12-10&group_adults=1&no_rooms=1&nflt=ht_id%3D201$/);
});

test("planTrip: стыковка через узлы (П1) — поезд до Казани, рейс в Шанхай, поезд в Ханчжоу дешевле прямого; доезд в сумме", async () => {
  // По поездке автора: Екатеринбург → Ханчжоу прямым ≈ 65 тыс. ₽, через Казань и Шанхай — ≈ 41 тыс. ₽ плюс поезда.
  const plane = (id, c, from, to, dep, arr, amount) => ({ ...leg(id, c, from, to, dep, arr, amount, "только ручная кладь"), departureAirport: "DEP", arrivalAirport: "ARR" });
  const flights = {
    "Екатеринбург|Ханчжоу|2026-12-01": plane("direct_out", "transport_out", "Екатеринбург", "Ханчжоу", "2026-12-01T10:00:00+05:00", "2026-12-01T22:00:00+08:00", 65000),
    "Казань|Шанхай|2026-12-01": plane("kzn_sha", "transport_out", "Казань", "Шанхай", "2026-12-01T20:00:00+03:00", "2026-12-02T09:00:00+08:00", 41000),
    "Ханчжоу|Екатеринбург|2026-12-07": plane("direct_back", "transport_back", "Ханчжоу", "Екатеринбург", "2026-12-07T12:00:00+08:00", "2026-12-07T20:00:00+05:00", 60000),
    "Шанхай|Казань|2026-12-08": plane("sha_kzn", "transport_back", "Шанхай", "Казань", "2026-12-08T13:00:00+08:00", "2026-12-08T20:00:00+03:00", 30000),
  };
  const trains = {
    "Екатеринбург|Казань|2026-12-01": leg("svx_kzn", "transport_out", "Екатеринбург", "Казань", "2026-12-01T00:30:00+05:00", "2026-12-01T13:00:00+03:00", 3500),
    "Шанхай|Ханчжоу|2026-12-02": leg("sha_hgh", "transport_out", "Шанхай", "Ханчжоу", "2026-12-02T12:00:00+08:00", "2026-12-02T13:00:00+08:00", 1200),
    "Ханчжоу|Шанхай|2026-12-08": leg("hgh_sha", "transport_back", "Ханчжоу", "Шанхай", "2026-12-08T07:00:00+08:00", "2026-12-08T08:00:00+08:00", 1200),
    "Казань|Екатеринбург|2026-12-08": leg("kzn_svx", "transport_back", "Казань", "Екатеринбург", "2026-12-08T23:00:00+03:00", "2026-12-09T13:00:00+05:00", 3500),
  };
  const asked = [];
  const deps = {
    liveFlights: async (q) => (asked.push(`${q.from}|${q.to}`), { offers: [flights[`${q.from}|${q.to}|${q.date}`]].filter(Boolean) }),
    liveSchedule: async (q) => ({ offers: [trains[`${q.from}|${q.to}|${q.date}`]].filter(Boolean) }),
    liveLodging: async (q) => ({ offers: [{ id: `h_${q.checkIn}`, component: "lodging", title: "Отель", privateRoom: true, price: { amount: 3000 * q.nights, currency: "RUB" }, priceCovers: { checkIn: q.checkIn, checkOut: addDaysT(q.checkIn, q.nights) }, live: true }] }),
    findCity: async (name) => ({ coordinates: name === "Екатеринбург" ? { lat: 56.84, lon: 60.6 } : { lat: 30.27, lon: 120.15 } }),
    airportCitiesNear: async () => ({ cities: [{ name: "Шанхай", countryCode: "CN", km: 165 }] }),
    airportCoordinates: async () => null,
    liveTaxi: async () => ({ say: "нет тарифа" }),
  };
  const r = await planTrip({ from: "Екатеринбург", to: "Ханчжоу", dateFrom: "2026-12-01", stayNights: 6 }, deps);
  const [cheap, fast] = r.variants;
  assert.deepEqual(cheap.out.legs.map((l) => l.id), ["svx_kzn", "kzn_sha", "sha_hgh"]);
  assert.deepEqual(cheap.back.legs.map((l) => l.id), ["hgh_sha", "sha_kzn", "kzn_svx"]);
  assert.deepEqual(cheap.out.via, ["Казань", "Шанхай"]);
  assert.equal(cheap.out.price.amount + cheap.back.price.amount, 3500 + 41000 + 1200 + 1200 + 30000 + 3500, "доезд до узлов — в сумме (С1)");
  assert.equal(fast.out.id, "direct_out", "прямой — самый быстрый, его тоже показываем (С2)");
  assert.match(cheap.why.join("; "), /стыковка через узлы Казань и Шанхай/);
  assert.match(cheap.risks.join("; "), /билеты стыковки отдельные/);
  assert.deepEqual(checkConnections(cheap).errors, []);
  assert.ok(asked.includes("Казань|Шанхай") && !asked.includes("Екатеринбург|Екатеринбург"));
  // Пересадка меньше часа — ошибка состыковки.
  const tight = { ...cheap, out: { ...cheap.out, legs: [cheap.out.legs[0], { ...cheap.out.legs[1], departAt: "2026-12-01T13:30:00+03:00" }, cheap.out.legs[2]] } };
  assert.match(checkConnections(tight).errors.join("; "), /меньше часа/);
  // Запас после международного прилёта (решение автора 2026-10-27): час на паспортный контроль + дорога до вокзала по OSRM.
  trains["Шанхай|Ханчжоу|2026-12-02"] = { ...trains["Шанхай|Ханчжоу|2026-12-02"], departAt: "2026-12-02T10:45:00+08:00", arriveAt: "2026-12-02T11:45:00+08:00" };
  const withRoad = (min) => ({ ...deps, airportCoordinates: async () => [121.8, 31.14], routeCost: async () => ({ minutes: min }) });
  const roomy = await planTrip({ from: "Екатеринбург", to: "Ханчжоу", dateFrom: "2026-12-01", stayNights: 6 }, withRoad(40));
  assert.ok(roomy.variants.some((v) => v.out.legs?.at(-1).id === "sha_hgh"), "1 ч 45 мин после прилёта ≥ 60 + 40 мин — успевает");
  assert.match(roomy.variants.find((v) => v.out.legs).out.note, /час на паспортный контроль/);
  const tight2 = await planTrip({ from: "Екатеринбург", to: "Ханчжоу", dateFrom: "2026-12-01", stayNights: 6 }, withRoad(60));
  assert.ok(!tight2.variants.some((v) => v.out.legs?.at(-1).id === "sha_hgh"), "60 + 60 мин — на поезд через 1 ч 45 мин не успеть");
  // Поезд к рейсу — только накануне выезда, раньше окна: такую цепочку не берём.
  const early = trains["Екатеринбург|Казань|2026-12-01"];
  delete trains["Екатеринбург|Казань|2026-12-01"];
  trains["Екатеринбург|Казань|2026-11-30"] = { ...early, departAt: "2026-11-30T23:00:00+05:00", arriveAt: "2026-12-01T11:30:00+03:00" };
  const windowed = await planTrip({ from: "Екатеринбург", to: "Ханчжоу", dateFrom: "2026-12-01", stayNights: 6 }, deps);
  assert.ok(windowed.variants.every((v) => !(v.out.legs ?? []).some((l) => l.departAt < "2026-12-01")), "поездка не начинается раньше окна выезда");
  // Через узел дороже прямого — узлы не показываем.
  flights["Казань|Шанхай|2026-12-01"] = plane("kzn_sha", "transport_out", "Казань", "Шанхай", "2026-12-01T20:00:00+03:00", "2026-12-02T09:00:00+08:00", 64000);
  flights["Шанхай|Казань|2026-12-08"] = plane("sha_kzn", "transport_back", "Шанхай", "Казань", "2026-12-08T13:00:00+08:00", "2026-12-08T20:00:00+03:00", 59000);
  const plain = await planTrip({ from: "Екатеринбург", to: "Ханчжоу", dateFrom: "2026-12-01", stayNights: 6 }, deps);
  assert.ok(plain.variants.every((v) => !v.out.legs && !v.back.legs));
});

test("planTrip: до курорта — автобус по расписанию без цены, если прямой дороги с ценой нет (Telegram 2026-10-28: Шерегеш)", async () => {
  const plane = (id, c, from, to, dep, arr, amount) => ({ ...leg(id, c, from, to, dep, arr, amount, "только ручная кладь"), departureAirport: "DEP", arrivalAirport: "ARR" });
  const bus = (id, c, from, to, dep, arr) => ({ ...leg(id, c, from, to, dep, arr, 0), title: `автобус ${id}, ${from} → ${to}`, transport: "bus", price: null });
  const flights = {
    "Екатеринбург|Новокузнецк|2027-02-01": plane("svx_noz", "transport_out", "Екатеринбург", "Новокузнецк", "2027-02-01T00:00:00+05:00", "2027-02-01T04:00:00+07:00", 7800),
    "Новокузнецк|Екатеринбург|2027-02-08": plane("noz_svx", "transport_back", "Новокузнецк", "Екатеринбург", "2027-02-08T19:00:00+07:00", "2027-02-08T20:00:00+05:00", 7800),
  };
  const buses = {
    "Новокузнецк|Шерегеш|2027-02-01": [bus("502Н", "transport_out", "Новокузнецк", "Шерегеш", "2027-02-01T06:30:00+07:00", "2027-02-01T09:30:00+07:00"), bus("506Н", "transport_out", "Новокузнецк", "Шерегеш", "2027-02-01T11:00:00+07:00", "2027-02-01T14:05:00+07:00")],
    "Шерегеш|Новокузнецк|2027-02-08": [bus("503Н", "transport_back", "Шерегеш", "Новокузнецк", "2027-02-08T07:00:00+07:00", "2027-02-08T10:00:00+07:00"), bus("509Н", "transport_back", "Шерегеш", "Новокузнецк", "2027-02-08T12:00:00+07:00", "2027-02-08T15:00:00+07:00")],
  };
  const deps = {
    liveFlights: async (q) => ({ offers: [flights[`${q.from}|${q.to}|${q.date}`]].filter(Boolean) }),
    liveSchedule: async (q) => ({ offers: buses[`${q.from}|${q.to}|${q.date}`] ?? [] }),
    liveLodging: async (q) => ({ offers: [{ id: `h_${q.checkIn}`, component: "lodging", title: "Отель", privateRoom: true, price: { amount: 3000 * q.nights, currency: "RUB" }, priceCovers: { checkIn: q.checkIn, checkOut: addDaysT(q.checkIn, q.nights) }, live: true }] }),
    findCity: async (name) => ({ coordinates: name === "Екатеринбург" ? { lat: 56.84, lon: 60.6 } : { lat: 52.96, lon: 87.98 } }),
    airportCitiesNear: async () => ({ cities: [{ name: "Новокузнецк", countryCode: "RU", km: 120 }] }),
    airportCoordinates: async () => null,
    liveTaxi: async () => ({ say: "нет тарифа" }),
  };
  const r = await planTrip({ from: "Екатеринбург", to: "Шерегеш", dateFrom: "2027-02-01", stayNights: 7 }, deps);
  const v = r.variants[0];
  assert.ok(v, "поездка собрана, а не «наземной дороги с ценой нет»");
  assert.deepEqual(v.out.legs.map((l) => l.id), ["svx_noz", "502Н"], "после прилёта — ближайший автобус");
  assert.deepEqual(v.back.legs.map((l) => l.id), ["509Н", "noz_svx"], "к рейсу — самый поздний, что успевает");
  assert.equal(v.out.price.amount + v.back.price.amount, 7800 * 2, "автобус без цены в сумму не входит");
  assert.equal(v.totalRub, 7800 * 2 + 3000 * 7, "итог — билеты и жильё, без автобуса и без штрафов сортировки");
  assert.match(v.risks.join("; "), /автобус 502Н, автобус 509Н — цену источник не даёт, в итог не входит/);
  // Жёсткий бюджет — неизвестная цена его не проходит: такую цепочку не собираем (ревью Codex).
  const capped = await planTrip({ from: "Екатеринбург", to: "Шерегеш", dateFrom: "2027-02-01", stayNights: 7, maxTotalRub: 100000 }, deps);
  assert.ok(capped.variants.every((x) => ![...(x.out.legs ?? []), ...(x.back.legs ?? [])].some((l) => l.price === null)));
  // Прямая с ценой только туда — туда автобус без цены не берём, обратно (прямой нет) — берём.
  flights["Екатеринбург|Шерегеш|2027-02-01"] = plane("direct_out1", "transport_out", "Екатеринбург", "Шерегеш", "2027-02-01T10:00:00+05:00", "2027-02-01T15:00:00+07:00", 20000);
  const oneWay = await planTrip({ from: "Екатеринбург", to: "Шерегеш", dateFrom: "2027-02-01", stayNights: 7 }, deps);
  assert.ok(oneWay.variants.every((x) => !(x.out.legs ?? []).some((l) => l.price === null)), "туда есть прямая с ценой");
  // Прямая дорога с ценой есть — цепочку без части цены не собираем: она выглядела бы дешевле прямой.
  flights["Екатеринбург|Шерегеш|2027-02-01"] = plane("direct_out", "transport_out", "Екатеринбург", "Шерегеш", "2027-02-01T10:00:00+05:00", "2027-02-01T15:00:00+07:00", 20000);
  flights["Шерегеш|Екатеринбург|2027-02-08"] = plane("direct_back", "transport_back", "Шерегеш", "Екатеринбург", "2027-02-08T10:00:00+07:00", "2027-02-08T11:00:00+05:00", 20000);
  const withDirect = await planTrip({ from: "Екатеринбург", to: "Шерегеш", dateFrom: "2027-02-01", stayNights: 7 }, deps);
  assert.ok(withDirect.variants.every((x) => !(x.out.legs ?? []).some((l) => l.price === null)));
});

test("planTrip: жильё не нашлось ни у одного варианта — ссылки на аренду с датами той части (решение автора 2026-10-27)", async () => {
  const { deps } = fakeSources();
  const env = process.env.RENTALS;
  process.env.RENTALS = "on";
  try {
    const r = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2 }, { ...deps, liveLodging: async () => ({ offers: [], region: { countryCode: "KZ" } }) });
    assert.equal(r.variants.length, 0);
    assert.match(r.rentals[0].url, /checkin=2026-09-15&checkout=2026-09-17/, "даты — фактического заезда, а не окна выезда");
    const found = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2, maxTotalRub: 1 }, deps);
    assert.deepEqual(found.rentals, [], "жильё есть, не прошёл бюджет — аренду не предлагаем");
  } finally {
    if (env === undefined) delete process.env.RENTALS;
    else process.env.RENTALS = env;
  }
});

test("planTrip: источник жилья не ответил — пометка сбоя, а не «ослабь бюджет»; пустая выдача и ошибки параметров — не сбой (Telegram 2026-10-28)", async () => {
  const { deps } = fakeSources();
  let calls = 0;
  const down = async () => (calls++, { problem: "таймаут", say: "Не получилось загрузить выдачу жилья Ostrovok.", sourceDown: true });
  const r = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2, maxTotalRub: 50000 }, { ...deps, liveLodging: down });
  assert.deepEqual([r.variants.length, r.lodgingDown, calls], [0, "сервис жилья (Ostrovok) не ответил", 1], "без повтора и без захода за остальных кандидатов: выдача ждёт до 150 с");
  const empty = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2 }, { ...deps, liveLodging: async () => ({ problem: "выдача Ostrovok пуста дважды", say: "Ostrovok не показал ни одного отеля" }) });
  assert.equal(empty.lodgingDown, undefined, "пустая выдача — ослабить условия как раз нужно");
  const invalid = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2 }, { ...deps, liveLodging: async () => ({ problem: "nights — целое от 1 до 30", say: "Не понял, на сколько ночей нужно жильё." }) });
  assert.equal(invalid.lodgingDown, undefined);
  // Отдельный номер по умолчанию не уложился — флаг для вопроса про кровать; с детьми и «отель» (privateRoomOnly: true) — нет.
  const room = (q) => planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2, ...q }, { ...deps, liveLodging: async () => ({ offers: [] }) });
  assert.equal((await room({})).privateRoomBlocked, true);
  assert.equal((await room({ privateRoomOnly: true })).privateRoomBlocked, undefined);
  assert.equal((await room({ children: 1, childrenAges: [5] })).privateRoomBlocked, undefined);
});

test("planTrip: отдельный номер по умолчанию, кровать в общем номере — только по согласию (решение 2026-10-28: койка на 12 на новогодние)", async () => {
  const { deps } = fakeSources();
  const asked = [];
  const spy = async (a) => (asked.push(a.privateRoomOnly), deps.liveLodging(a));
  await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2 }, { ...deps, liveLodging: spy });
  await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2, privateRoomOnly: false }, { ...deps, liveLodging: spy });
  assert.deepEqual([...new Set(asked)], [true, false]);
  const empty = await planTrip({ from: "Ташкент", to: "Шымкент", dateFrom: "2026-09-15", stayNights: 2 }, { ...deps, liveLodging: async () => ({ offers: [] }) });
  assert.match(empty.checked.join("; "), /отдельный номер не нашлось/, "модель видит, что фильтр включил код, и может спросить про кровать");
});
