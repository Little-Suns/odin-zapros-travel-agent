// Самопроверка демо-режима и клиента живого сервиса: node src/demo.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { findCity, liveFlights, liveLodging, liveSchedule, cheapDestinations } from "./demo.mjs";
import { remoteSources } from "./remote.mjs";
import { call } from "../services/live/server.mjs";

const NOW = Date.parse("2026-10-26T12:00:00+03:00");

test("демо: район Сочи едет как Сочи, город вне базы — причиной с тем, что база умеет", () => {
  const polyana = findCity("Красная Поляна");
  assert.equal(polyana.code, "AER");
  assert.equal(polyana.name, "Красная Поляна");
  assert.equal(findCity("спб").name, "Санкт-Петербург");
  const istanbul = findCity("Стамбул");
  assert.equal(istanbul.notFound, true);
  assert.match(istanbul.say, /Большой Сочи/);
});

test("демо: рейс недели сбора переносится на нужный день с пометкой, ссылка — на ту же дату", async () => {
  const r = await liveFlights({ from: "Москва", to: "Сочи", date: "2027-03-12" }, { now: NOW });
  assert.ok(r.offers.length > 0);
  for (const o of r.offers) {
    assert.ok(o.departAt.startsWith("2027-03-12"));
    assert.equal(o.demo, true);
    assert.match(o.note, /^Демо:/);
    assert.match(o.sourceUrl, /MOW1203AER1$/);
  }
  const back = await liveSchedule({ from: "Адлер", to: "Москва", date: "2027-03-12", transport: "train" }, { now: NOW });
  assert.ok(back.offers.every((o) => o.transport === "train" && o.departAt.startsWith("2027-03-12")));
});

test("демо: курорт — пять звёзд, у моря, бассейн и «всё включено»; цена летом выше, чем в ноябре", async () => {
  const resort = await liveLodging({ city: "Сочи", checkIn: "2027-07-10", nights: 2, guests: 2, stars: 5, beachDistance: 500, pool: true, allInclusive: true });
  assert.ok(resort.offers.length > 0);
  for (const o of resort.offers) assert.ok(o.stars >= 5 && o.beachM <= 500 && o.pool && o.allInclusive && o.demo);
  const same = resort.offers[0].id.split("_")[2];
  const november = await liveLodging({ city: "Сочи", checkIn: "2026-11-10", nights: 2, guests: 2, stars: 5, beachDistance: 500, pool: true, allInclusive: true });
  const twin = november.offers.find((o) => o.id.split("_")[2] === same);
  assert.ok(twin && twin.price.amount < resort.offers[0].price.amount);
  const kids = await liveLodging({ city: "Сочи", checkIn: "2026-11-10", nights: 2, guests: 2, childrenAges: [5] });
  assert.ok(kids.offers.every((o) => o.privateRoom));
  assert.equal((await liveLodging({ city: "Москва", checkIn: "2026-11-10", nights: 2 })).problem.includes("только Большой Сочи"), true);
});

test("демо: направление под размытый запрос — Сочи туда и обратно, заграница — причиной", async () => {
  const r = await cheapDestinations({ from: "Москва", departure: "2026-12", stayNights: 5 }, { now: NOW });
  assert.equal(r.destinations.length, 1);
  assert.equal(r.destinations[0].city, "Сочи");
  assert.ok(r.destinations[0].priceRub > 0);
  assert.match((await cheapDestinations({ from: "Москва", departure: "2026-12", stayNights: 5, abroadOnly: true })).say, /Большой Сочи/);
});

test("живой режим: сервис не отвечает — причина данными; сервис пускает только источники", async () => {
  const down = remoteSources("http://127.0.0.1:1", { fetchImpl: async () => { throw new Error("ECONNREFUSED"); } });
  assert.match((await down.liveFlights({})).problem, /недоступен/);
  assert.equal(await down.airportCoordinates("AER"), null);
  assert.equal((await call("serpFromPage", ["https://example.com"])).status, 404);
  assert.equal((await call("findCity", { name: "Сочи" })).status, 400);
});

test("демо: пустой день недели не заполняется соседним; месяц — до последнего дня; ночи — от прилёта (ревью Codex)", async () => {
  // Казань → Сочи: во вторник недели сбора расписание пустое.
  assert.equal((await liveSchedule({ from: "Казань", to: "Сочи", date: "2026-12-01" }, { now: NOW })).offers.length, 0);
  const all = await cheapDestinations({ from: "Москва", departure: "2026-12-01", departureUntil: "2026-12-31", stayNights: 3 }, { now: NOW });
  const month = await cheapDestinations({ from: "Москва", departure: "2026-12", stayNights: 3 }, { now: NOW });
  assert.equal(month.destinations[0].priceRub, Math.min(...all.destinations.map((d) => d.priceRub)));
  for (const d of all.destinations) assert.ok(Date.parse(d.returnAt.slice(0, 10)) - Date.parse(d.arriveLocal.slice(0, 10)) === 3 * 86_400_000);
});

test("демо: месяц на исходе не уходит в следующий; названия из OpenStreetMap очищены (ревью Codex)", async () => {
  const lastDay = Date.parse("2026-10-31T12:00:00+03:00");
  assert.deepEqual((await cheapDestinations({ from: "Москва", departure: "2026-10", stayNights: 3 }, { now: lastDay })).destinations, []);
  const r = await liveLodging({ city: "Сочи", checkIn: "2026-11-10", nights: 2 });
  for (const o of r.offers) assert.doesNotMatch(o.title, /[`<>\u0000-\u001f]/);
});

test("демо: «в горы» и «на лыжи» — Сочи по рельефу, а не «гор рядом нет» (ревью 2026-10-28)", async () => {
  const { suggestDestinations } = await import("./trips.mjs");
  const demo = await import("./demo.mjs");
  const weatherFor = async ({ points, only }) => ({ results: points.map(() => (only === "sea" ? { sea: { c: 12, basis: "архив" } } : { air: { maxC: 10, rainyDays: 1, days: 6, basis: "архив" } })) });
  for (const q of [{ mountains: true }, { ski: true }, { mountains: true, sea: true }]) {
    const r = await suggestDestinations({ from: "Москва", departure: "2026-12", stayNights: 5, ...q }, { ...demo, weatherFor });
    assert.deepEqual(r.destinations.map((d) => d.city), ["Сочи"], JSON.stringify(q));
  }
});
