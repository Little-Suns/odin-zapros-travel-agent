#!/usr/bin/env node
// Самопроверка pricePackage: сначала реальные суммы из scenarios/reference-v1.json
// (чтобы не сверяться с придуманными числами), потом граничные случаи, которых
// в согласованных сценариях пока нет — курс валюты, битые ссылки bundledWith,
// дубли и т.п. Такие случаи собираются вручную, по образцу sampleDoc() из
// scenarios/validate.mjs: минимальный, но реалистичный снимок под конкретную проверку.
//   node src/pricing.test.mjs
//
// Сети и ключей не требует: pricePackage сам их не использует, а тестовые
// снимки — обычные JS-объекты в памяти.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pricePackage, comparePackages } from "./pricing.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const referencePath = join(here, "..", "scenarios", "reference-v1.json");
const reference = JSON.parse(readFileSync(referencePath, "utf8"));

const scenarioById = (id) => {
  const s = reference.scenarios.find((sc) => sc.id === id);
  if (!s) throw new Error(`в reference-v1.json нет сценария ${id} — тест устарел`);
  return s;
};
// Цена берётся из самого снимка, а не задваивается магическим числом в тесте:
// если реальные данные обновятся, тест не разойдётся с ними сам по себе.
const priceOf = (s, id) => s.offers.find((o) => o.id === id).price.amount;


// ---- реальные данные: spb_ekb_business_trip (единственный approved-сценарий) ----

test("эталон «агрегаторы» сходится с totalRub из reference-v1.json", () => {
  const s = scenarioById("spb_ekb_business_trip");
  const result = pricePackage(s, s.baselines.aggregator.offerIds);
  assert.equal(result.totalRub, s.baselines.aggregator.totalRub);
  assert.deepEqual(result.problems, []);
});

test("эталон «эксперт» сходится с totalRub из reference-v1.json", () => {
  const s = scenarioById("spb_ekb_business_trip");
  const result = pricePackage(s, s.baselines.expert.offerIds);
  assert.equal(result.totalRub, s.baselines.expert.totalRub);
  assert.deepEqual(result.problems, []);
});

test("day_plan без цены (meetings_ekb_city) виден справочно, но не входит в сумму (С1)", () => {
  const s = scenarioById("spb_ekb_business_trip");
  const result = pricePackage(s, s.baselines.expert.offerIds);
  assert.ok(!result.breakdown.some((e) => e.offerId === "meetings_ekb_city"));
  assert.deepEqual(result.reference.map((e) => [e.offerId, e.rub]), [["meetings_ekb_city", null]]);
});

test("breakdown содержит ровно ценовые части эталона «эксперт», сумма разбивки равна totalRub", () => {
  const s = scenarioById("spb_ekb_business_trip");
  const result = pricePackage(s, s.baselines.expert.offerIds);
  const ids = result.breakdown.map((e) => e.offerId).sort();
  assert.deepEqual(ids, ["aeroflot_su6404_back", "aeroflot_su6417_out", "tea_rose_hotel", "taxi_ekb_estimate"].sort());
  assert.equal(result.breakdown.reduce((sum, e) => sum + e.rub, 0), result.totalRub);
});

test("обратный сегмент билета (цена 0, bundledWith) входит в breakdown нулём без проблем", () => {
  const s = scenarioById("spb_ekb_business_trip");
  const result = pricePackage(s, s.baselines.expert.offerIds);
  const back = result.breakdown.find((e) => e.offerId === "aeroflot_su6404_back");
  assert.ok(back, "обратный сегмент должен попасть в breakdown");
  assert.equal(back.rub, 0);
});

test("выбрана только половина билета (без обратного сегмента) — проблема, взятый сегмент остаётся в сумме", () => {
  const s = scenarioById("spb_ekb_business_trip");
  const result = pricePackage(s, ["aeroflot_su6417_out", "tea_rose_hotel"]);
  assert.ok(result.problems.some((p) => p.includes("aeroflot_su6417_out") && p.includes("aeroflot_su6404_back")));
  assert.equal(result.totalRub, priceOf(s, "aeroflot_su6417_out") + priceOf(s, "tea_rose_hotel"));
});

test("выбран только обратный сегмент без прямого — та же проблема с другого конца", () => {
  const s = scenarioById("spb_ekb_business_trip");
  const result = pricePackage(s, ["onetwotrip_su_rt_back"]);
  assert.ok(result.problems.some((p) => p.includes("onetwotrip_su_rt_back") && p.includes("onetwotrip_su_rt_out")));
});

test("несуществующий offerId — проблема, из расчёта исключён, остальное посчитано", () => {
  const s = scenarioById("spb_ekb_business_trip");
  const result = pricePackage(s, ["tea_rose_hotel", "no_such_offer"]);
  assert.ok(result.problems.some((p) => p.includes("no_such_offer") && p.includes("нет") && p.includes("снимке")));
  assert.equal(result.totalRub, priceOf(s, "tea_rose_hotel"));
});

test("повтор offerId в запросе — проблема, сумма не задваивается", () => {
  const s = scenarioById("spb_ekb_business_trip");
  const result = pricePackage(s, ["tea_rose_hotel", "tea_rose_hotel"]);
  assert.equal(result.totalRub, priceOf(s, "tea_rose_hotel"));
  assert.equal(result.breakdown.length, 1);
  assert.ok(result.problems.some((p) => p.includes("tea_rose_hotel") && p.includes("дважды")));
});

// ---- граничные случаи: в согласованных сценариях таких данных нет (fx пустой,
// битых ссылок и дублей в reference-v1.json быть не должно — валидатор их не пропустит),
// поэтому собираем минимальный снимок под конкретную проверку, как sampleDoc() в validate.mjs ----

test("платное место плана идёт в reference, а не в сумму (С1 целиком)", () => {
  const snapshot = {
    offers: [{ id: "museum", component: "day_plan", title: "Музей", price: { amount: 500, currency: "RUB" } }],
  };
  const result = pricePackage(snapshot, ["museum"]);
  assert.equal(result.totalRub, 0);
  assert.deepEqual(result.breakdown, []);
  assert.equal(result.reference.length, 1);
  assert.equal(result.reference[0].rub, 500);
});

test("цена в валюте с курсом из fx пересчитывается по этому курсу (С6)", () => {
  const snapshot = {
    fx: [{ currency: "CNY", rateToRub: 12.9285 }],
    offers: [{ id: "hotel_cn", component: "lodging", title: "Отель", price: { amount: 100, currency: "CNY" } }],
  };
  const result = pricePackage(snapshot, ["hotel_cn"]);
  assert.equal(result.totalRub, Math.round(100 * 12.9285));
  assert.deepEqual(result.problems, []);
  assert.equal(result.breakdown[0].currency, "CNY");
  assert.equal(result.breakdown[0].amount, 100); // исходная цена в валюте источника не прячется
});

test("обязательный налог в другой валюте входит в полную стоимость жилья", () => {
  const snapshot = {
    fx: [{ currency: "UZS", rateToRub: 0.0074 }],
    offers: [{
      id: "samarkand_hotel", component: "lodging", title: "Отель",
      price: { amount: 7000, currency: "RUB", extras: [{ amount: 291200, currency: "UZS" }] },
    }],
  };
  const result = pricePackage(snapshot, ["samarkand_hotel"]);
  assert.equal(result.totalRub, Math.round(7000 + 291200 * 0.0074));
  assert.deepEqual(result.problems, []);
  assert.equal(result.breakdown[0].rub, result.totalRub);
});

test("обязательный налог без курса делает цену непригодной для сравнения", () => {
  const snapshot = { offers: [{ id: "hotel", component: "lodging", price: {
    amount: 7000, currency: "RUB", extras: [{ amount: 291200, currency: "UZS" }],
  } }] };
  const result = pricePackage(snapshot, ["hotel"]);
  assert.equal(result.totalRub, 0);
  assert.ok(result.problems.some((p) => p.includes("UZS")));
});

test("валюта без курса в fx — предложение исключено из суммы и breakdown, курс 1 не подставляется (С6)", () => {
  const snapshot = {
    fx: [],
    offers: [{ id: "hotel_cn", component: "lodging", title: "Отель", price: { amount: 100, currency: "CNY" } }],
  };
  const result = pricePackage(snapshot, ["hotel_cn"]);
  assert.equal(result.totalRub, 0);
  assert.deepEqual(result.breakdown, []);
  assert.ok(result.problems.some((p) => p.includes("hotel_cn") && p.includes("CNY")));
});

test("нулевая цена не требует курса даже без валюты в fx (обратный сегмент — частный случай)", () => {
  const snapshot = {
    fx: [],
    offers: [{ id: "free", component: "transport_back", title: "Обратно", price: { amount: 0, currency: "CNY" } }],
  };
  const result = pricePackage(snapshot, ["free"]);
  assert.equal(result.totalRub, 0);
  assert.deepEqual(result.problems, []);
  assert.equal(result.breakdown[0].rub, 0);
});

test("bundledWith ссылается в никуда — отдельная проблема про битые данные снимка", () => {
  const snapshot = {
    offers: [
      {
        id: "ghost_ticket",
        component: "transport_out",
        title: "Билет",
        price: { amount: 1000, currency: "RUB" },
        bundledWith: "no_such_pair",
      },
    ],
  };
  const result = pricePackage(snapshot, ["ghost_ticket"]);
  assert.ok(result.problems.some((p) => p.includes("ghost_ticket") && p.includes("no_such_pair") && p.includes("нет в снимке")));
});

test("notNeededReason у local_transport с ненулевой ценой — проблема, но позиция считается нулём", () => {
  const snapshot = {
    offers: [
      { id: "taxi", component: "local_transport", title: "Такси", notNeededReason: "всё рядом", price: { amount: 500, currency: "RUB" } },
    ],
  };
  const result = pricePackage(snapshot, ["taxi"]);
  assert.equal(result.totalRub, 0);
  assert.equal(result.breakdown[0].rub, 0);
  assert.ok(result.problems.some((p) => p.includes("taxi") && p.includes("notNeededReason")));
});

test("notNeededReason с явным нулём — не проблема, позиция нулевая", () => {
  const snapshot = {
    offers: [
      { id: "taxi", component: "local_transport", title: "Такси", notNeededReason: "всё рядом", price: { amount: 0, currency: "RUB" } },
    ],
  };
  const result = pricePackage(snapshot, ["taxi"]);
  assert.equal(result.totalRub, 0);
  assert.deepEqual(result.problems, []);
});

test("неизвестный component — предложение исключено из пакета с проблемой", () => {
  const snapshot = {
    offers: [{ id: "weird", component: "space_travel", title: "?", price: { amount: 1, currency: "RUB" } }],
  };
  const result = pricePackage(snapshot, ["weird"]);
  assert.equal(result.totalRub, 0);
  assert.deepEqual(result.breakdown, []);
  assert.ok(result.problems.some((p) => p.includes("weird") && p.includes("component")));
});

test("некорректная цена (amount не число) — предложение исключено, а не превращает сумму в NaN", () => {
  const snapshot = {
    offers: [{ id: "broken_price", component: "lodging", title: "Отель", price: { amount: "много", currency: "RUB" } }],
  };
  const result = pricePackage(snapshot, ["broken_price"]);
  assert.equal(result.totalRub, 0);
  assert.ok(Number.isFinite(result.totalRub));
  assert.ok(result.problems.some((p) => p.includes("broken_price")));
});

test("цена без указанной валюты (не RUB, не 0) — предложение исключено с проблемой", () => {
  const snapshot = {
    offers: [{ id: "no_currency", component: "lodging", title: "Отель", price: { amount: 100 } }],
  };
  const result = pricePackage(snapshot, ["no_currency"]);
  assert.equal(result.totalRub, 0);
  assert.ok(result.problems.some((p) => p.includes("no_currency")));
});

test("сумма считается по неокруглённым ценам и округляется один раз — как в scenarios/validate.mjs", () => {
  const snapshot = {
    fx: [{ currency: "XAA", rateToRub: 1.4 }],
    offers: [
      { id: "a", component: "lodging", title: "A", price: { amount: 1, currency: "XAA" } },
      { id: "b", component: "lodging", title: "B", price: { amount: 1, currency: "XAA" } },
    ],
  };
  const result = pricePackage(snapshot, ["a", "b"]);
  // 1.4 + 1.4 = 2.8 → 3. Округление по позициям дало бы 1 + 1 = 2 и потеряло 0,8 ₽.
  // Считаем как scenarios/validate.mjs: арифметика обязана совпадать, иначе сверка
  // пакета агента с эталоном недействительна. Строки разбивки округлены отдельно, для показа.
  assert.equal(result.totalRub, 3);
  assert.equal(result.breakdown[0].rub, 1);
});

// ---- ошибка источника — данные, а не исключение ----

test("snapshot без offers — не бросает исключение, возвращает проблему-данные", () => {
  assert.doesNotThrow(() => pricePackage({}, ["x"]));
  const result = pricePackage({}, ["x"]);
  assert.equal(result.totalRub, 0);
  assert.deepEqual(result.breakdown, []);
  assert.deepEqual(result.reference, []);
  assert.equal(result.problems.length, 1);
  assert.ok(result.problems[0].includes("offers"));
});

test("offerIds пустой, не список или мусорного типа — не бросает исключение", () => {
  const s = scenarioById("spb_ekb_business_trip");
  for (const bad of [[], null, undefined, "tea_rose_hotel", 42]) {
    assert.doesNotThrow(() => pricePackage(s, bad));
    const result = pricePackage(s, bad);
    assert.equal(result.totalRub, 0);
    assert.ok(result.problems.length > 0);
  }
});

test("snapshot целиком мусор (null, число, строка, массив) — не бросает исключение", () => {
  for (const bad of [null, undefined, 42, "снимок", []]) {
    assert.doesNotThrow(() => pricePackage(bad, ["x"]));
  }
});

test("snapshot.fx не список — не бросает исключение, курсы не учитываются, остальное считается", () => {
  const snapshot = {
    fx: { currency: "CNY", rateToRub: 12.9 }, // должен быть список, а не один объект
    offers: [{ id: "a", component: "lodging", title: "A", price: { amount: 100, currency: "RUB" } }],
  };
  assert.doesNotThrow(() => pricePackage(snapshot, ["a"]));
  const result = pricePackage(snapshot, ["a"]);
  assert.equal(result.totalRub, 100); // цена в RUB курса не требует
  assert.ok(result.problems.some((p) => p.includes("fx")));
});

test("совсем каша в offerIds (объекты, вложенные массивы, undefined) — не бросает исключение", () => {
  const s = scenarioById("spb_ekb_business_trip");
  assert.doesNotThrow(() => pricePackage(s, [{}, [], null, undefined, 5, "tea_rose_hotel"]));
  const result = pricePackage(s, [{}, [], null, undefined, 5, "tea_rose_hotel"]);
  assert.equal(result.totalRub, priceOf(s, "tea_rose_hotel")); // единственный настоящий id всё же посчитан
});

// ---- прогон ----


// ---- comparePackages ----
// Сравнение вариантов пакета. Числа берутся из собранного сценария Сочи: у него оба эталона
// отличаются и ценой, и временем в дороге — ровно тот компромисс, ради которого расчёт написан.

await test("comparePackages: считает разницу в рублях и минутах на реальном сценарии", () => {
  const sochi = scenarioById("msk_sochi_beach");
  const r = comparePackages(sochi, [
    { label: "у агрегатора", offerIds: sochi.baselines.aggregator.offerIds },
    { label: "у перевозчика", offerIds: sochi.baselines.expert.offerIds },
  ]);
  assert.deepEqual(r.problems, []);
  const byLabel = Object.fromEntries(r.options.map((o) => [o.label, o]));
  assert.equal(byLabel["у агрегатора"].totalRub, sochi.baselines.aggregator.totalRub);
  assert.equal(byLabel["у перевозчика"].totalRub, sochi.baselines.expert.totalRub);
  assert.equal(r.cheapest, "у перевозчика");
  assert.equal(byLabel["у перевозчика"].deltaRub, 0);
  assert.equal(
    byLabel["у агрегатора"].deltaRub,
    sochi.baselines.aggregator.totalRub - sochi.baselines.expert.totalRub,
  );
  // Обратный рейс агрегатора идёт через Саратов больше суток — разница во времени обязана быть видна
  assert.ok(byLabel["у агрегатора"].deltaMinutes > 1000, "долгая пересадка должна дать разницу в часах");
  assert.equal(r.fastest, "у перевозчика");
  assert.equal(r.tradeoff, false, "здесь один вариант лучше по обоим показателям");
});

await test("comparePackages: компромисс виден, когда дешёвый и быстрый — разные варианты", () => {
  const snapshot = {
    offers: [
      { id: "long_out", component: "transport_out", price: { amount: 5000, currency: "RUB" },
        departAt: "2026-10-05T06:00:00+03:00", arriveAt: "2026-10-05T22:00:00+03:00" },
      { id: "short_out", component: "transport_out", price: { amount: 9000, currency: "RUB" },
        departAt: "2026-10-05T07:00:00+03:00", arriveAt: "2026-10-05T11:00:00+03:00" },
    ],
  };
  const r = comparePackages(snapshot, [
    { label: "дешевле", offerIds: ["long_out"] },
    { label: "быстрее", offerIds: ["short_out"] },
  ]);
  assert.equal(r.cheapest, "дешевле");
  assert.equal(r.fastest, "быстрее");
  assert.equal(r.tradeoff, true, "разные лидеры по цене и времени — это и есть компромисс");
  const fast = r.options.find((o) => o.label === "быстрее");
  assert.equal(fast.deltaRub, 4000);
  assert.equal(fast.deltaMinutes, 0);
  const cheap = r.options.find((o) => o.label === "дешевле");
  assert.equal(cheap.deltaMinutes, 12 * 60, "16 часов в пути против 4 — разница ровно 12 часов");
});

await test("comparePackages: непосчитанный вариант не превращается в мнимую выгоду", () => {
  const snapshot = {
    offers: [{ id: "real", component: "lodging", price: { amount: 4000, currency: "RUB" } }],
  };
  const one = comparePackages(snapshot, [{ label: "есть", offerIds: ["real"] }]);
  assert.equal(one.cheapest, null);
  assert.match(one.problems.join(" "), /от двух вариантов/);

  const broken = comparePackages(snapshot, [
    { label: "есть", offerIds: ["real"] },
    { label: "выдумка", offerIds: ["net_takogo"] },
  ]);
  assert.equal(broken.cheapest, null, "вариант с нулём из-за ошибки не должен выглядеть самым дешёвым");
  assert.match(broken.problems.join(" "), /меньше двух вариантов/);
});

// ---- полнота пакета и привязка такси к жилью ----
// Живой прогон 2026-10-25: четыре пакета из девяти без плана по дням (у плана нет цены, по сумме
// не видно) и пакет Сочи «дешевле эталона» за счёт такси, посчитанного для другого отеля.

await test("pricePackage: называет недостающие части, включая план по дням без цены", () => {
  const sochi = scenarioById("msk_sochi_beach");
  const partial = pricePackage(sochi, ["pobeda_dp6947_out", "pobeda_dp6942_back", "prosvescheniya_88"]);
  assert.deepEqual(partial.missing, ["local_transport", "day_plan"]);
  const full = pricePackage(sochi, sochi.baselines.expert.offerIds);
  assert.deepEqual(full.missing, [], "план по дням без цены в разбивку не попадает, но частью пакета считается");
  assert.deepEqual(full.problems, []);
});

await test("pricePackage: такси для другого жилья — проблема, а не мнимая экономия", () => {
  const sochi = scenarioById("msk_sochi_beach");
  const wrong = pricePackage(sochi, ["pobeda_dp6947_out", "pobeda_dp6942_back", "evkalipt_loo", "taxi_aer_hotel", "beach_near_hotel"]);
  assert.match(wrong.problems.join(" "), /доезд посчитан для жилья prosvescheniya_88, а в пакете evkalipt_loo/);
  const right = pricePackage(sochi, ["pobeda_dp6947_out", "pobeda_dp6942_back", "prosvescheniya_88", "taxi_aer_hotel", "beach_near_hotel"]);
  assert.deepEqual(right.problems, []);
  // Городской транспорт без привязки годен для любого жилья (метро Ханчжоу).
  const hangzhou = scenarioById("ekb_hangzhou_via_kazan");
  const metro = hangzhou.offers.find((o) => o.component === "local_transport");
  assert.equal(metro.forLodgingIds, undefined);
});
