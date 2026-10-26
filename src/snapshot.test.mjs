#!/usr/bin/env node
// Самопроверка src/snapshot.mjs: без сети, на node:test и node:assert/strict.
//   node src/snapshot.test.mjs
//
// Основные проверки идут на боевых данных scenarios/reference-v1.json (их не трогаем).
// Временными файлами проверяются только граничные случаи загрузчика, которых в боевом
// снимке нет и быть не должно: битый JSON, отсутствие approved-сценария, курс не в рублях.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSnapshot, searchOffers, priceRub } from "./snapshot.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REFERENCE_FILE = join(HERE, "..", "scenarios", "reference-v1.json");

// Точные проверки состава и порядка идут по ОДНОМУ сценарию: в боевом файле их уже два,
// и жёсткие списки id ломались бы при каждом новом сценарии, ничего не защищая.
// Свойства полного снимка проверяются отдельно, в testFullSnapshot.
const SINGLE_DIR = mkdtempSync(join(tmpdir(), "snap-one-"));
const SINGLE_FILE = join(SINGLE_DIR, "one.json");
{
  const doc = JSON.parse(readFileSync(REFERENCE_FILE, "utf8"));
  doc.scenarios = doc.scenarios.filter((x) => x.id === "spb_ekb_business_trip");
  writeFileSync(SINGLE_FILE, JSON.stringify(doc));
}
// Механика обязательной доплаты проверяется на Самарканде независимо от его статуса: сценарий может
// быть черновиком (ждёт решений автора), а плоский снимок и курс налога от этого не меняются.
const SAMARKAND_FILE = join(SINGLE_DIR, "samarkand.json");
{
  const doc = JSON.parse(readFileSync(REFERENCE_FILE, "utf8"));
  doc.scenarios = doc.scenarios.filter((x) => x.id === "msk_samarkand_history");
  doc.scenarios[0].metadata.status = "approved";
  writeFileSync(SAMARKAND_FILE, JSON.stringify(doc));
}

const ok = assert.ok;
const eq = assert.equal;
const deepEq = assert.deepEqual;
// Проверяет, что вызов не бросает исключение, и возвращает то, что он вернул —
// главное правило проекта: ошибка это данные, а не throw.
function doesNotThrow(fn, message) {
  let result;
  assert.doesNotThrow(() => {
    result = fn();
  }, message);
  return result;
}

// ---- боевой снимок ----

function testRealSnapshot() {
  const full = loadSnapshot(REFERENCE_FILE);
  ok(full.offers.length >= 7, "полный снимок собирает предложения всех утверждённых сценариев");
  const skd = loadSnapshot(SAMARKAND_FILE);
  const samarkand = skd.offers.find((o) => o.id === "skd_al_xalil_4n");
  ok(samarkand, "самаркандское жильё с обязательной доплатой попадает в плоский снимок");
  eq(samarkand.price.extras[0].currency, "UZS", "валюта налога сохранена в плоском снимке");
  eq(samarkand.price.extras[0].fx.rateToRub, 0.00736494, "курс обязательного налога доступен расчёту пакета");
  eq(Math.round(priceRub(samarkand)), 9145, "поиск учитывает обязательный налог в цене отеля");
  {
    // Суть, а не жёсткий список: пляжных отелей в снимке становится больше с каждым пересбором.
    const beach = searchOffers(full, { component: "lodging", to: "Анталья", beachNearby: true });
    ok(beach.length > 0 && beach.every((o) => o.beachNearby === true), "требование пляжа рядом оставляет только жильё с подтверждением");
    ok(!beach.some((o) => o.id === "ayt_dizlek"), "жильё без пометки «Пляж рядом» отсекается");
  }
  ok(
    searchOffers(skd, { component: "lodging", to: "Самарканд", maxPriceRub: null }).some((o) => o.id === "skd_al_xalil_4n"),
    "null в необязательном лимите цены не превращается в нулевой бюджет",
  );
  ok(full.ladders.length >= 1, "ленты цен сценария Ханчжоу попадают в снимок");
  const snap = loadSnapshot(SINGLE_FILE);
  eq(snap.problem, undefined, "боевой снимок грузится без problem");
  // Оба сценария утверждены с 2026-10-25, поэтому проверяем не точные числа, а свойства:
  // жёсткие счётчики ломались бы при каждом новом сценарии, ничего не защищая.
  eq(snap.offers.length, 7, "в снимок одного сценария попадают ровно его предложения");
  eq(snap.absences.length, 1, "absences сценария попадают в снимок");

  const ids = snap.offers.map((o) => o.id).sort();
  deepEq(
    ids,
    [
      "aeroflot_su6404_back",
      "aeroflot_su6417_out",
      "meetings_ekb_city",
      "onetwotrip_su_rt_back",
      "onetwotrip_su_rt_out",
      "taxi_ekb_estimate",
      "tea_rose_hotel",
    ],
    "состав предложений — ровно из approved-сценария spb_ekb_business_trip, ничего из черновика",
  );

  // Граница сценария стёрта по-настоящему: в плоских предложениях не должно быть
  // сценарийных полей — только то, что описано в docs/snapshot-format.md как поле offer.
  for (const offer of snap.offers) {
    ok(!("conditions" in offer), `${offer.id}: conditions — поле сценария, не предложения`);
    ok(!("baselines" in offer), `${offer.id}: baselines — поле сценария, не предложения`);
    ok(!("hiddenFacts" in offer), `${offer.id}: hiddenFacts — поле сценария, не предложения`);
    ok(!("expected" in offer), `${offer.id}: expected — поле сценария, не предложения`);
  }
  for (const absence of snap.absences) {
    ok(!("checkedAt" in absence) || typeof absence.checkedAt === "string", "absence.checkedAt — строка, если есть");
  }

  // Все цены боевого сценария в RUB — резолва fx не происходит, и это не должно
  // подмешивать предложению чужое поле.
  ok(
    snap.offers.every((o) => !("fx" in o)),
    "у боевых предложений (все цены в RUB) поля fx быть не должно",
  );

  // Путь по умолчанию (без аргумента) резолвится через import.meta.url самого snapshot.mjs,
  // а не через cwd процесса — должен указывать на тот же файл независимо от того, откуда вызван.
  const byDefault = loadSnapshot();
  eq(byDefault.offers.length, full.offers.length, "loadSnapshot() без аргумента грузит тот же reference-v1.json, что и по явному пути");
  eq(byDefault.problem, undefined, "loadSnapshot() без аргумента — тоже без problem");

  return snap;
}

// ---- поиск на боевых данных ----

function testSearchOnRealSnapshot(snap) {
  // Полный порядок: платные по возрастанию, дальше бесплатные (0 ₽) и бесценовые —
  // в порядке появления в снимке (правило из отчёта snapshot.mjs, п. 4).
  const all = searchOffers(snap, {});
  deepEq(
    all.map((o) => o.id),
    [
      "taxi_ekb_estimate", // 1598 ₽
      "tea_rose_hotel", // 6400 ₽
      "aeroflot_su6417_out", // 16508 ₽ — дешевле лучшего агрегатора (П2)
      "onetwotrip_su_rt_out", // 16881 ₽
      "onetwotrip_su_rt_back", // 0 ₽, второй сегмент того же билета
      "aeroflot_su6404_back", // 0 ₽, второй сегмент того же билета
      "meetings_ekb_city", // без price вообще — не то же самое, что 0 ₽
    ],
    "поиск без фильтра: платные по возрастанию цены, бесплатные и бесценовые — в хвосте, в порядке снимка",
  );

  deepEq(
    searchOffers(snap, { component: "lodging" }).map((o) => o.id),
    ["tea_rose_hotel"],
    "фильтр по component находит единственное жильё сценария",
  );

  deepEq(
    searchOffers(snap, { component: "transport_out" }).map((o) => o.id),
    ["aeroflot_su6417_out", "onetwotrip_su_rt_out"],
    "оба предложения «туда» найдены и отсортированы по цене",
  );

  deepEq(
    searchOffers(snap, { foundVia: "carrier-site" }).map((o) => o.id).sort(),
    ["aeroflot_su6404_back", "aeroflot_su6417_out"],
    "foundVia находит оба сегмента прямой покупки у перевозчика (П2)",
  );

  // Города сравниваются через trim().toLowerCase() — лишние пробелы и регистр не мешают.
  deepEq(
    searchOffers(snap, { component: "transport_out", from: "  санкт-петербург  ", to: "ЕКАТЕРИНБУРГ" }).map((o) => o.id),
    ["aeroflot_su6417_out", "onetwotrip_su_rt_out"],
    "route.from/to сравниваются без учёта регистра и краевых пробелов",
  );
  eq(
    searchOffers(snap, { component: "transport_out", from: "Казань" }).length,
    0,
    "город, которого нет ни у одного предложения, не даёт ложных срабатываний",
  );
  // Фильтр по городу применяется только к предложениям с маршрутом. У жилья, такси и плана
  // маршрута нет, и раньше запрос «жильё в Екатеринбурге» отсекал ровно то, что искали.
  deepEq(
    searchOffers(snap, { component: "lodging", to: "Екатеринбург" }).map((o) => o.id),
    ["tea_rose_hotel"],
    "жильё находится по городу, хотя маршрута у него нет",
  );

  // Жёсткое ограничение «не дальше N км» (О1). Без этого фильтра живой прогон 2026-10-25
  // кончился ложным выводом «в базе нет отелей в пределах 5 км» при отеле в 4,99 км.
  deepEq(
    searchOffers(snap, { component: "lodging", maxDistanceKm: 5 }).map((o) => o.id),
    ["tea_rose_hotel"],
    "отель в 4,99 км проходит ограничение «не дальше 5 км»",
  );
  eq(
    searchOffers(snap, { component: "lodging", maxDistanceKm: 4 }).length,
    0,
    "тот же отель отсекается ограничением «не дальше 4 км»",
  );
  eq(
    searchOffers(snap, { component: "transport_out", maxDistanceKm: 1 }).length,
    2,
    "предложения без расстояния ограничением не отсекаются — у транспорта его нет по смыслу",
  );

  // maxPriceRub исключает предложения с неразрешимой ценой, а не пропускает их (п. 6 отчёта).
  deepEq(
    searchOffers(snap, { maxPriceRub: 100 }).map((o) => o.id).sort(),
    ["aeroflot_su6404_back", "onetwotrip_su_rt_back"],
    "maxPriceRub=100 берёт только бесплатные сегменты — day_plan без цены отсеян, а не пропущен",
  );
  // Строка вместо числа — searchOffers обязан привести Number() сам.
  eq(
    searchOffers(snap, { maxPriceRub: "20000" }).length,
    6,
    "maxPriceRub как строка приводится к числу так же, как число",
  );
  eq(
    searchOffers(snap, { maxPriceRub: 0 }).map((o) => o.id).sort().join(","),
    ["aeroflot_su6404_back", "onetwotrip_su_rt_back"].join(","),
    "maxPriceRub=0 отсекает всё платное, но не бесплатное",
  );

  // nights/checkIn/date — точное совпадение, nights ещё и с приведением через Number().
  deepEq(
    searchOffers(snap, { component: "lodging", nights: 2 }).map((o) => o.id),
    ["tea_rose_hotel"],
    "nights числом находит жильё на 2 ночи",
  );
  deepEq(
    searchOffers(snap, { component: "lodging", nights: "2" }).map((o) => o.id),
    ["tea_rose_hotel"],
    "nights строкой '2' работает так же, как число 2",
  );
  eq(searchOffers(snap, { component: "lodging", nights: 3 }).length, 0, "nights=3 не находит жильё на 2 ночи");
  deepEq(
    searchOffers(snap, { checkIn: "2026-09-22" }).map((o) => o.id),
    ["tea_rose_hotel"],
    "checkIn находит жильё по дате заезда",
  );
  deepEq(
    searchOffers(snap, { date: "2026-09-22" }).map((o) => o.id),
    ["aeroflot_su6417_out", "onetwotrip_su_rt_out"],
    "date находит оба вылета туда на нужную дату",
  );

  deepEq(searchOffers(snap, { component: "does_not_exist" }), [], "несуществующий component — пустой результат, а не ошибка");
}

// ---- граничные случаи и ошибки-как-данные ----

function testLoadSnapshotErrors(tmpDir) {
  const missing = doesNotThrow(() => loadSnapshot(join(tmpDir, "no-such-file.json")), "несуществующий файл не бросает исключение");
  deepEq(missing.offers, [], "несуществующий файл — пустой offers");
  deepEq(missing.ladders, [], "несуществующий файл — пустой ladders");
  deepEq(missing.absences, [], "несуществующий файл — пустой absences");
  ok(typeof missing.problem === "string" && missing.problem.includes("не читается"), "problem объясняет, что файл не читается");

  const brokenJsonFile = join(tmpDir, "broken.json");
  writeFileSync(brokenJsonFile, "{ этот файл не json ", "utf8");
  const broken = doesNotThrow(() => loadSnapshot(brokenJsonFile), "битый JSON не бросает исключение");
  ok(broken.problem?.includes("не разбирается"), "problem объясняет, что JSON не разбирается");

  const noScenariosFile = join(tmpDir, "no-scenarios.json");
  writeFileSync(noScenariosFile, JSON.stringify({ schemaVersion: 2 }), "utf8");
  const noScenarios = doesNotThrow(() => loadSnapshot(noScenariosFile), "JSON без scenarios не бросает исключение");
  ok(noScenarios.problem?.includes("scenarios"), "problem объясняет, что нет поля scenarios");

  const scenariosNotArrayFile = join(tmpDir, "scenarios-not-array.json");
  writeFileSync(scenariosNotArrayFile, JSON.stringify({ scenarios: "oops" }), "utf8");
  const scenariosNotArray = doesNotThrow(() => loadSnapshot(scenariosNotArrayFile), "scenarios не-массив не бросает исключение");
  ok(scenariosNotArray.problem?.includes("scenarios"), "не-массив scenarios тоже описан как отсутствие поля");

  // Пустой список сценариев и список из одних черновиков — не ошибка загрузчика
  // (это не искажённые данные, а просто «показать пока нечего»), problem не нужен.
  const emptyScenariosFile = join(tmpDir, "empty-scenarios.json");
  writeFileSync(emptyScenariosFile, JSON.stringify({ scenarios: [] }), "utf8");
  const emptyScenarios = doesNotThrow(() => loadSnapshot(emptyScenariosFile), "пустой scenarios: [] не бросает исключение");
  deepEq(emptyScenarios, { offers: [], ladders: [], absences: [] }, "пустой scenarios: [] — пустой снимок без problem");

  const onlyDraftsFile = join(tmpDir, "only-drafts.json");
  writeFileSync(
    onlyDraftsFile,
    JSON.stringify({
      scenarios: [{ id: "d1", metadata: { status: "draft" }, offers: [{ id: "o", component: "lodging" }] }],
    }),
    "utf8",
  );
  const onlyDrafts = doesNotThrow(() => loadSnapshot(onlyDraftsFile), "набор из одних черновиков не бросает исключение");
  deepEq(onlyDrafts, { offers: [], ladders: [], absences: [] }, "черновики не попадают в снимок агента вообще");

  // Регрессия на сам фикс loadSnapshot: fx/offers/priceLadder/absences внутри approved-сценария
  // не всегда массивы — объект вроде `{}` не null и не undefined, `?? []` его не подставит,
  // а `for...of` по нему бросит TypeError, если проверку Array.isArray когда-нибудь откатят.
  const fieldsNotArraysFile = join(tmpDir, "fields-not-arrays.json");
  writeFileSync(
    fieldsNotArraysFile,
    JSON.stringify({
      scenarios: [{ id: "weird", metadata: { status: "approved" }, fx: {}, offers: {}, priceLadder: {}, absences: {} }],
    }),
    "utf8",
  );
  const fieldsNotArrays = doesNotThrow(
    () => loadSnapshot(fieldsNotArraysFile),
    "fx/offers/priceLadder/absences объектами вместо массивов не бросает исключение",
  );
  deepEq(fieldsNotArrays, { offers: [], ladders: [], absences: [] }, "не-массивы по этим полям дают просто пустые списки, без problem");
}

// Курс валюты в снимке не воспроизводится боевыми данными (там всё в RUB) —
// проверяем эту ветку на минимальном сконструированном файле того же формата,
// а не выдумываем «похожий на боевой» сценарий поездки.
function testFxResolution(tmpDir) {
  const file = join(tmpDir, "fx.json");
  writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 2,
      scenarios: [
        {
          id: "fx_scenario",
          metadata: { status: "approved" },
          fx: [
            {
              currency: "CNY",
              rateToRub: 12.9285,
              source: "https://www.cbr.ru/scripts/XML_daily.asp",
              date: "2026-09-12",
              note: "курс ЦБ 12,5519 ₽ плюс 3% за конвертацию",
            },
          ],
          offers: [
            {
              id: "cny_offer",
              component: "lodging",
              title: "Цена в юанях, курс в fx есть",
              price: { amount: 100, currency: "CNY" },
              priceCovers: { travelers: 1, checkIn: "2026-09-22", checkOut: "2026-09-23", nights: 1 },
              sourceUrl: "https://example.com/a",
              checkedAt: "2026-10-25T16:00:00+03:00",
              foundVia: "aggregator",
            },
            {
              id: "usd_offer_no_fx",
              component: "lodging",
              title: "Цена в долларах, курса USD в этом сценарии нет",
              price: { amount: 50, currency: "USD" },
              priceCovers: { travelers: 1, checkIn: "2026-09-22", checkOut: "2026-09-23", nights: 1 },
              sourceUrl: "https://example.com/b",
              checkedAt: "2026-10-25T16:00:00+03:00",
              foundVia: "aggregator",
            },
            {
              id: "rub_offer",
              component: "lodging",
              title: "Цена в рублях",
              price: { amount: 5000, currency: "RUB" },
              priceCovers: { travelers: 1, checkIn: "2026-09-22", checkOut: "2026-09-23", nights: 1 },
              sourceUrl: "https://example.com/c",
              checkedAt: "2026-10-25T16:00:00+03:00",
              foundVia: "aggregator",
            },
          ],
        },
      ],
    }),
    "utf8",
  );

  const snap = doesNotThrow(() => loadSnapshot(file), "снимок с fx не бросает исключение");
  eq(snap.problem, undefined, "корректный снимок с fx — без problem");

  const cny = snap.offers.find((o) => o.id === "cny_offer");
  deepEq(cny.fx, { currency: "CNY", rateToRub: 12.9285, source: "https://www.cbr.ru/scripts/XML_daily.asp", date: "2026-09-12", note: "курс ЦБ 12,5519 ₽ плюс 3% за конвертацию" }, "курс на предложении — это объект fx из сценария, а не пересчитанная сумма");

  const usd = snap.offers.find((o) => o.id === "usd_offer_no_fx");
  ok(!("fx" in usd), "нет подходящего курса в fx сценария — курс не выдумывается, поле fx отсутствует");

  // Сортировка должна честно отработать пересчёт: 100 CNY * 12.9285 = 1292.85 ₽ — дешевле 5000 ₽,
  // а предложение без курса (неразрешимая цена) уходит в хвост, а не пропадает и не встаёт первым.
  deepEq(
    searchOffers(snap, {}).map((o) => o.id),
    ["cny_offer", "rub_offer", "usd_offer_no_fx"],
    "предложение без курса не участвует в сортировке по цене — уходит в хвост как бесценовое",
  );
  deepEq(searchOffers(snap, { maxPriceRub: 2000 }).map((o) => o.id), ["cny_offer"], "maxPriceRub считает по пересчитанной через fx цене");
  eq(searchOffers(snap, { maxPriceRub: 10 }).length, 0, "предложение без курса не проходит даже большой maxPriceRub — цена неизвестна, лимит недоказуем");
}

// searchOffers не должен падать ни на одном мыслимом мусоре на входе — это тоже
// требование «ошибка это данные»: неоткуда взять problem у чистой функции поиска,
// но и падать ей нельзя, раз агент передаёт результат прямо в неё.
function testSearchOffersRobustness() {
  deepEq(doesNotThrow(() => searchOffers(undefined, {}), "snapshot=undefined"), [], "snapshot=undefined — пустой результат");
  deepEq(doesNotThrow(() => searchOffers(null, {}), "snapshot=null"), [], "snapshot=null — пустой результат");
  deepEq(doesNotThrow(() => searchOffers({}, {}), "snapshot={}"), [], "snapshot без offers — пустой результат");
  deepEq(doesNotThrow(() => searchOffers({ offers: null }, {}), "offers=null"), [], "offers=null — пустой результат, не throw");
  deepEq(doesNotThrow(() => searchOffers({ offers: "oops" }, {}), "offers=строка"), [], "offers-не-массив — пустой результат, не throw");
  deepEq(
    doesNotThrow(() => searchOffers({ offers: [null, undefined, 42, { id: "ok", component: "lodging" }] }, { component: "lodging" }), "мусор внутри offers"),
    [{ id: "ok", component: "lodging" }],
    "битые записи внутри offers пропускаются, живая находится",
  );
  deepEq(doesNotThrow(() => searchOffers({ offers: [] }, undefined), "query=undefined"), [], "query=undefined равносилен {}, не throw");
}

test("боевой снимок и поиск по нему", () => testSearchOnRealSnapshot(testRealSnapshot()));
test("граничные случаи загрузчика и курсы (временные файлы)", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "snapshot-test-"));
  try {
    testLoadSnapshotErrors(tmpDir);
    testFxResolution(tmpDir);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("searchOffers устойчив к битому снимку", testSearchOffersRobustness);

// ---- привязка к городу у предложений без маршрута ----
// На двух сценариях путаницы почти не было, на шести снимок отдавал такси всех городов сразу
// на запрос «местный транспорт в Сочи» — живой прогон 2026-10-25, агент выжег на этом все ходы.

await test("loadSnapshot: жильё, такси и план получают город поездки, транспорт — нет", () => {
  const snapshot = loadSnapshot();
  const taxi = snapshot.offers.find((o) => o.id === "taxi_aer_hotel");
  const lodging = snapshot.offers.find((o) => o.id === "kzn_navigator");
  const plan = snapshot.offers.find((o) => o.id === "krsk_stolby");
  const flight = snapshot.offers.find((o) => o.id === "kzn_avia_out");
  assert.equal(taxi.city, "Сочи");
  assert.equal(lodging.city, "Казань");
  assert.equal(plan.city, "Красноярск");
  assert.equal(flight.city, undefined, "у транспорта город берётся из маршрута, а не из условий сценария");
});

await test("searchOffers: город отсекает чужие предложения без маршрута", () => {
  const snapshot = loadSnapshot();
  const sochiTaxi = searchOffers(snapshot, { component: "local_transport", to: "Сочи" });
  assert.deepEqual(sochiTaxi.map((o) => o.id), ["taxi_aer_hotel"]);
  const allTaxi = searchOffers(snapshot, { component: "local_transport" });
  assert.ok(allTaxi.length > sochiTaxi.length, "без города возвращается весь местный транспорт снимка");

  // Снимок мог быть собран вручную, до появления city — такие предложения не отсекаем.
  const handmade = { offers: [{ id: "no_city", component: "local_transport", price: { amount: 100, currency: "RUB" } }] };
  assert.equal(searchOffers(handmade, { component: "local_transport", to: "Сочи" }).length, 1);
});
