// Самопроверка живого источника билетов на подменённом fetch — без сети и настоящего токена.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  raspGet,
  findCity,
  liveFlights,
  liveLodging,
  liveSchedule,
  liveTaxi,
  lodgingOffersFrom,
  nearestForeignCities,
  parseTaxiTariff,
  trainTariffsFrom,
  cheapDestinations,
  resortNamed,
  liveRoundTrips,
  liveChinaTrains,
  liveEuropeTrains,
  visasFromWiki,
  visaFor,
  browserSlots,
} from "./live.mjs";

const originalFetch = globalThis.fetch;
const realNow = Date.now;
// Поездка в тестах — 15.09; ушедшие рейсы код отбрасывает, поэтому «сейчас» — накануне.
const BEFORE_TRIP = Date.parse("2026-09-15T12:00:00+05:00") - 86400e3;
const originalEnv = { TRAVELPAYOUTS_TOKEN: process.env.TRAVELPAYOUTS_TOKEN, YANDEX_RASP_API_KEY: process.env.YANDEX_RASP_API_KEY };
afterEach(() => {
  globalThis.fetch = originalFetch;
  Date.now = realNow;
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const epoch = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h, mi) / 1000;

// Форма ответа снята живым запросом из TAS 2026-10-25: вылет с поясом, длительность в минутах,
// в ссылке — местные времена вылета и прилёта, признак багажа и дата обновления кэша.
function flight(destination, price, minutes, arriveLocal) {
  const t = `HY${epoch(2026, 9, 15, 10, 30)}${epoch(...arriveLocal)}${String(minutes).padStart(6, "0")}TAS${destination}`;
  return {
    origin: "TAS",
    destination,
    airline: "HY",
    flight_number: "91",
    price,
    transfers: 0,
    duration: minutes,
    duration_to: minutes,
    gate: "Uzbekistan airways",
    departure_at: "2026-09-15T10:30:00+05:00",
    link: `/search/TAS1509${destination}1?t=${t}_x_${price}&search_date=14092026&static_fare_key=TY%7CP1%7CH1%7CL0%7CCH0%7CR0%7CTBC0`,
  };
}

test("liveFlights: куда угодно из города, только в другую страну, прилёт и багаж из ссылки", async () => {
  process.env.TRAVELPAYOUTS_TOKEN = "тест";
  const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u.startsWith("https://autocomplete.travelpayouts.com/")) return json([{ code: "TAS", name: "Ташкент", country_code: "UZ" }]);
    if (u.endsWith("/data/ru/cities.json")) {
      return json([{ code: "NMA", name: "Наманган", country_code: "UZ" }, { code: "IST", name: "Стамбул", country_code: "TR" }]);
    }
    return json({ success: true, data: [flight("NMA", 2754, 60, [2026, 9, 15, 11, 30]), flight("IST", 9000, 300, [2026, 9, 15, 13, 30])] });
  };

  Date.now = () => BEFORE_TRIP;
  const r = await liveFlights({ from: "Ташкент", date: "2026-09-15", abroadOnly: true });
  assert.equal(r.problem, undefined);
  assert.equal(r.offers.length, 1, "Наманган — та же страна, для выезда из страны не годится");
  const [ist] = r.offers;
  assert.match(ist.title, /^рейс /, "у авиабилета в названии «рейс» — модель не спутает его с поездом");
  assert.equal(ist.route.to, "Стамбул");
  assert.equal(ist.arriveAt, "2026-09-15T13:30:00+03:00", "прилёт — местное время назначения с его поясом");
  assert.equal(ist.priceCovers.baggage, "только ручная кладь");
  assert.equal(ist.checkedAt, new Date(BEFORE_TRIP).toISOString().slice(0, 10), "показываем, когда обновлялся кэш");
  assert.equal(ist.live, true);
  assert.ok(!urls.some((u) => u.includes("destination=")), "без города назначения — поиск куда угодно");
});

test("liveFlights: сбой источника цен — данными, а не исключением", async () => {
  process.env.TRAVELPAYOUTS_TOKEN = "тест";
  globalThis.fetch = async (url) =>
    String(url).startsWith("https://autocomplete.travelpayouts.com/") ? json([{ code: "TAS", name: "Ташкент", country_code: "UZ" }]) : json({}, 500);
  const r = await liveFlights({ from: "Ташкент", date: "2026-09-15" });
  assert.match(r.problem, /билеты: HTTP 500/);
  assert.ok(r.say);
});

test("trainTariffsFrom: тарифы поездов из состояния страницы и ответов api/batch — одним обходом", () => {
  // Формы сняты с rasp.yandex.ru 2026-10-25: прямой поезд — data[2].data.trainTariffs.segments, рядом календарь цен по датам.
  const dep = "2026-10-28T09:41:00+00:00";
  const batch = {
    data: [
      { data: { forward: { dates: [{ price: { value: 899.1, currency: "RUB" } }] } } },
      {
        data: {
          trainTariffs: {
            segments: [
              {
                number: "001Ь",
                departure: dep,
                tariffs: { classes: { sitting: { price: { value: 972.22, currency: "RUB" }, seats: 71 }, suite: { price: { value: 3246.79, currency: "RUB" }, seats: 24 } } },
              },
            ],
          },
        },
      },
    ],
  };
  const state = { segments: [{ thread: { number: "305Ф" }, departure: "2026-10-27T19:32:00+00:00", tariffs: { classes: {} } }] };
  const found = trainTariffsFrom(state, trainTariffsFrom(batch));
  assert.equal(found.size, 1, "календарь цен и сегмент без тарифов — не поезда с ценой");
  assert.deepEqual(found.get(`001Ь|${Date.parse(dep)}`).map((c) => [c.name, c.amount, c.seats]), [["sitting", 972.22, 71], ["suite", 3246.79, 24]]);
});

test("liveSchedule: цена поезда — из Tutu по экспресс-кодам вокзалов и номеру; чего нет у Tutu — со страницы", async () => {
  process.env.YANDEX_RASP_API_KEY = "секретный-ключ";
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://autocomplete.travelpayouts.com/")) {
      return u.includes(encodeURIComponent("Москва"))
        ? json([{ code: "MOW", name: "Москва", country_code: "RU", coordinates: { lon: 37.6, lat: 55.75 } }])
        : json([{ code: "KZN", name: "Казань", country_code: "RU", coordinates: { lon: 49.1, lat: 55.8 } }]);
    }
    if (u.includes("/nearest_settlement/")) return json({ code: u.includes("lat=55.75&") ? "c213" : "c43" });
    assert.match(u, /show_systems=express/);
    // Форма снята живым запросом 2026-10-26.
    const seg = (number, departure, toExpress) => ({
      thread: { uid: number, number, title: "Москва — Казань", transport_type: "train" },
      from: { title: "Москва (Казанский вокзал)", code: "s2000003", codes: { express: "2000003" } },
      to: { title: "Казань", code: "s9623141", codes: { express: toExpress } },
      departure, arrival: departure.replace("T0", "T1"), tickets_info: { places: [] },
    });
    const dated = { ...seg("002Й", "2026-11-21T20:40:00+03:00", "2060500"), tickets_info: { places: [{ price: { whole: 3100 }, currency: "RUB" }] } };
    return json({ segments: [seg("130Х", "2026-11-21T00:20:00+03:00", "2060500"), seg("999Я", "2026-11-21T05:00:00+03:00", "2060500"), dated] });
  };
  const asked = [];
  const r = await liveSchedule(
    { from: "Москва", to: "Казань", date: "2026-11-21" },
    {
      tutu: async (q) => (asked.push(q), { prices: new Map([["130Х", [{ name: "плацкарт", amount: 1683 }, { name: "купе", amount: 2368 }]], ["002Й", [{ name: "купе", amount: 2616 }]]]), url: "https://www.tutu.ru/poezda/rasp_d.php?nnst1=2000003&nnst2=2060500" }),
      trainTariffs: async () => ({ problem: "капча" }),
      now: Date.parse("2026-11-20T00:00:00+03:00"),
    },
  );
  assert.deepEqual(asked, [{ fromStation: "2000003", toStation: "2060500" }], "один запрос на пару вокзалов");
  const [priced, missing, dated] = r.offers;
  assert.deepEqual(dated.price, { amount: 3100, currency: "RUB" }, "цена Яндекса на дату не заменяется примерной Tutu");
  assert.deepEqual(priced.price, { amount: 1683, currency: "RUB" });
  assert.match(priced.note, /^Примерная цена Tutu — «от», без привязки к дате; точную на 2026-11-21 проверь по ссылке\. Классы: плацкарт от 1683 ₽, купе от 2368 ₽$/);
  assert.equal(priced.sourceUrl, "https://www.tutu.ru/poezda/rasp_d.php?nnst1=2000003&nnst2=2060500");
  assert.equal(priced.stations, undefined, "служебные коды наружу не уходят");
  assert.equal(missing.price, null);
  assert.match(missing.note, /снять не удалось \(капча\)/);
});

test("liveSchedule: поезд между городами разных стран, цена — со страницы Расписаний", async () => {
  process.env.YANDEX_RASP_API_KEY = "секретный-ключ";
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://autocomplete.travelpayouts.com/")) {
      return u.includes(encodeURIComponent("Ташкент"))
        ? json([{ code: "TAS", name: "Ташкент", country_code: "UZ", coordinates: { lon: 69.24, lat: 41.3 } }])
        : json([{ code: "CIT", name: "Шымкент", country_code: "KZ", coordinates: { lon: 69.59, lat: 42.32 } }]);
    }
    if (u.includes("/nearest_settlement/")) return json({ code: u.includes("lat=41.3&") ? "c10335" : "c22176" });
    // Форма снята живым запросом 2026-10-25; вариант с пересадкой приходит без нитки.
    return json({
      segments: [
        {
          thread: { uid: "001YA_0_2", number: "001Ь", title: "Ташкент — Алматы", transport_type: "train" },
          from: { title: "Ташкент-Центральный" },
          to: { title: "Шымкент" },
          departure: "2026-09-15T14:41:00+05:00",
          arrival: "2026-09-15T21:05:00+05:00",
          tickets_info: { et_marker: false, places: [] },
        },
        { has_transfers: true, departure: "2026-09-15T12:00:00+05:00", arrival: "2026-09-15T20:40:00+05:00", details: [] },
      ],
    });
  };

  // Сборщик цен со страницы подменяем: тест не запускает браузер.
  const asked = [];
  const tariffs = new Map([
    [`001Ь|${Date.parse("2026-09-15T14:41:00+05:00")}`, [
      { name: "compartment", amount: 2833.2, currency: "RUB", seats: 215 },
      { name: "sitting", amount: 1364.32, currency: "RUB", seats: 64 },
    ]],
  ]);
  const r = await liveSchedule(
    { from: "Ташкент", to: "Шымкент", date: "2026-09-15" },
    { trainTariffs: async (q) => (asked.push(q), { tariffs }), now: BEFORE_TRIP },
  );
  assert.equal(r.problem, undefined);
  assert.equal(r.offers.length, 1, "вариант с пересадкой без нитки в предложение не превращаем");
  const [train] = r.offers;
  assert.equal(train.transport, "train");
  assert.deepEqual(asked, [{ fromCode: "c10335", toCode: "c22176", date: "2026-09-15" }]);
  assert.deepEqual(train.price, { amount: 1364.32, currency: "RUB" }, "цена поезда — самый дешёвый класс");
  assert.match(train.priceClasses, /купе от 2833 ₽ \(мест: 215\), сидячие от 1364 ₽ \(мест: 64\)/);

  // Страница не отдала цену — не выдумываем, а честно пишем почему.
  const failed = await liveSchedule(
    { from: "Ташкент", to: "Шымкент", date: "2026-09-15" },
    { trainTariffs: async () => ({ problem: "страница цен поездов: timeout" }), now: BEFORE_TRIP },
  );
  assert.equal(failed.offers[0].price, null);
  assert.match(failed.offers[0].note, /цену со страницы снять не удалось/);

  // Поезд 14:41 уже ушёл — не предлагаем, даже если Расписания его ещё отдают.
  const late = await liveSchedule(
    { from: "Ташкент", to: "Шымкент", date: "2026-09-15" },
    { trainTariffs: async () => ({ tariffs }), now: Date.parse("2026-09-15T15:00:00+05:00") },
  );
  assert.equal(late.offers.length, 0);
  assert.equal(late.departed, 1, "ушедший поезд учтён — агенту есть что сказать, кроме «вариантов нет»");
  assert.match(train.title, /поезд 001Ь «Ташкент — Алматы», Ташкент-Центральный 14:41 → Шымкент 21:05, 6 ч 24 мин/);
  assert.match(train.sourceUrl, /fromId=c10335&toId=c22176&when=2026-09-15/);
  assert.ok(!train.sourceUrl.includes("секретный-ключ"), "ключ API не попадает в ссылку для пользователя");
});

test("lodgingOffersFrom: отели из выдачи Ostrovok — самый дешёвый подходящий тариф, кровать в общем номере отмечена", () => {
  // Форма снята с выдачи Мурманска 2026-10-25 (POST /hotel/search/v2/site/serp), лишние поля убраны.
  const rate = (room, amount) => ({
    room_name: room,
    meal: ["nomeal"],
    cancellation_info: { free_cancellation_before: "2026-10-13T11:00:00Z" },
    payment_options: { payment_types: [{ show_amount: String(amount), show_currency_code: "RUB", average_show_price_per_day: String(amount / 4) }] },
  });
  const hotel = (id, name, km, rates) => ({
    static_vm: {
      master_id: id, otahotel_id: `h${id}`, name, address: "ул. Тестовая, 1", kind: "Hostel", latitude: 68.97, longitude: 33.08,
      search_region_center_distance: km, region_catalog_slug: "russia/murmansk", rating_total: 8.1,
    },
    rates,
  });
  const serp = {
    search_finished: true,
    hotels: [
      hotel(1, "Хостел Ягель", 0.78, [rate("Кровать в общем номере (общая ванная комната) (4 кровати)", 4155)]),
      hotel(2, "Хостел 51", 0.44, [rate("Кровать в общем номере (6 кроватей)", 3000), rate("Двухместный номер Superior (общая ванная комната)", 6728)]),
    ],
  };
  const q = { region: { name: "Мурманск", slug: "russia/murmansk", countryCode: "RU" }, checkIn: "2026-10-14", checkOut: "2026-10-18", nights: 4, checkedAt: "2026-10-25T13:19:49Z" };

  const all = lodgingOffersFrom(serp, q);
  assert.deepEqual(all.map((o) => [o.title.split(",")[0], o.price.amount, o.privateRoom]), [["Хостел 51", 3000, false], ["Хостел Ягель", 4155, false]]);

  const privateOnly = lodgingOffersFrom(serp, { ...q, privateRoomOnly: true });
  assert.equal(privateOnly.length, 1, "у Ягеля только кровати в общем номере");
  const [room] = privateOnly;
  assert.equal(room.price.amount, 6728);
  assert.equal(room.privateRoom, true, "общая ванная допустима — это отдельный номер (О1)");
  assert.equal(room.sharedBathroom, true);
  assert.deepEqual(room.priceCovers, { travelers: 1, checkIn: "2026-10-14", checkOut: "2026-10-18", nights: 4 });
  assert.equal(room.sourceUrl, "https://ostrovok.ru/hotel/russia/murmansk/mid2/h2/?dates=14.10.2026-18.10.2026&guests=1");
  assert.match(room.note, /бесплатная отмена до 2026-10-13/);
});

test("nearestForeignCities: ближайшие города других стран считает код, а не модель", async () => {
  globalThis.fetch = async () => json([{ code: "TAS", name: "Ташкент", country_code: "UZ", coordinates: { lat: 41.2995, lon: 69.2401 } }]);
  const directory = new Map([
    ["SKD", { code: "SKD", name: "Самарканд", countryCode: "UZ", coordinates: { lat: 39.65, lon: 66.96 }, airport: true }],
    ["ALA", { code: "ALA", name: "Алматы", countryCode: "KZ", coordinates: { lat: 43.24, lon: 76.89 }, airport: true }],
    ["CIT", { code: "CIT", name: "Шымкент", countryCode: "KZ", coordinates: { lat: 42.32, lon: 69.59 }, airport: true }],
    ["XXX", { code: "XXX", name: "Посёлок", countryCode: "KZ", coordinates: { lat: 41.5, lon: 69.3 }, airport: false }],
  ]);
  const r = await nearestForeignCities("Ташкент", 2, { directory });
  assert.equal(r.problem, undefined);
  assert.deepEqual(r.cities.map((c) => c.name), ["Шымкент", "Алматы"], "Самарканд — та же страна, посёлок без аэропорта отсеян");
  assert.ok(r.cities[0].km > 100 && r.cities[0].km < 130, `Шымкент — около 119 км по прямой, а получилось ${r.cities[0].km}`);
});

test("lodgingOffersFrom: «Bed in Dorm» — тоже кровать в общем номере", () => {
  const serp = {
    hotels: [
      {
        static_vm: { master_id: 7, otahotel_id: "h7", name: "Отель Grand Erbil", search_region_center_distance: 11.2 },
        rates: [{ room_name: "Bed in Dorm без окна (общая ванная комната)", payment_options: { payment_types: [{ show_amount: "1376", show_currency_code: "RUB" }] } }],
      },
    ],
  };
  const q = { region: { name: "Алматы", slug: "kazakhstan/almaty", countryCode: "KZ" }, checkIn: "2026-09-16", checkOut: "2026-09-17", nights: 1 };
  assert.equal(lodgingOffersFrom(serp, q)[0].privateRoom, false);
  assert.equal(lodgingOffersFrom(serp, { ...q, privateRoomOnly: true }).length, 0);
});

test("lodgingOffersFrom: женский и мужской общий номер не предлагаем — пола пользователя не знаем (прод 2026-10-27)", () => {
  const rate = (room_name, show_amount) => ({ room_name, payment_options: { payment_types: [{ show_amount, show_currency_code: "RUB" }] } });
  const serp = {
    hotels: [
      {
        static_vm: { master_id: 8, otahotel_id: "h8", name: "Хостел Topchan", search_region_center_distance: 1.2 },
        rates: [rate("Кровать в общем номере (женский номер) (общая ванная комната)", "400"), rate("Кровать в общем номере (общая ванная комната)", "500")],
      },
    ],
  };
  const q = { region: { name: "Ташкент", slug: "uzbekistan/tashkent", countryCode: "UZ" }, checkIn: "2026-12-25", checkOut: "2027-01-01", nights: 7 };
  const [o] = lodgingOffersFrom(serp, q);
  assert.doesNotMatch(o.title, /женск/);
  assert.equal(o.price.amount, 500);
});

test("liveLodging: город через подсказку Ostrovok, выдача подменена — браузер в тесте не запускается", async () => {
  globalThis.fetch = async (url) => {
    assert.match(String(url), /multicomplete\.json\?query=/);
    return json({ regions: [{ id: 842, type: "City", name: "Шымкент", country_code: "KZ", slug: "kazakhstan/shymkent" }], hotels: [] });
  };
  const urls = [];
  const r = await liveLodging(
    { city: "Шымкент", checkIn: "2026-09-16", nights: 1 },
    { serp: async (u) => (urls.push(u), { serp: { search_finished: true, hotels: [] } }) },
  );
  // Пустая выдача — один повтор, затем причина вместо молчаливой пустоты (веха 10).
  assert.match(r.say, /Ostrovok не показал ни одного отеля/);
  assert.equal(urls.length, 2);
  assert.equal(urls[0], "https://ostrovok.ru/hotel/kazakhstan/shymkent/?dates=16.09.2026-17.09.2026&guests=1&sort=price.asc&type_tab=hotels&cur=RUB");
  let calls = 0;
  const retried = await liveLodging({ city: "Шымкент", checkIn: "2026-09-16", nights: 1 }, { serp: async () => ({ serp: { search_finished: true, hotels: (calls += 1) === 1 ? [] : [{}] } }) });
  assert.equal(retried.problem, undefined, "со второго раза выдача пришла");
  assert.equal(retried.checkOut, "2026-09-17");

  await liveLodging(
    { city: "Шымкент", checkIn: "2026-09-16", nights: 1, privateRoomOnly: true },
    { serp: async (u) => (urls.push(u), { serp: { search_finished: true, hotels: [] } }) },
  );
  assert.match(urls.at(-1), /&bedding_types=single\.double$/, "отдельный номер — фильтром в самой выдаче, иначе первые 20 бывают одними койками");

  const bad = await liveLodging({ city: "Шымкент", checkIn: "2026-09-16", nights: 0 });
  assert.match(bad.problem, /nights/);
});

test("parseTaxiTariff: три вида страниц тарифа Яндекс Такси", () => {
  // Строки сняты со страниц 2026-10-25: Казань, Сочи, Ереван.
  assert.deepEqual(
    parseTaxiTariff("Тариф «Круглосуточно» ежедневно Минимальная стоимость (включено 4 мин и 1,5 км) — 99 ₽ Минимальная стоимость — не более 99 ₽ Далее по городу — не более 12 ₽/км,не более 7 ₽/мин"),
    { base: 99, includedMin: 4, includedKm: 1.5, perKm: 12, perMin: 7, currency: "RUB" },
  );
  assert.deepEqual(
    parseTaxiTariff("Минимальная стоимость — не более 99 ₽ Бесплатное ожидание — 2 мин Далее по городу — не более 15,5 ₽/км,не более 7 ₽/мин"),
    { base: 99, includedMin: 0, includedKm: 0, perKm: 15.5, perMin: 7, currency: "RUB" },
  );
  assert.deepEqual(
    parseTaxiTariff("Посадка в авто — 300 ֏ Бесплатное ожидание — 3 мин Стоимость поездки по городу — не более 60 ֏/км,не более 15 ֏/мин"),
    { base: 300, includedMin: 0, includedKm: 0, perKm: 60, perMin: 15, currency: "AMD" },
  );
  assert.equal(parseTaxiTariff("Ошибка 404. Нет такой страницы"), null);
});

test("liveTaxi: две поездки по тарифу города в рублях по курсу; нет Яндекс Такси — понятная причина", async () => {
  const lodging = { id: "h1", coordinates: [69.6, 42.3] };
  const airport = { point: [66.98, 39.7], label: "аэропорт SKD", key: "SKD" };
  const deps = {
    tariff: async () => ({ tariff: { base: 4100, includedMin: 2, includedKm: 1, perKm: 1020, perMin: 450, currency: "UZS" }, url: "https://taxi.yandex.ru/samarkand/tariff/" }),
    route: async ({ from }) => ({ km: 10, minutes: 20, rub: from[0] === 69.6 ? 20000 : 30000 }),
    rate: async () => 0.0074,
  };
  const r = await liveTaxi({ city: "Самарканд", arrival: airport, departure: airport, lodging }, deps);
  assert.equal(r.offer.price.amount, Math.round(50000 * 0.0074));
  assert.equal(r.offer.price.currency, "RUB");
  assert.deepEqual(r.offer.forLodgingIds, ["h1"]);
  assert.match(r.offer.note, /50000 UZS по курсу ЦБ \+ 3%/);

  const none = await liveTaxi({ city: "Шымкент", arrival: airport, departure: airport, lodging }, { ...deps, tariff: async () => ({ problem: "404", notFound: true }) });
  assert.match(none.say, /страницы тарифа Яндекс Такси для города Шымкент не нашлось/);
});

test("cheapDestinations: невозможная дата — ошибкой данными до сети, а не исключением", async () => {
  const saved = process.env.TRAVELPAYOUTS_TOKEN;
  process.env.TRAVELPAYOUTS_TOKEN = "test";
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("fetch не должен вызываться для этого случая");
  };
  try {
    for (const departure of ["2026-13-01", "2026-02-30", "2026-13", "ноябрь"]) {
      const r = await cheapDestinations({ from: "Москва", departure, stayNights: 7 });
      assert.match(r.problem, /departure/, departure);
    }
  } finally {
    globalThis.fetch = original;
    if (saved === undefined) delete process.env.TRAVELPAYOUTS_TOKEN;
    else process.env.TRAVELPAYOUTS_TOKEN = saved;
  }
});

test("lodgingOffersFrom и liveLodging: животные, дети, завтрак и отмена — по данным выдачи (решения автора 2026-10-26)", async () => {
  // Отметки отеля и питание — как в выдаче Сочи 2026-10-26: serp_filters, rate.meal, cancellation_info.
  const hotel = (id, marks, meal, cancel, amount) => ({
    static_vm: { master_id: id, otahotel_id: `h${id}`, name: `Отель ${id}`, search_region_center_distance: 1, serp_filters: marks },
    rates: [{
      room_name: "Двухместный номер", meal, cancellation_info: { free_cancellation_before: cancel },
      payment_options: { payment_types: [{ show_amount: String(amount), show_currency_code: "RUB" }] },
    }],
  });
  const serp = { search_finished: true, hotels: [hotel(1, ["has_kids"], ["nomeal"], null, 9000), hotel(2, ["has_pets"], ["breakfast"], "2026-11-20T09:00:00Z", 12000)] };
  const q = { region: { name: "Сочи", slug: "russia/sochi", countryCode: "RU" }, checkIn: "2026-11-22", checkOut: "2026-11-29", nights: 7 };

  const [noMeal, withAll] = lodgingOffersFrom(serp, q);
  assert.deepEqual([noMeal.breakfast, noMeal.freeCancelBefore, noMeal.petsAllowed], [false, null, false]);
  assert.deepEqual([withAll.breakfast, withAll.freeCancelBefore, withAll.petsAllowed], [true, "2026-11-20T09:00:00Z", true]);
  assert.deepEqual(lodgingOffersFrom(serp, { ...q, withPets: true }).map((o) => o.title.split(" —")[0]), ["Отель 2"], "без отметки «можно с животными» не предлагаем");
  // Номер на троих не годится семье из четырёх: occupancy тарифа должен покрывать всех.
  const forThree = { hotels: [{ ...serp.hotels[0], rates: [{ ...serp.hotels[0].rates[0], occupancy: 3 }] }] };
  assert.equal(lodgingOffersFrom(forThree, { ...q, guests: 2, childrenAges: [7, 3] }).length, 0);
  assert.equal(lodgingOffersFrom(forThree, { ...q, guests: 2, childrenAges: [7] }).length, 1);
  const kid = lodgingOffersFrom(serp, { ...q, guests: 2, childrenAges: [7] })[0];
  assert.deepEqual([kid.priceCovers.travelers, kid.priceCovers.childrenAges], [3, [7]]);
  assert.match(kid.sourceUrl, /&guests=2and7$/);

  globalThis.fetch = async () => json({ regions: [{ id: 1, type: "City", name: "Сочи", country_code: "RU", slug: "russia/sochi" }] });
  const urls = [];
  const r = await liveLodging(
    { city: "Сочи", checkIn: "2026-11-22", nights: 7, guests: 2, childrenAges: [7], withPets: true, breakfast: true, freeCancellation: true },
    { serp: async (u) => (urls.push(u), { serp }) },
  );
  assert.match(urls[0], /guests=2and7&.*&bedding_types=single\.double&amenities=has_pets&meal_types=breakfast$/, "с ребёнком — отдельный номер; животные и завтрак — фильтры выдачи");
  assert.deepEqual(r.offers.map((o) => o.title.split(" —")[0]), ["Отель 2"]);
  assert.match((await liveLodging({ city: "Сочи", checkIn: "2026-11-22", nights: 7, breakfast: true }, { serp: async () => ({ serp: { hotels: [serp.hotels[0]] } }) })).dropped.join(), /без тарифа с завтраком: 1/);
  // Самый дешёвый тариф отеля — без питания, но есть дороже с завтраком: берём его, а не отбрасываем отель.
  const twoRates = { hotels: [{ ...serp.hotels[0], rates: [serp.hotels[0].rates[0], { ...serp.hotels[1].rates[0], payment_options: { payment_types: [{ show_amount: "9900", show_currency_code: "RUB" }] } }] }] };
  const picked = lodgingOffersFrom(twoRates, { ...q, breakfast: true, freeCancellation: true });
  assert.deepEqual(picked.map((o) => [o.price.amount, o.breakfast]), [[9900, true]]);
  assert.match((await liveLodging({ city: "Сочи", checkIn: "2026-11-22", nights: 7, childrenAges: [18] })).problem, /childrenAges/);
});

test("liveRoundTrips: билет туда-обратно — пара «туда с ценой, обратно 0 ₽ в том же билете», прилёт обратно в поясе дома", async () => {
  process.env.TRAVELPAYOUTS_TOKEN = "тест";
  Date.now = () => BEFORE_TRIP;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://autocomplete.travelpayouts.com/")) {
      return u.includes(encodeURIComponent("Ташкент")) ? json([{ code: "TAS", name: "Ташкент", country_code: "UZ" }]) : json([{ code: "IST", name: "Стамбул", country_code: "TR" }]);
    }
    if (u.endsWith("/data/ru/cities.json")) {
      return json([{ code: "TAS", name: "Ташкент", country_code: "UZ", time_zone: "Asia/Tashkent" }, { code: "IST", name: "Стамбул", country_code: "TR", time_zone: "Europe/Istanbul" }]);
    }
    assert.match(u, /one_way=false/);
    assert.match(u, /departure_at=2026-09-15&return_at=2026-09-20/);
    return json({ success: true, data: [{ ...flight("IST", 31000, 300, [2026, 9, 15, 13, 30]), return_at: "2026-09-20T18:00:00+03:00", duration_back: 270, return_transfers: 1 }] });
  };
  const r = await liveRoundTrips({ from: "Ташкент", to: "Стамбул", date: "2026-09-15", returnDate: "2026-09-20" });
  assert.equal(r.problem, undefined);
  const [{ out, back }] = r.pairs;
  assert.equal(out.price.amount, 31000);
  assert.match(out.title, /^рейс .*цена за оба направления$/);
  assert.deepEqual([back.price.amount, back.bundledWith, back.component], [0, out.id, "transport_back"]);
  assert.equal(back.arriveAt, "2026-09-21T00:30:00+05:00", "18:00 по Стамбулу + 4 ч 30 мин = 00:30 по Ташкенту");
  assert.match(back.title, /Стамбул 18:00 → Ташкент 00:30, пересадок: 1/);
});

test("liveChinaTrains: поезда «как сегодня» со страницы маршрута trip.com — на нужную дату, в рублях, с пометкой", async () => {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://autocomplete.travelpayouts.com/")) {
      return u.includes(encodeURIComponent("Шанхай")) ? json([{ code: "SHA", name: "Шанхай", country_code: "CN" }]) : json([{ code: "HGH", name: "Ханчжоу", country_code: "CN" }]);
    }
    throw new Error(`неожиданный запрос ${u}`);
  };
  // Форма снята со страницы 2026-10-26.
  const state = {
    components: [
      null,
      { props: { todayDate: "2026-10-26 18:38:04", todayRoutes: [
        { trainNumber: "G7359", departTime: "18:40", departName: "Shanghai Hongqiao", arrivalName: "Hangzhou East", interval: "49m", lowestPrice: { price: 10.14, currency: "USD", showPrice: "US$10.14" } },
        { trainNumber: "Z281", departTime: "23:10", departName: "Shanghai", arrivalName: "Hangzhou", interval: "1h 5m", lowestPrice: { price: 4, currency: "USD", showPrice: "US$4.00" } },
        { trainNumber: "Z281", departTime: "23:10", departName: "Shanghai", arrivalName: "Hangzhou South", interval: "25h 5m", lowestPrice: { price: 5, currency: "USD", showPrice: "US$5.00" } },
      ] } },
      { props: { routeSummaries: { TrainNumPerDay: { value: "Around 340" }, FirstTrain: { value: "04:08" }, LastTrain: { value: "22:30" } } } },
    ],
  };
  const pages = [];
  const r = await liveChinaTrains(
    { from: "Шанхай", to: "Ханчжоу", date: "2026-11-05" },
    { page: async (u) => (pages.push(u), { html: `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { initialState: state } } })}</script>` }), rate: async () => 80, cities: async () => new Map([["SHA", { nameEn: "Shanghai" }], ["HGH", { nameEn: "Hangzhou" }]]), now: Date.parse("2026-10-26T12:00:00Z") },
  );
  assert.deepEqual(pages, ["https://www.trip.com/trains/china/route/shanghai-to-hangzhou/"]);
  const [g, z] = r.offers;
  assert.equal(g.departAt, "2026-11-05T18:40:00+08:00");
  assert.equal(g.arriveAt, "2026-11-05T19:29:00+08:00");
  assert.deepEqual(g.price, { amount: 811, currency: "RUB" });
  assert.match(g.title, /^поезд G7359, Shanghai Hongqiao 18:40 → Hangzhou East 19:29, 49 мин в пути$/);
  assert.match(g.note, /^Поезд и цена — как сегодня \(2026-10-26\) по trip\.com: US\$10\.14 за самое дешёвое место; на 2026-11-05 расписание и цену проверь по ссылке\. Маршрут: поездов в день: Around 340, первый 04:08, последний 22:30$/);
  assert.equal(z.arriveAt, "2026-11-06T00:15:00+08:00");
  assert.match(z.title, /00:15 \(\+1\), 1 ч 5 мин в пути$/);
  const far = r.offers[2];
  assert.match(far.title, /Hangzhou South 00:15 \(\+2\), 25 ч 5 мин в пути$/, "тот же номер до другого вокзала — отдельный вариант; сдвиг дня точный");
  assert.notEqual(far.id, z.id);
});

test("liveEuropeTrains: самый дешёвый поезд дня с ценой на дату; дальше окна — причина со ссылкой (решение автора 2026-10-26)", async () => {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://autocomplete.travelpayouts.com/")) {
      return u.includes(encodeURIComponent("Берлин")) ? json([{ code: "BER", name: "Берлин", country_code: "DE" }]) : json([{ code: "MUC", name: "Мюнхен", country_code: "DE" }]);
    }
    throw new Error(`неожиданный запрос ${u}`);
  };
  // Форма снята со страницы 2026-10-26.
  const state = { moduleList: [null, { props: { seoLowestPrice: [
    { priceDay: 20261029, amount: { price: 59.33, currency: "USD", showAmount: "US$59.33" }, transportNumber: "1009", departureTime: "12:05", duration: 280, transfersCount: 0 },
    { priceDay: 20261031, amount: { price: 29.05, currency: "USD", showAmount: "US$29.05" }, transportNumber: "605-729", departureTime: "23:29", duration: 318, transfersCount: 1 },
  ] } }] };
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { initialState: state } } })}</script>`;
  const deps = { page: async () => ({ html }), rate: async () => 80, cities: async () => new Map([["BER", { nameEn: "Berlin" }], ["MUC", { nameEn: "Munich" }]]), now: Date.parse("2026-10-26T12:00:00Z") };
  const r = await liveEuropeTrains({ from: "Берлин", to: "Мюнхен", date: "2026-10-31" }, deps);
  const [o] = r.offers;
  assert.equal(o.departAt, "2026-10-31T23:29:00+01:00", "31.10 — уже зимнее время");
  assert.equal(o.arriveAt, "2026-11-01T04:47:00+01:00");
  assert.match(o.title, /^поезд 605-729, Берлин 23:29 → Мюнхен 04:47 \(\+1\), 5 ч 18 мин в пути, пересадок: 1$/);
  assert.deepEqual(o.price, { amount: 2324, currency: "RUB" });
  // Ночь перевода часов (25.10.2026, 03:00 → 02:00): 23:00 летнего + 5 ч = 03:00 зимнего, а не 04:00.
  const dstState = { moduleList: [{ props: { seoLowestPrice: [{ priceDay: 20261024, amount: { price: 10, currency: "USD" }, transportNumber: "N1", departureTime: "23:00", duration: 300, transfersCount: 0 }] } }] };
  const dst = await liveEuropeTrains({ from: "Берлин", to: "Мюнхен", date: "2026-10-24" }, { ...deps, now: 0, page: async () => ({ html: `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { initialState: dstState } } })}</script>` }) });
  assert.equal(dst.offers[0].departAt, "2026-10-24T23:00:00+02:00");
  assert.equal(dst.offers[0].arriveAt, "2026-10-25T03:00:00+01:00");
  assert.match((await liveEuropeTrains({ from: "Берлин", to: "Мюнхен", date: "2026-10-31" }, { ...deps, rate: async () => null })).say, /Курс ЦБ сейчас недоступен/);
  const far = await liveEuropeTrains({ from: "Берлин", to: "Мюнхен", date: "2026-11-20" }, deps);
  assert.match(far.say, /цены есть только до 31\.10; расписание и цены: https:\/\/www\.trip\.com\/trains\/germany\/route\/berlin-to-munich\//);
});

test("визы из Википедии: режим, срок, дата окончания безвиза; UK не затирает GB; {{Optional}} (2026-10-26)", () => {
  // Строки сняты с «Visa requirements for Russian citizens» 2026-10-26.
  const wiki = [
    "| {{flag|Montenegro}}\n| {{yes|Visa not required}}<ref>x</ref>\n|data-sort-value=\"30\"| 30 days\n|\n*Visa not required until November 1, 2026.",
    "| {{flag|United Kingdom}} and [[Crown dependencies]]\n| {{no|Visa required}}<ref>x</ref>\n|\n|",
    "| {{flag|Egypt}}\n| {{Optional|eVisa / Visa on arrival}}<ref>x</ref>\n|data-sort-value=\"30\"| 30 days",
    "| {{flag|Indonesia}} || 10 June 2015<ref>история</ref>",
    "| {{flag|Indonesia}}\n| {{Optional|e-VOA / Visa on arrival}}\n| 30 days",
    "| {{flag|South Korea}}\n| {{yes|Electronic Travel Authorization}}\n| 60 days",
    "| {{flag|Abkhazia}}\n| {{yes|Visa not required}}",
    "| {{flag|Germany}}\n| {{no|Visa required}}",
    "| {{flag|Vietnam}}\n| {{yes|Visa not required}}\n| 45 days",
    "| {{flag|Tokelau}}\n| {{no|Permit required}}",
  ].join("\n|-");
  const m = visasFromWiki(wiki);
  assert.deepEqual(m.get("ME"), { status: "visa free", days: 30, until: "2026-11-01" });
  assert.deepEqual(m.get("GB"), { status: "visa required", days: null, until: null });
  assert.equal(m.get("EG").status, "visa on arrival");
  assert.equal(m.get("ID").status, "visa on arrival", "строка истории без режима не мешает основной");
  assert.equal(m.get("KR").status, "eta");
  assert.equal(m.get("DE").status, "visa required", "Германия — DE, а не устаревший DD");
  assert.equal(m.get("VN").days, 45, "Вьетнам — VN, а не VD");
  assert.equal(m.get("TK").status, "permit", "разрешение — не «въезд закрыт»");
  assert.equal(m.size, 8, "территория без ISO-кода пропущена");
});

test("liveSchedule: лимит Расписаний — «не отвечают», а не «город неизвестен»; код города запоминается", async () => {
  process.env.YANDEX_RASP_API_KEY = "секретный-ключ";
  let settlementCalls = 0;
  let limited = true;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://autocomplete.travelpayouts.com/")) {
      return json([{ code: "UFA", name: "Уфа", country_code: "RU", coordinates: { lon: 55.96, lat: 54.73 } }]);
    }
    if (u.includes("/nearest_settlement/")) return (settlementCalls += 1, limited ? json({}, 429) : json({ code: "c172" }));
    return json({ segments: [] });
  };
  const r = await liveSchedule({ from: "Уфа", to: "Уфа", date: "2026-11-21" });
  assert.match(r.problem, /HTTP 429/);
  assert.match(r.say, /не отвечают/);
  limited = false;
  settlementCalls = 0;
  await liveSchedule({ from: "Уфа", to: "Уфа", date: "2026-11-21" });
  await liveSchedule({ from: "Уфа", to: "Уфа", date: "2026-11-22" });
  assert.ok(settlementCalls <= 2, `код города берётся из памяти, а запросов было ${settlementCalls}`);
});

test("визы: две группы по цветам Passport Index, текст всегда называет визу (решение автора 2026-10-27)", async () => {
  // Википедия не ответила — данные из датасета; группы для паспорта РФ поправлены по странице Passport Index.
  globalThis.fetch = async (url) =>
    String(url).includes("wikipedia") ? json({}, 503) : json({ RU: { IN: { status: "e-visa", days: 30 }, AL: { status: "e-visa", days: 90 }, LK: { status: "visa on arrival", days: 30 }, KR: { status: "eta", days: 60 } } });
  const india = await visaFor("RU", "IN");
  assert.equal(india.rank, 0, "у Passport Index Индия синяя — первая группа");
  assert.match(india.text, /нужна электронная виза до 30 дней — оформить заранее/, "но текст говорит, что виза нужна");
  assert.equal((await visaFor("RU", "AL")).rank, 2, "красная электронная виза — вторая группа");
  const lanka = await visaFor("RU", "LK");
  assert.deepEqual([lanka.rank, lanka.status], [2, "eta"], "Шри-Ланка у Passport Index жёлтая — ETA");
  assert.match(lanka.text, /ETA\) до 30 дней/, "срок — со страницы Passport Index");
  assert.equal((await visaFor("RU", "KR")).rank, 2, "ETA — вторая группа");
});

test("liveLodging: «Московская область» — регион, а не первый город подсказки; spa — фильтром выдачи и по отметке (2026-10-27)", async () => {
  // Подсказка Ostrovok снята 2026-10-27: регион идёт первым, но тип у него не City.
  globalThis.fetch = async () =>
    json({ regions: [
      { id: 965825039, type: "Province (State)", name: "Московская область", country_code: "RU", slug: "russia/central_russia_podmoskovie_vicinity" },
      { id: 179603, type: "City", name: "Химки", country_code: "RU", slug: "russia/khimki" },
    ] });
  const hotel = (id, name, city, marks) => ({
    static_vm: { master_id: id, otahotel_id: `h${id}`, name, city, search_region_center_distance: 104, serp_filters: marks },
    rates: [{ room_name: "Номер Standard", payment_options: { payment_types: [{ show_amount: "8902", show_currency_code: "RUB" }] } }],
  });
  const urls = [];
  const r = await liveLodging(
    { city: "Московская область", checkIn: "2026-10-31", nights: 1, guests: 2, spa: true },
    { serp: async (u) => (urls.push(u), { serp: { search_finished: true, hotels: [hotel(1, "ЭкоДеревушка", "Коломна", ["has_spa"]), hotel(2, "Без бани", "Тверь", [])] } }) },
  );
  assert.match(urls[0], /\/hotel\/russia\/central_russia_podmoskovie_vicinity\/.*amenities=has_spa/);
  assert.deepEqual(r.offers.map((o) => o.title), ["ЭкоДеревушка, Коломна — Номер Standard, 104,0 км от центра региона"]);
});

test("cheapDestinations: короткое окно выезда — каждый день, а не выборка месяца (ревью Codex 2026-10-27)", async () => {
  process.env.TRAVELPAYOUTS_TOKEN = "токен";
  Date.now = () => Date.parse("2026-10-27T12:00:00Z");
  const asked = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("cities.json")) return json([]);
    if (u.startsWith("https://autocomplete.travelpayouts.com/")) return json([{ code: "MOW", name: "Москва", country_code: "RU", coordinates: { lon: 37.6, lat: 55.75 } }]);
    asked.push(new URL(u).searchParams.get("departure_at"));
    return json({ success: true, data: [] });
  };
  await cheapDestinations({ from: "Москва", departure: "2026-12-30", departureUntil: "2027-01-02", stayNights: 5 });
  assert.deepEqual([...asked].sort(), ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
});

test("cheapDestinations: месяц — каждый день выезда, а не 1, 8, 15 и 22; несколько месяцев — каждый N-й (2026-10-27)", async () => {
  process.env.TRAVELPAYOUTS_TOKEN = "токен";
  Date.now = () => Date.parse("2026-10-27T12:00:00Z");
  let asked = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("cities.json")) return json([{ code: "AYT", name: "Анталья", country_code: "TR", coordinates: { lon: 30.7, lat: 36.9 } }]);
    if (u.startsWith("https://autocomplete.travelpayouts.com/")) return json([{ code: "MOW", name: "Москва", country_code: "RU", coordinates: { lon: 37.6, lat: 55.75 } }]);
    const q = new URL(u).searchParams;
    asked.push(q.get("departure_at"));
    // Анталья в кэше только с выездом 3-го — выборка 1, 8, 15, 22 её теряла.
    const data = q.get("departure_at") === "2026-11-03"
      ? [{ origin: "MOW", destination: "AYT", price: 30000, departure_at: "2026-11-03T10:00:00+03:00", return_at: "2026-11-10T12:00:00+03:00", link: "/search/MOW0311AYT10111", duration_to: 270, duration_back: 280, transfers: 0, return_transfers: 0 }]
      : [];
    return json({ success: true, data });
  };
  const r = await cheapDestinations({ from: "Москва", departure: "2026-11", stayNights: 7 });
  assert.equal(asked.length, 30);
  assert.deepEqual([asked.sort()[0], asked.at(-1)], ["2026-11-01", "2026-11-30"]);
  // Справочник городов кэшируется на процесс — сверяем по коду, а не по названию.
  assert.deepEqual(r.destinations.map((d) => [d.code, d.departAt.slice(0, 10), d.nights]), [["AYT", "2026-11-03", 7]]);

  // Текущий месяц — с завтрашнего дня, без прошедших.
  asked = [];
  Date.now = () => Date.parse("2026-10-27T12:00:00Z");
  await cheapDestinations({ from: "Москва", departure: "2026-10", stayNights: 3 });
  assert.deepEqual(asked.sort(), ["2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31"]);

  // «Любые даты до 1 января» — три месяца: каждый третий день от начала окна, первый день — в выборке.
  asked = [];
  await cheapDestinations({ from: "Москва", departure: "2026-11", departureUntil: "2027-01-01", stayNights: 7 });
  asked.sort();
  assert.equal(asked[0], "2026-11-01");
  assert.ok(asked.length <= 31, `запросов ${asked.length}`);
  assert.ok(asked.every((d) => d <= "2027-01-01"));
});

test("partnerLinks: без номера проекта — как есть; с ним — пачками до 10, кэш, только успешные tp.media (2026-10-27)", async () => {
  const { partnerLinks } = await import("./live.mjs");
  const urls = Array.from({ length: 12 }, (_, i) => `https://ostrovok.ru/hotel/x${i}/`);
  assert.deepEqual(await partnerLinks(urls, { env: { TRAVELPAYOUTS_TOKEN: "t", TRAVELPAYOUTS_MARKER: "1" } }), { links: {} });
  const bodies = [];
  const fetchImpl = async (_u, o) => {
    const b = JSON.parse(o.body);
    bodies.push(b);
    return { json: async () => ({ result: { links: b.links.map((l, i) => (i === 0 && bodies.length === 1 ? { url: l.url, code: "error" } : { url: l.url, code: "success", partner_url: `https://tp.media/r?u=${encodeURIComponent(l.url)}` })) } }) };
  };
  const env = { TRAVELPAYOUTS_TOKEN: "t", TRAVELPAYOUTS_MARKER: "777", TRAVELPAYOUTS_TRS: "573504" };
  const r = await partnerLinks(urls, { fetchImpl, env });
  assert.deepEqual(bodies.map((b) => b.links.length), [10, 2]);
  assert.equal(bodies[0].trs, 573504);
  assert.equal(Object.keys(r.links).length, 11, "неудачная ссылка — без замены");
  await partnerLinks(urls.slice(1), { fetchImpl, env });
  assert.equal(bodies.length, 2, "повтор — из кэша");
});

test("findCity: подсказка Travelpayouts — только при совпадении названия; иначе геокодер (прод 2026-10-27: «Тверь» → Тель-Авив)", async () => {
  const tp = { "Тверь": [{ code: "TLV", name: "Тель-Авив", country_code: "IL", coordinates: { lat: 32.09, lon: 34.78 } }],
    "Питер": [{ code: "LED", name: "Санкт-Петербург", country_code: "RU", coordinates: { lat: 59.93, lon: 30.36 } }],
    "Красная Поляна": [{ code: "AER", name: "Сочи", country_code: "RU", coordinates: { lat: 43.43, lon: 39.93 } }],
    "Казань": [{ code: "KZN", name: "Казань", country_code: "RU", coordinates: { lat: 55.79, lon: 49.12 } }] };
  const geo = { "Тверь": [{ name: "Тверь", country_code: "RU", latitude: 56.86, longitude: 35.9, population: 420065, feature_code: "PPLA" }],
    "Сысерть": [{ name: "Сысерть", country_code: "RU", latitude: 56.5, longitude: 60.82, population: 21942, feature_code: "PPLA2" }],
    "Питер": [{ name: "Питер", country_code: "RU", latitude: 59.13, longitude: 56.2, population: 300, feature_code: "PPL" }],
    "Красная Поляна": [{ name: "Красная Поляна", country_code: "RU", latitude: 56.24, longitude: 51.14, population: 7828, feature_code: "PPL" },
      { name: "Красная Поляна", country_code: "RU", latitude: 43.68, longitude: 40.2, population: 4020, feature_code: "PPL" }] };
  const asked = [];
  process.env.TRAVELPAYOUTS_TOKEN = "тест";
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    const term = u.searchParams.get("term") ?? u.searchParams.get("name");
    asked.push(`${u.hostname.split(".")[0]}:${term}`);
    const body = u.hostname.startsWith("geocoding") ? { results: geo[term] ?? [] } : (tp[term] ?? []);
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const tver = await findCity("Тверь");
  assert.deepEqual([tver.name, tver.code, tver.coordinates.lat], ["Тверь", null, 56.86], "крупный город далеко от подсказки — геокодер");
  assert.equal((await findCity("Сысерть")).name, "Сысерть", "подсказка пуста — геокодер");
  assert.equal((await findCity("Питер")).code, "LED", "деревня «Питер» за 1500 км — не перебивает Петербург");
  assert.deepEqual((await findCity("Красная Поляна")).coordinates, { lat: 43.68, lon: 40.2 }, "из одноимённых — ближайшая к подсказке");
  assert.equal((await findCity("Казань")).code, "KZN");
  assert.ok(!asked.includes("geocoding-api:Казань"), "совпало — геокодер не спрашиваем");
  assert.deepEqual(await liveFlights({ from: "Казань", to: "Тверь", date: "2099-01-01" }).then((r) => [r.notFound, r.offers.length]), [true, 0], "без аэропорта — «рейсов нет», а не сбой");
  const down = async (url) => (String(url).includes("geocoding") ? new Response("сбой", { status: 503 }) : new Response(JSON.stringify(tp["Тверь"]), { status: 200 }));
  globalThis.fetch = down;
  assert.match((await findCity("Тверь")).problem, /поиск города/, "геокодер упал — не Тель-Авив, а сбой");
});

test("findCity: горнолыжный курорт из geo/resorts.json — его точка, а не похожий город (прод 2026-10-27: «Домбай» → Дубай)", async () => {
  const list = [{ name: "Эльбрус", aka: ["Приэльбрусье"], countryCode: "RU", coordinates: { lat: 43.26, lon: 42.48 } }];
  assert.deepEqual(resortNamed("приэльбрусье", list), { code: null, name: "Эльбрус", countryCode: "RU", coordinates: { lat: 43.26, lon: 42.48 }, noAirport: true, resort: true });
  assert.equal(resortNamed("Нальчик", list), null);
  process.env.TRAVELPAYOUTS_TOKEN = "тест";
  globalThis.fetch = async () => new Response(JSON.stringify([{ code: "DXB", name: "Дубай", country_code: "AE", coordinates: { lat: 25.2, lon: 55.3 } }]), { status: 200 });
  const dombay = await findCity("Домбай");
  assert.deepEqual([dombay.name, dombay.code, dombay.countryCode], ["Домбай", null, "RU"], "Домбай — из списка курортов в репозитории");
});

test("liveTaxi: у города нет своего тарифа — тариф столицы с пометкой (решение автора 2026-10-27)", async () => {
  const moscow = { base: 99, includedKm: 0, includedMin: 0, perKm: 20, perMin: 10, currency: "RUB" };
  const deps = {
    tariff: async (city) => (city === "Москва" ? { tariff: moscow, url: "https://taxi.yandex.ru/moscow/tariff/" } : { problem: "страницы тарифа нет", notFound: true }),
    route: async () => ({ km: 5, minutes: 10, rub: 300 }),
    rate: async () => 1,
    findCity: async () => ({ countryCode: "RU" }),
  };
  const point = { point: [60.8, 56.5], label: "вокзал", key: "center", approx: true };
  const r = await liveTaxi({ city: "Сысерть", arrival: point, departure: point, lodging: { id: "h", coordinates: [60.81, 56.5] } }, deps);
  assert.equal(r.offer.price.amount, 600);
  assert.match(r.offer.note, /по тарифу столицы \(Москва\)/);
  const abroad = await liveTaxi({ city: "Иу", arrival: point, departure: point, lodging: { id: "h", coordinates: [1, 1] } }, { ...deps, findCity: async () => ({ countryCode: "CN" }) });
  assert.match(abroad.say, /доезд не посчитать/, "столицы другой страны не знаем — честно не считаем");
});

test("raspGet: ключ на лимите (429) откладывается, запрос повторяется со следующим (решение автора 2026-10-27)", async () => {
  process.env.YANDEX_RASP_API_KEY = "ключ-раз, ключ-два";
  const used = [];
  globalThis.fetch = async (url) => {
    const key = new URL(String(url)).searchParams.get("apikey");
    used.push(key);
    return key === "ключ-раз" ? new Response("{}", { status: 429 }) : new Response(JSON.stringify({ code: "c213" }), { status: 200 });
  };
  assert.equal((await raspGet("/nearest_settlement/?lat=1&lng=2")).json.code, "c213");
  assert.deepEqual(used, ["ключ-раз", "ключ-два"]);
  await raspGet("/nearest_settlement/?lat=3&lng=4");
  assert.deepEqual(used.slice(2), ["ключ-два"], "отложенный ключ не трогаем");
  globalThis.fetch = async () => new Response("{}", { status: 429 });
  assert.match((await raspGet("/search/?from=a&to=b")).problem, /429 — все ключи Расписаний на лимите \(2\)/);
  process.env.YANDEX_RASP_API_KEY = "отозванный,рабочий";
  globalThis.fetch = async (url) => (String(url).includes("apikey=%D0%BE") ? new Response("{}", { status: 403 }) : new Response(JSON.stringify({ code: "c2" }), { status: 200 }));
  assert.equal((await raspGet("/nearest_settlement/?lat=5&lng=6")).json.code, "c2", "отозванный ключ (403) — следующий");
  // Удачный ответ — из памяти, без запроса, со временем получения (решение автора 2026-10-27: беречь лимит).
  let calls = 0;
  globalThis.fetch = async () => (calls += 1, new Response(JSON.stringify({ code: "новый" }), { status: 200 }));
  const again = await raspGet("/nearest_settlement/?lat=5&lng=6");
  assert.deepEqual([again.json.code, calls], ["c2", 0]);
  assert.match(again.fetchedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test("browserSlots: не больше N браузеров разом, слот освобождается после ошибки, ожидание — с пределом и данными", async () => {
  const slot = browserSlots(2, 50);
  let now = 0;
  let peak = 0;
  const work = (ms, fail = false) =>
    slot(async () => {
      peak = Math.max(peak, (now += 1));
      await new Promise((r) => setTimeout(r, ms));
      now -= 1;
      if (fail) throw new Error("упал");
      return { ok: true };
    });
  const runs = [work(10, true), work(10), work(10), work(10)].map((p) => p.catch((e) => e.message));
  assert.deepEqual(await Promise.all(runs), ["упал", { ok: true }, { ok: true }, { ok: true }]);
  assert.equal(peak, 2);
  // Оба слота заняты дольше предела ожидания — третий получает причину данными, а не вечное ожидание.
  const long = [work(120), work(120)];
  const late = await work(1);
  assert.match(late.problem, /занят/);
  await Promise.all(long);
  assert.deepEqual(await work(1), { ok: true });
});
