#!/usr/bin/env node
// Самопроверка src/sources.mjs — без сети и без ключей.
// Сеть подменяется вручную (глобальный fetch), реальные числа берутся из
// scenarios/reference-v1.json: координаты плеча такси «отель ↔ место встречи»
// и его тариф записаны в offers[].note сценария spb_ekb_business_trip.
//   node src/sources.test.mjs
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { routeCost, departureBoard, nearbyDates, placesForGoal, weatherFor, weatherWindows, valuesInWindow } from "./sources.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const reference = JSON.parse(
  readFileSync(join(here, "..", "scenarios", "reference-v1.json"), "utf8"),
);
const businessTrip = reference.scenarios.find((s) => s.id === "spb_ekb_business_trip");
const hangzhouTrip = reference.scenarios.find((s) => s.id === "ekb_hangzhou_via_kazan");
assert.ok(businessTrip && hangzhouTrip, "в reference-v1.json должны быть оба известных сценария");

const originalFetch = globalThis.fetch;
const restoreFetch = () => {
  globalThis.fetch = originalFetch;
};

// Подмена fetch: считает вызовы и отдаёт то, что скажет impl, — реальная сеть недостижима.
function stubFetch(impl) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return impl(url, opts);
  };
  return calls;
}
// fetch, который обязан остаться нетронутым — так проверяем, что невалидный вход
// отсекается до похода в сеть, а не после неудачного запроса.
function poisonFetch() {
  globalThis.fetch = async () => {
    throw new Error("fetch не должен вызываться для этого случая");
  };
}
const okJson = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const brokenJson = (status) => ({ ok: status >= 200 && status < 300, status, json: async () => { throw new Error("не JSON"); } });

afterEach(restoreFetch); // подмена fetch не должна пережить свою проверку, даже упавшую

// ---- routeCost ----
// Тариф и координаты — из note предложения taxi_ekb_estimate (плечо «отель ↔ место
// встречи»): минимум 95 ₽ (включены 1 км и 3 мин), далее 16 ₽/км и 6 ₽/мин.
const taxiTariff = { base: 95, includedKm: 1, includedMin: 3, perKm: 16, perMin: 6 };
const meetingCoordUrl = new URL(businessTrip.offers.find((o) => o.id === "tea_rose_hotel").distanceSource);
const [hotelCoord, meetingCoord] = meetingCoordUrl.pathname
  .split("/driving/")[1]
  .split(";")
  .map((pair) => pair.split(",").map(Number));

await test("routeCost: битые координаты не доходят до сети", async () => {
  poisonFetch();
  const r = await routeCost({ from: [60], to: meetingCoord, tariff: taxiTariff });
  assert.equal(r.rub, undefined);
  assert.match(r.problem, /from\/to/);
  assert.ok(r.say);
});

await test("routeCost: нечисловые координаты не доходят до сети", async () => {
  poisonFetch();
  const r = await routeCost({ from: ["60.6", "56.8"], to: meetingCoord, tariff: taxiTariff });
  assert.match(r.problem, /from\/to/);
});

await test("routeCost: неполный тариф не доходит до сети", async () => {
  poisonFetch();
  const { perMin, ...brokenTariff } = taxiTariff;
  const r = await routeCost({ from: hotelCoord, to: meetingCoord, tariff: brokenTariff });
  assert.match(r.problem, /tariff/);
  assert.ok(r.say.includes("тариф"));
});

await test("routeCost: сеть недоступна — ошибка как данные, не исключение", async () => {
  stubFetch(() => {
    throw new Error("network down");
  });
  const r = await routeCost({ from: hotelCoord, to: meetingCoord, tariff: taxiTariff });
  assert.match(r.problem, /OSRM не ответил/);
  assert.match(r.problem, /network down/);
  assert.ok(r.say);
  assert.equal(r.rub, undefined);
});

await test("routeCost: OSRM отвечает HTTP-ошибкой", async () => {
  stubFetch(() => okJson(503, {}));
  const r = await routeCost({ from: hotelCoord, to: meetingCoord, tariff: taxiTariff });
  assert.match(r.problem, /HTTP 503/);
});

await test("routeCost: OSRM отвечает не JSON", async () => {
  stubFetch(() => brokenJson(200));
  const r = await routeCost({ from: hotelCoord, to: meetingCoord, tariff: taxiTariff });
  assert.match(r.problem, /не JSON/);
});

await test("routeCost: OSRM не построил маршрут", async () => {
  stubFetch(() => okJson(200, { code: "NoRoute", routes: [] }));
  const r = await routeCost({ from: hotelCoord, to: meetingCoord, tariff: taxiTariff });
  assert.match(r.problem, /не построил маршрут/);
  assert.match(r.problem, /NoRoute/);
});

await test("routeCost: формула сходится с ценой из снимка (191 ₽ за плечо)", async () => {
  // Реальный ответ OSRM для координат tea_rose_hotel.distanceSource (проверено на живом сервисе
  // 2026-10-25): distance 4994.4 м, duration 501.7 с. Ровно на этих числах в снимке сошлось 191 ₽.
  const calls = stubFetch(() => okJson(200, { code: "Ok", routes: [{ distance: 4994.4, duration: 501.7 }] }));
  const r = await routeCost({ from: hotelCoord, to: meetingCoord, tariff: taxiTariff });
  assert.equal(calls.length, 1);
  assert.ok(Math.abs(r.km - 4.9944) < 1e-6, `km = ${r.km}`);
  assert.ok(Math.abs(r.minutes - 8.361666667) < 1e-6, `minutes = ${r.minutes}`);
  assert.equal(Math.round(r.rub), 191, `rub = ${r.rub}`);
  assert.equal(r.approximate, true);
  assert.equal(r.sourceUrl, calls[0].url, "sourceUrl обязан быть тем же запросом, что реально ушёл в OSRM");
});

await test("routeCost: маршрут короче включённых км/минут — платишь base, а не меньше", async () => {
  stubFetch(async () => okJson(200, { code: "Ok", routes: [{ distance: 300, duration: 60 }] }));
  const r = await routeCost({
    from: [60.6, 56.8],
    to: [60.61, 56.81],
    tariff: { base: 95, includedKm: 1, includedMin: 3, perKm: 16, perMin: 6 },
  });
  assert.equal(r.rub, 95);
});

// ---- departureBoard ----

await test("departureBoard: пустой iata не доходит до сети", async () => {
  poisonFetch();
  const r = await departureBoard({ iata: "   ", date: "2026-09-21" });
  assert.match(r.problem, /iata/);
});

await test("departureBoard: битая дата не доходит до сети", async () => {
  poisonFetch();
  const r = await departureBoard({ iata: "SVX", date: "2026-13-40" });
  assert.match(r.problem, /date/);
});

await test("departureBoard: без ключа — ошибка как данные, сеть не трогаем", async () => {
  poisonFetch();
  delete process.env.YANDEX_RASP_API_KEY;
  const r = await departureBoard({ iata: "SVX", date: "2026-09-21" });
  assert.match(r.problem, /YANDEX_RASP_API_KEY/);
  assert.match(r.say, /ключ/);
});

await test("departureBoard: сеть недоступна", async () => {
  process.env.YANDEX_RASP_API_KEY = "test-key";
  stubFetch(() => {
    throw new Error("timeout");
  });
  const r = await departureBoard({ iata: "KZN", date: "2026-09-21" });
  assert.match(r.problem, /не ответили/);
  delete process.env.YANDEX_RASP_API_KEY;
});

await test("departureBoard: HTTP-ошибка с деталью из тела", async () => {
  process.env.YANDEX_RASP_API_KEY = "test-key";
  stubFetch(() => okJson(400, { error: "Неверный apikey" }));
  const r = await departureBoard({ iata: "KZN", date: "2026-09-22" });
  assert.match(r.problem, /HTTP 400/);
  assert.match(r.problem, /Неверный apikey/);
  delete process.env.YANDEX_RASP_API_KEY;
});

await test("departureBoard: HTTP-ошибка без JSON-тела не падает", async () => {
  process.env.YANDEX_RASP_API_KEY = "test-key";
  stubFetch(() => brokenJson(500));
  const r = await departureBoard({ iata: "KZN", date: "2026-09-23" });
  assert.match(r.problem, /HTTP 500/);
  delete process.env.YANDEX_RASP_API_KEY;
});

await test("departureBoard: успешный ответ — не JSON", async () => {
  process.env.YANDEX_RASP_API_KEY = "test-key";
  stubFetch(() => brokenJson(200));
  const r = await departureBoard({ iata: "KZN", date: "2026-09-24" });
  assert.match(r.problem, /не JSON/);
  delete process.env.YANDEX_RASP_API_KEY;
});

await test("departureBoard: направления группируются, сортируются и несут ссылку на сервис (п. 2.3.5)", async () => {
  process.env.YANDEX_RASP_API_KEY = "test-key";
  const schedule = {
    schedule: [
      { thread: { title: "Екатеринбург — Пекин", carrier: { title: "Air China" } } },
      { thread: { title: "Екатеринбург — Пекин", carrier: { title: "Уральские авиалинии" } } },
      { thread: { title: "Екатеринбург — Стамбул", carrier: { title: "Turkish Airlines" } } },
      { thread: { title: "Екатеринбург — Стамбул", carrier: { title: "Turkish Airlines" } } },
      { thread: { title: "Екатеринбург — Анталья", carrier: { title: "Северный Ветер" } } },
    ],
  };
  const calls = stubFetch(() => okJson(200, schedule));
  const r = await departureBoard({ iata: "SVX", date: "2026-10-01" });
  assert.equal(calls.length, 1);
  assert.equal(r.iata, "SVX");
  assert.equal(r.date, "2026-10-01");
  assert.deepEqual(r.directions, [
    { direction: "Екатеринбург — Пекин", flights: 2, carriers: ["Air China", "Уральские авиалинии"] },
    { direction: "Екатеринбург — Стамбул", flights: 2, carriers: ["Turkish Airlines"] },
    { direction: "Екатеринбург — Анталья", flights: 1, carriers: ["Северный Ветер"] },
  ]);
  assert.equal(r.sourceUrl, "https://rasp.yandex.ru");
  assert.ok(r.checkedAt);
  delete process.env.YANDEX_RASP_API_KEY;
});

await test("departureBoard: кэш отдаёт тот же ответ без повторного запроса", async () => {
  process.env.YANDEX_RASP_API_KEY = "test-key";
  const calls = stubFetch(() => okJson(200, { schedule: [] }));
  const first = await departureBoard({ iata: "LED", date: "2026-09-22" });
  const second = await departureBoard({ iata: "LED", date: "2026-09-22" });
  assert.equal(calls.length, 1, "второй вызов с теми же iata/date обязан попасть в кэш");
  assert.deepEqual(first, second);
  const third = await departureBoard({ iata: "LED", date: "2026-09-23" });
  assert.equal(calls.length, 2, "другая дата — другой ключ кэша, новый запрос");
  delete process.env.YANDEX_RASP_API_KEY;
});

// ---- nearbyDates ----

await test("nearbyDates: неполные параметры — данных нет, не исключение", () => {
  const r = nearbyDates({}, { component: "transport_out", from: "A", to: "B", date: "не дата" });
  assert.deepEqual(r.dates, []);
  assert.match(r.note, /ISO/);
});

await test("nearbyDates: снимок пустой/битый не роняет функцию", () => {
  for (const snapshot of [null, undefined, {}, { priceLadder: "не список" }]) {
    const r = nearbyDates(snapshot, { component: "transport_out", from: "X", to: "Y", date: "2026-09-21" });
    assert.deepEqual(r.dates, []);
  }
});

await test("nearbyDates: лента цен сценария Ханчжоу читается из боевого снимка", () => {
  // С 2026-10-25 лента собрана: сдвиг вылета с 21-го на 23-е экономит около 6 тыс. ₽.
  // Раньше здесь проверялось обратное — что ленты нет; данные выросли, проверка обновлена.
  const r = nearbyDates(reference, {
    component: "transport_out",
    from: hangzhouTrip.conditions.from,
    to: hangzhouTrip.conditions.to,
    date: hangzhouTrip.conditions.depart,
  });
  assert.ok(r.dates.length > 0, "лента по маршруту сценария найдена");
  assert.ok(r.dates.every((d) => typeof d.amount === "number"), "у каждой даты есть цена");
  // На саму дату выезда (18.09) рейсов из Екатеринбурга нет — в этот день едет поезд,
  // а самолёт вылетает 19-го. Инструмент честно говорит, что чистый выигрыш посчитать не с чем,
  // вместо того чтобы подставить ближайшую цену как будто она на нужную дату.
  assert.match(r.note, /заявленную дату|соседних дат/);
});

// Синтетическая лента: реальных данных в снимке пока нет (см. выше), поэтому проверяем
// расчёт на числах из примера в docs/snapshot-format.md (41 324 ₽ / 35 393 ₽ — те же цифры,
// которыми формат документирован) и достраиваем соседние дни для покрытия окна.
const ladder = {
  component: "transport_out",
  route: { from: "Екатеринбург", to: "Ханчжоу" },
  source: "Aviasales",
  sourceUrl: "https://aviasales.example/ekb-hgh",
  checkedAt: "2026-10-25T18:00:00+03:00",
  prices: [
    { date: "2026-09-18", amount: 60000, currency: "RUB" }, // -3 дня, вне окна ±2
    { date: "2026-09-19", amount: 39000, currency: "RUB" }, // -2
    { date: "2026-09-20", amount: 41324, currency: "RUB" }, // -1, из docs/snapshot-format.md
    { date: "2026-09-21", amount: 35393, currency: "RUB" }, // заявленная дата, из docs/snapshot-format.md
    { date: "2026-09-22", amount: 30000, currency: "RUB" }, // +1
    { date: "2026-09-23", amount: 28000, currency: "RUB" }, // +2
    { date: "2026-09-24", amount: 27000, currency: "RUB" }, // +3, вне окна
  ],
};
const expectedWindow = [
  { date: "2026-09-19", amount: 39000, currency: "RUB", deltaRub: 39000 - 35393 },
  { date: "2026-09-20", amount: 41324, currency: "RUB", deltaRub: 41324 - 35393 },
  { date: "2026-09-22", amount: 30000, currency: "RUB", deltaRub: 30000 - 35393 },
  { date: "2026-09-23", amount: 28000, currency: "RUB", deltaRub: 28000 - 35393 },
];

await test("nearbyDates: плоская форма snapshot.priceLadder — окно ±2 дня, дельты в рублях", () => {
  const r = nearbyDates({ priceLadder: [ladder] }, {
    component: "transport_out",
    from: "Екатеринбург",
    to: "Ханчжоу",
    date: "2026-09-21",
  });
  assert.deepEqual(r.dates, expectedWindow);
  assert.equal(r.note, null);
  assert.equal(r.source, "Aviasales");
  assert.equal(r.sourceUrl, ladder.sourceUrl);
});

await test("nearbyDates: форма snapshot.scenarios[].priceLadder даёт тот же результат", () => {
  const r = nearbyDates({ scenarios: [{ priceLadder: [ladder] }] }, {
    component: "transport_out",
    from: "Екатеринбург",
    to: "Ханчжоу",
    date: "2026-09-21",
  });
  assert.deepEqual(r.dates, expectedWindow);
});

await test("nearbyDates: лента в валюте с курсом в ladder.fx — deltaRub пересчитан по курсу (С6)", () => {
  const cny = {
    ...ladder,
    fx: { CNY: { currency: "CNY", rateToRub: 12.5 } },
    prices: ladder.prices.map((p) => ({ ...p, amount: p.amount / 100, currency: "CNY" })),
  };
  const r = nearbyDates({ priceLadder: [cny] }, {
    component: "transport_out",
    from: "Екатеринбург",
    to: "Ханчжоу",
    date: "2026-09-21",
  });
  assert.equal(r.note, null);
  assert.equal(r.dates[0].deltaRub, Math.round(((39000 - 35393) / 100) * 12.5));
});

await test("nearbyDates: windowDays сужает окно", () => {
  const r = nearbyDates({ priceLadder: [ladder] }, {
    component: "transport_out",
    from: "Екатеринбург",
    to: "Ханчжоу",
    date: "2026-09-21",
    windowDays: 1,
  });
  assert.deepEqual(r.dates.map((d) => d.date), ["2026-09-20", "2026-09-22"]);
});

await test("nearbyDates: windowDays=0 — сравнивать не с чем, но это не ошибка", () => {
  const r = nearbyDates({ priceLadder: [ladder] }, {
    component: "transport_out",
    from: "Екатеринбург",
    to: "Ханчжоу",
    date: "2026-09-21",
    windowDays: 0,
  });
  assert.deepEqual(r.dates, []);
});

await test("nearbyDates: нет цены на заявленную дату — соседние даты есть, deltaRub null", () => {
  const noAnchor = { ...ladder, prices: ladder.prices.filter((p) => p.date !== "2026-09-21") };
  const r = nearbyDates({ priceLadder: [noAnchor] }, {
    component: "transport_out",
    from: "Екатеринбург",
    to: "Ханчжоу",
    date: "2026-09-21",
  });
  assert.ok(r.dates.length > 0);
  assert.ok(r.dates.every((d) => d.deltaRub === null));
  assert.match(r.note, /нет цены на саму заявленную дату/);
});

await test("nearbyDates: валюта не рубль — deltaRub не выдумывается", () => {
  const cny = { ...ladder, prices: ladder.prices.map((p) => ({ ...p, currency: "CNY" })) };
  const r = nearbyDates({ priceLadder: [cny] }, {
    component: "transport_out",
    from: "Екатеринбург",
    to: "Ханчжоу",
    date: "2026-09-21",
  });
  assert.ok(r.dates.every((d) => d.deltaRub === null));
  assert.match(r.note, /не в рублях/);
  assert.match(r.note, /CNY/);
});

await test("nearbyDates: маршрут/компонент не совпали — данных нет, а не пусто без причины", () => {
  const r = nearbyDates({ priceLadder: [ladder] }, {
    component: "lodging",
    from: "Екатеринбург",
    to: "Ханчжоу",
    date: "2026-09-21",
  });
  assert.deepEqual(r.dates, []);
  assert.match(r.note, /lodging/);
});


// ---- placesForGoal ----
// Места под цель поездки (OpenStreetMap). Сеть подменяется: проверяем разбор ответа и то,
// что битый вход отсекается до запроса. Форма ответа Overpass взята из живого прогона
// 2026-10-25 по пляжам Сочи и скальным секторам «Красноярских Столбов».

await test("placesForGoal: битые аргументы не доходят до сети", async () => {
  poisonFetch();
  const noCenter = await placesForGoal({ goal: "beach" });
  assert.match(noCenter.problem, /center/);
  assert.ok(noCenter.say);
  const badGoal = await placesForGoal({ center: [39.91, 43.42], goal: "shopping" });
  assert.match(badGoal.problem, /goal/);
  const badRadius = await placesForGoal({ center: [39.91, 43.42], goal: "beach", radiusM: 500_000 });
  assert.match(badRadius.problem, /radiusM/);
});

await test("placesForGoal: разбирает ответ, считает расстояния и сортирует по близости", async () => {
  const calls = stubFetch(() =>
    okJson(200, {
      elements: [
        { type: "way", id: 516496789, center: { lat: 43.4430, lon: 39.9200 }, tags: { name: "Sochifornia", natural: "beach" } },
        { type: "way", id: 53087011, center: { lat: 43.4300, lon: 39.9150 }, tags: { name: "Охотник", natural: "beach" } },
        { type: "node", id: 999, lat: 43.4290, lon: 39.9140, tags: { natural: "beach" } }, // без названия — в план не годится
      ],
    }),
  );
  const r = await placesForGoal({ center: [39.91388, 43.42733], goal: "beach", radiusM: 2000 });
  assert.equal(r.problem, undefined);
  assert.equal(r.places.length, 2, "объект без названия в результат не попадает");
  assert.equal(r.places[0].name, "Охотник", "ближайшее место идёт первым");
  assert.ok(r.places[0].distanceM < r.places[1].distanceM);
  assert.equal(r.places[0].sourceUrl, "https://www.openstreetmap.org/way/53087011");
  assert.equal(r.note, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.method, "POST");
  assert.match(calls[0].opts.body, /around%3A2000%2C43\.42733%2C39\.91388/);
  // Кириллица в User-Agent роняет fetch ещё до сети — заголовок обязан быть латиницей (2026-10-25)
  assert.ok(/^[\x20-\x7E]+$/.test(calls[0].opts.headers["User-Agent"]));
});

await test("placesForGoal: пусто — это не ошибка, а факт с подсказкой", async () => {
  stubFetch(() => okJson(200, { elements: [] }));
  const r = await placesForGoal({ center: [92.85, 55.92], goal: "climbing", radiusM: 1000 });
  assert.equal(r.problem, undefined);
  assert.deepEqual(r.places, []);
  assert.match(r.note, /нет подписанных мест/);
});

await test("placesForGoal: сеть и битый ответ возвращаются как данные, а не исключение", async () => {
  stubFetch(() => okJson(504, {}));
  const http = await placesForGoal({ center: [49.10, 55.79], goal: "history" });
  assert.match(http.problem, /504/);
  assert.ok(http.say);

  stubFetch(() => brokenJson(200));
  const broken = await placesForGoal({ center: [49.10, 55.79], goal: "history" });
  assert.match(broken.problem, /не JSON/);

  globalThis.fetch = async () => { throw new Error("сеть недоступна"); };
  const offline = await placesForGoal({ center: [49.10, 55.79], goal: "history" });
  assert.match(offline.problem, /сеть недоступна/);
  assert.ok(offline.say);
});

// ---- weatherFor (решение автора 2026-10-26: до 14 дней — прогноз, дальше — среднее за прошлые годы) ----
test("weatherWindows: прогноз — только если покрывает всё окно, иначе архив за 3 года", () => {
  assert.deepEqual(weatherWindows({ dateFrom: "2026-11-02", dateTo: "2026-11-09" }, "2026-10-26").forecast, { start: "2026-11-02", end: "2026-11-09" });
  const partial = weatherWindows({ dateFrom: "2026-11-05", dateTo: "2026-11-12" }, "2026-10-26");
  assert.equal(partial.forecast, null, "прогноз на 5 дней из 8 не выдаём за всю поездку");
  assert.deepEqual(partial.archive, { start: "2023-11-05", end: "2025-11-12" });
  assert.equal(weatherWindows({ dateFrom: "2026-11-20", dateTo: "2026-11-27" }, "2026-10-26").forecast, null);
  assert.equal(weatherWindows({ dateFrom: "2026-11-01", dateTo: "2026-11-30" }, "2026-10-26").forecast, null, "весь ноябрь — не прогноз первых дней");
});

test("weatherFor: больше 150 точек — пачками по 150, ответы в исходном порядке (2026-10-27)", async () => {
  const calls = stubFetch((url) => {
    const lats = new URL(url).searchParams.get("latitude").split(",");
    return okJson(200, lats.map((lat) => ({ daily: { time: ["2026-11-02"], sea_surface_temperature_max: [Number(lat)] } })));
  });
  const points = Array.from({ length: 320 }, (_, i) => ({ lat: i + 0.5, lon: 1 }));
  const r = await weatherFor({ points, dateFrom: "2026-11-02", only: "sea" }, { today: "2026-10-26" });
  assert.deepEqual(calls.map((c) => new URL(c.url).searchParams.get("latitude").split(",").length), [150, 150, 20]);
  assert.deepEqual(r.results.map((x) => x.sea.c), points.map((pt) => Math.round(pt.lat)));
});

test("weatherFor: море по архиву — прошлый год и не больше 14 дней (лимит Open-Meteo); сбой пачки — только у её точек (ревью 2026-10-28)", async () => {
  let n = 0;
  const calls = stubFetch((url) => {
    const lats = new URL(url).searchParams.get("latitude").split(",");
    if (n++ === 1) return okJson(429, { reason: "Minutely API request limit exceeded" });
    return okJson(200, lats.map((lat) => ({ daily: { time: ["2025-11-02"], sea_surface_temperature_max: [Number(lat)] } })));
  });
  const points = Array.from({ length: 200 }, (_, i) => ({ lat: i + 0.5, lon: 1 }));
  const r = await weatherFor({ points, dateFrom: "2026-11-01", dateTo: "2026-11-30", only: "sea" }, { today: "2026-10-26" });
  const q = new URL(calls[0].url).searchParams;
  assert.deepEqual([q.get("start_date"), q.get("end_date")], ["2025-11-01", "2025-11-14"]);
  assert.equal(r.results[0].sea.c, 1);
  assert.ok(r.results[150].sea.problem, "вторая пачка упала — у её точек причина, первая пачка цела");
});

test("valuesInWindow: только дни поездки по месяцу-дню, null пропускается, окно через Новый год", () => {
  const daily = { time: ["2024-12-30", "2025-01-02", "2025-01-10", "2025-06-01"], t: [1, null, 3, 4] };
  assert.deepEqual(valuesInWindow(daily, "t", ["12-28", "01-04"]), [1]);
  assert.deepEqual(valuesInWindow(daily, "t", ["06-01", "06-01"]), [4]);
});

test("weatherFor: одна пачка на все точки; пустой прогноз моря добирается архивом только для тех, кому не хватило; суша — null", async () => {
  // Две точки: «Анталья» (прогноз моря пуст → архив) и «Москва» (суша: прогноз и архив моря — null).
  const calls = stubFetch((url) => {
    if (url.startsWith("https://api.open-meteo.com/")) {
      return okJson(200, [
        { daily: { time: ["2026-11-02", "2026-11-03"], temperature_2m_max: [24, 26], precipitation_sum: [0, 5] } },
        { daily: { time: ["2026-11-02", "2026-11-03"], temperature_2m_max: [5, 7], precipitation_sum: [2, 3] } },
      ]);
    }
    if (url.includes("marine") && url.includes("start_date=2026-")) {
      return okJson(200, [{ daily: { time: ["2026-11-02"], sea_surface_temperature_max: [null] } }, { daily: { time: ["2026-11-02"], sea_surface_temperature_max: [null] } }]);
    }
    if (url.includes("marine")) {
      return okJson(200, [
        { daily: { time: ["2024-11-02", "2024-11-03", "2024-12-01"], sea_surface_temperature_max: [24.4, 25.2, 10] } },
        { daily: { time: ["2024-11-02"], sea_surface_temperature_max: [null] } },
      ]);
    }
    throw new Error(`неожиданный адрес ${url}`);
  });
  const r = await weatherFor({ points: [{ lat: 36.9, lon: 30.7 }, { lat: 55.7, lon: 37.6 }], dateFrom: "2026-11-02", dateTo: "2026-11-03" }, { today: "2026-10-26" });
  const [antalya, moscow] = r.results;
  assert.deepEqual(antalya.air, { maxC: 25, rainyDays: 1, days: 2, basis: "прогноз" });
  assert.equal(antalya.sea.c, 25, "декабрьские 10 °C в среднее не попали");
  assert.match(antalya.sea.basis, /по прошлому году/);
  assert.deepEqual(moscow.sea, { c: null, basis: antalya.sea.basis }, "суша — c: null без problem");
  assert.equal(moscow.air.rainyDays, 2);
  assert.equal(calls.length, 3, "воздух прогнозом, море прогнозом и архивом — по одному запросу на всех");
  assert.match(calls[0].url, /latitude=36\.9%2C55\.7/);

  const onlySea = stubFetch((url) => okJson(200, { daily: { time: ["2026-11-02"], sea_surface_temperature_max: [26] } }));
  const s = await weatherFor({ points: [{ lat: 36.9, lon: 30.7 }], dateFrom: "2026-11-02", only: "sea" }, { today: "2026-10-26" });
  assert.deepEqual(s.results[0], { sea: { c: 26, basis: "прогноз" } });
  assert.ok(onlySea.every((c) => c.url.includes("marine")), "only: sea — воздух не спрашиваем");

  stubFetch(() => okJson(503, {}));
  assert.match((await weatherFor({ points: [{ lat: 1, lon: 1 }], dateFrom: "2026-11-02" }, { today: "2026-10-26" })).say, /не ответил/);
  poisonFetch();
  assert.ok((await weatherFor({ points: [{ lat: 1 }], dateFrom: "2026-11-02" })).problem, "без координат — до сети");
});

test("dailyWeather: близкие даты — прогноз по дням, дальние — прошлый год из архива, так и подписано (2026-10-29)", async () => {
  const { dailyWeather } = await import("./sources.mjs");
  // Ответ — на запрошенные даты, как у Open-Meteo: дни сопоставляются по месяцу и числу.
  const calls = stubFetch((url) => {
    const q = new URL(url).searchParams;
    const next = (d) => new Date(Date.parse(d) + 86400e3).toISOString().slice(0, 10);
    return okJson(200, { daily: { time: [q.get("start_date"), next(q.get("start_date"))], temperature_2m_min: [1.4, -2], temperature_2m_max: [6.6, 3], precipitation_sum: [0.04, 3.27], wind_speed_10m_max: [12.2, 20] } });
  });
  try {
    const near = await dailyWeather({ point: { lat: 55.75, lon: 37.62 }, dateFrom: "2026-11-02", dateTo: "2026-11-03" }, { today: "2026-10-29" });
    assert.equal(near.basis, "прогноз");
    assert.match(calls[0].url, /api\.open-meteo\.com\/v1\/forecast/);
    assert.deepEqual(near.days[0], { date: "2026-11-02", minC: 1, maxC: 7, rainMm: 0, windKmh: 12 });
    const far = await dailyWeather({ point: { lat: 55.75, lon: 37.62 }, dateFrom: "2027-02-01", dateTo: "2027-02-02" }, { today: "2026-10-29" });
    assert.equal(far.basis, "в прошлом году в эти дни");
    assert.match(calls[1].url, /archive-api.*start_date=2026-02-01.*end_date=2026-02-02/);
    assert.equal(far.days[0].date, "2027-02-01", "даты — поездки, а не прошлого года");
    const later = await dailyWeather({ point: { lat: 55.75, lon: 37.62 }, dateFrom: "2027-11-02", dateTo: "2027-11-03" }, { today: "2026-10-29" });
    assert.match(calls[2].url, /start_date=2025-11-02/, "ноябрь 2026 ещё не наступил — берём 2025");
    assert.equal(later.basis, "в эти дни 2025 года");
  } finally {
    restoreFetch();
  }
  // Високосный: 28.02–01.03.2028 по архиву 2027 (без 29 февраля) — 1 марта не съезжает на 29-е.
  stubFetch(() => okJson(200, { daily: { time: ["2027-02-28", "2027-03-01"], temperature_2m_min: [1, 3], temperature_2m_max: [2, 4], precipitation_sum: [0, 0], wind_speed_10m_max: [5, 6] } }));
  try {
    const leap = await dailyWeather({ point: { lat: 55.75, lon: 37.62 }, dateFrom: "2028-02-28", dateTo: "2028-03-01" }, { today: "2027-10-01" });
    assert.deepEqual(leap.days.map((x) => [x.date, x.maxC]), [["2028-02-28", 2], ["2028-02-29", 2], ["2028-03-01", 4]]);
  } finally {
    restoreFetch();
  }
  poisonFetch();
  try {
    assert.ok((await dailyWeather({ point: { lat: 1 }, dateFrom: "2026-11-02" })).problem, "без долготы — до сети");
  } finally {
    restoreFetch();
  }
});

test("wikiPhoto: фото статьи — только с Commons, с автором и лицензией; несвободное и неоднозначное — нет (2026-10-29)", async () => {
  const { wikiPhoto } = await import("./sources.mjs");
  const summary = (body) => okJson(200, body);
  const commons = okJson(200, { query: { pages: { 1: { imageinfo: [{ thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Kazan.jpg/640px-Kazan.jpg", descriptionurl: "https://commons.wikimedia.org/wiki/File:Kazan.jpg", extmetadata: { Artist: { value: '<a href="x">Иван &amp; Ко</a>' }, LicenseShortName: { value: "CC BY-SA 4.0" } } }] } } } });
  const answers = [
    summary({ type: "standard", originalimage: { source: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Kazan.jpg" }, content_urls: { desktop: { page: "https://ru.wikipedia.org/wiki/Казань" } } }),
    commons,
    summary({ type: "standard", originalimage: { source: "https://upload.wikimedia.org/wikipedia/ru/1/12/Logo.png" } }),
    okJson(200, { query: { pages: { 2: { imageinfo: [{ thumburl: "https://upload.wikimedia.org/wikipedia/ru/1/12/Logo.png", descriptionurl: "https://ru.wikipedia.org/wiki/Файл:Logo.png", extmetadata: { LicenseShortName: { value: "Несвободный файл" }, NonFree: { value: "true" } } }] } } } }),
    summary({ type: "disambiguation", originalimage: { source: "https://upload.wikimedia.org/wikipedia/commons/a/ab/X.jpg" } }),
  ];
  const calls = stubFetch(() => answers.shift());
  try {
    const ok = await wikiPhoto("Казань");
    assert.deepEqual(ok, { src: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Kazan.jpg/640px-Kazan.jpg", page: "https://commons.wikimedia.org/wiki/File:Kazan.jpg", author: "Иван & Ко", license: "CC BY-SA 4.0", article: "https://ru.wikipedia.org/wiki/Казань" });
    assert.match(calls[1].url, /titles=File%3AKazan\.jpg/);
    assert.match(calls[0].opts.headers["User-Agent"], /OdinZapros/);
    assert.deepEqual(await wikiPhoto("Казань"), ok, "второй раз — из памяти");
    assert.equal(calls.length, 2);
    assert.match((await wikiPhoto("Логотип")).problem, /лицензия не свободная/);
    assert.match((await wikiPhoto("Карелия-неоднозначно")).problem, /нет фото/);
    answers.push(
      summary({ type: "standard", originalimage: { source: "https://upload.wikimedia.org/wikipedia/commons/c/cd/Nc.jpg" } }),
      okJson(200, { query: { pages: { 3: { imageinfo: [{ thumburl: "https://upload.wikimedia.org/wikipedia/commons/c/cd/Nc.jpg", descriptionurl: "https://commons.wikimedia.org/wiki/File:Nc.jpg", extmetadata: { LicenseShortName: { value: "CC BY-NC 4.0" } } }] } } } }),
    );
    assert.match((await wikiPhoto("Некоммерческое")).problem, /не свободная: CC BY-NC/);
    const before = calls.length;
    assert.match((await wikiPhoto("Некоммерческое")).problem, /не свободная/);
    assert.equal(calls.length, before, "окончательный отказ — из памяти, без похода в Википедию");
  } finally {
    restoreFetch();
  }
  poisonFetch();
  try {
    assert.ok((await wikiPhoto("<script>")).problem, "чужие символы — до сети");
  } finally {
    restoreFetch();
  }
});

