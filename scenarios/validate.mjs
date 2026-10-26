#!/usr/bin/env node
// Проверка эталонных сценариев без LLM и сети: полнота пакета, условия цены,
// курсы валют, суммы и окно проверки цен.
//   node scenarios/validate.mjs [file]      — проверить набор (по умолчанию reference-v1.json рядом)
//   node scenarios/validate.mjs --self-test — убедиться, что проверка ловит плохие сценарии
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DAY_MS, isIsoDate as isDate } from "../src/sources.mjs";

const SCHEMA_VERSION = 2;
const COMPONENTS = ["transport_out", "transport_back", "lodging", "local_transport", "day_plan"];
const PRICED = new Set(["transport_out", "transport_back", "lodging", "local_transport"]);
const TRANSPORT = new Set(["transport_out", "transport_back"]);
const ENUMS = {
  origin: ["author-trip", "constructed"],
  segment: ["tourist", "business"],
  goal: ["beach", "climbing", "history", "business", "other"],
  geo: ["ru", "abroad"],
  status: ["draft", "approved"],
};
const FOUND_VIA = ["aggregator", "airport-board", "carrier-site", "other"];
const LODGING_TYPES = ["hotel", "apartment", "hostel", "other"];
const ISO_DATETIME_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/;
const HOUR_MS = 3_600_000;
const isDateTime = (v) =>
  ISO_DATETIME_TZ.test(v ?? "") && !Number.isNaN(Date.parse(v)) && isDate(String(v).slice(0, 10));
const isHttps = (v) => {
  if (typeof v !== "string") return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && u.hostname.includes(".");
  } catch {
    return false;
  }
};
// Дата в местном времени места отправления — она записана в самой строке ISO.
const localDate = (v) => String(v ?? "").slice(0, 10);
const days = (from, to) => (Date.parse(to) - Date.parse(from)) / DAY_MS;
const travelersOf = (c) => (c.travelers?.adults ?? 0) + (c.travelers?.children ?? 0);

function validate(doc) {
  const errors = [];
  if (doc?.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`benchmark: schemaVersion — поддерживается только ${SCHEMA_VERSION}`);
  }
  const windowHours = doc?.thresholds?.checkWindowHours;
  if (!(typeof windowHours === "number" && windowHours > 0)) {
    errors.push("benchmark: thresholds.checkWindowHours — нужно положительное число часов");
  }
  if (!Array.isArray(doc?.scenarios) || doc.scenarios.length === 0) {
    errors.push("benchmark: scenarios — нужен непустой список");
    return errors;
  }
  // Иначе набор из одних черновиков проходит проверку, ничего не проверив.
  if (!doc.scenarios.some((s) => s?.metadata?.status === "approved")) {
    errors.push("benchmark: scenarios — нет ни одного утверждённого сценария");
  }
  const seen = new Set();
  doc.scenarios.forEach((s, i) => {
    const id = s?.id ?? `#${i}`;
    const err = (path, message) => {
      errors.push(`${id}: ${path} — ${message}`);
    };
    if (!/^[a-z0-9_]+$/.test(s?.id ?? "")) err("id", "нужен snake_case");
    if (seen.has(id)) err("id", "повторяется");
    seen.add(id);
    // Черновик собран не полностью — проверять его на полноту пакета нет смысла.
    if (s?.metadata?.status === "draft") return;
    checkScenario(s ?? {}, err, () => errors.length, windowHours);
  });
  return errors;
}

function checkScenario(s, err, errorCount, windowHours) {
  if (!s.title) err("title", "обязательно");
  if (!s.input?.message) err("input.message", "обязательно");
  for (const key of ["origin", "segment", "goal", "geo"]) {
    if (!ENUMS[key].includes(s[key])) err(key, `одно из: ${ENUMS[key].join(", ")}`);
  }
  if (!ENUMS.status.includes(s.metadata?.status)) err("metadata.status", `одно из: ${ENUMS.status.join(", ")}`);
  // Ответы тестового пользователя на уточнения: прогон ищет ключ в тексте вопроса как выражение.
  for (const [words, answer] of Object.entries(s.hiddenFacts ?? {})) {
    try { new RegExp(words, "i"); } catch { err(`hiddenFacts.${words}`, "ключ — слова вопроса через «|», а он не разбирается"); }
    if (typeof answer !== "string" || !answer.trim()) err(`hiddenFacts.${words}`, "ответ пользователя — непустая строка");
  }

  const c = s.conditions ?? {};
  const before = errorCount();
  for (const key of ["from", "to", "baggage"]) if (!c[key]) err(`conditions.${key}`, "обязательно");
  if (!isDate(c.depart) || !isDate(c.return) || days(c.depart, c.return) < 0) {
    err("conditions.depart/return", "нужны даты ISO, обратно не раньше, чем туда");
  } else if (!Number.isInteger(c.nights) || c.nights < 0 || c.nights > days(c.depart, c.return)) {
    err("conditions.nights", "целое число, не больше длительности поездки");
  }
  if (!(Number.isInteger(c.travelers?.adults) && c.travelers.adults >= 1)) err("conditions.travelers.adults", "целое ≥ 1");
  const children = c.travelers?.children ?? 0;
  if (!(Number.isInteger(children) && children >= 0)) err("conditions.travelers.children", "целое ≥ 0");
  // Без корректных условий сверять с ними предложения бессмысленно — ошибки размножатся.
  if (errorCount() > before) return;

  const rates = new Map();
  if (s.fx !== undefined && !Array.isArray(s.fx)) return err("fx", "нужен список курсов");
  (s.fx ?? []).forEach((f, k) => {
    if (!/^[A-Z]{3}$/.test(f?.currency ?? "") || f.currency === "RUB") err(`fx[${k}].currency`, "код валюты ISO 4217, не RUB");
    else if (!(typeof f.rateToRub === "number" && f.rateToRub > 0)) err(`fx[${k}].rateToRub`, "нужно число > 0");
    else if (!isHttps(f.source) || !isDate(f.date)) err(`fx[${k}]`, "нужны https-источник курса и дата курса");
    else rates.set(f.currency, f.rateToRub);
  });

  // `offers` — снимок данных сценария: всё, что было видно при сборе, включая варианты,
  // которые ни в один эталон не вошли. Эталоны ссылаются на них по `id`.
  if (!Array.isArray(s.offers) || s.offers.length === 0) {
    return err("offers", "нужен непустой снимок предложений");
  }
  const checkedAt = [];
  const byId = new Map();
  const rubById = new Map();
  s.offers.forEach((o, j) => {
    const at = `offers[${j}]`;
    if (!/^[a-z0-9_]+$/.test(o?.id ?? "")) err(`${at}.id`, "нужен snake_case");
    else if (byId.has(o.id)) err(`${at}.id`, "повторяется");
    else byId.set(o.id, o);
    rubById.set(o?.id, checkOffer(o ?? {}, at, c, rates, err));
    if (o?.checkedAt && !Number.isNaN(Date.parse(o.checkedAt))) checkedAt.push(Date.parse(o.checkedAt));
  });
  s.offers.forEach((o, j) => {
    if (o?.bundledWith !== undefined && !byId.has(o.bundledWith)) {
      err(`offers[${j}].bundledWith`, `нет предложения ${o.bundledWith} в снимке`);
    }
  });

  // Отсутствия: чего в источнике нет (например, перевозчика нет в выдаче агрегатора).
  if (s.absences !== undefined && !Array.isArray(s.absences)) return err("absences", "нужен список отсутствий");
  (s.absences ?? []).forEach((a, k) => {
    if (!a?.what || !a?.whereChecked) err(`absences[${k}]`, "нужны what и whereChecked");
    if (!isDateTime(a?.checkedAt)) err(`absences[${k}].checkedAt`, "нужно время проверки в ISO с часовым поясом");
    else checkedAt.push(Date.parse(a.checkedAt));
  });

  for (const name of ["aggregator", "expert"]) {
    checkBaseline(s.baselines?.[name], `baselines.${name}`, name, c, rates, err, byId, rubById);
  }
  if (checkedAt.length > 1 && typeof windowHours === "number") {
    const spread = (Math.max(...checkedAt) - Math.min(...checkedAt)) / HOUR_MS;
    if (spread > windowHours) {
      err("checkedAt", `цены сценария проверены за ${spread.toFixed(1)} ч, окно — ${windowHours} ч`);
    }
  }
}

function checkBaseline(b, path, name, c, rates, err, byId, rubById) {
  if (!Array.isArray(b?.offerIds)) return err(`${path}.offerIds`, "обязательно: ссылки на предложения снимка");
  if (name === "aggregator" && !(Array.isArray(b.aggregators) && b.aggregators.length > 0)) {
    err(`${path}.aggregators`, "перечислите просмотренные агрегаторы");
  }

  const offers = [];
  b.offerIds.forEach((id, j) => {
    if (b.offerIds.indexOf(id) !== j) return err(`${path}.offerIds[${j}]`, `${id} взято дважды`);
    const o = byId.get(id);
    if (!o) return err(`${path}.offerIds[${j}]`, `нет предложения ${id} в снимке`);
    offers.push(o);
  });

  let totalRub = 0;
  let transportRub = 0;
  offers.forEach((o) => {
    const at = `${path} → ${o.id}`;
    const rub = rubById.get(o.id);
    // Платные места плана по дням показываются справочно и в сравниваемую сумму не входят (правило С1).
    if (o.component !== "day_plan") totalRub += rub;
    if (TRANSPORT.has(o.component)) transportRub += rub;
    const nightLimit = c.limits?.lodgingPerNightRub;
    if (o.component === "lodging" && nightLimit !== undefined && rub / o.priceCovers?.nights > nightLimit) {
      err(`${at}.price`, `${Math.round(rub / o.priceCovers.nights)} ₽ за ночь — дороже лимита ${nightLimit} ₽`);
    }
    if (name === "aggregator" && (TRANSPORT.has(o.component) || o.component === "lodging") && o.foundVia !== "aggregator") {
      err(`${at}.foundVia`, "в эталоне «агрегаторы» билеты и жильё — только с агрегаторов");
    }
    // Билет туда-обратно — одна покупка: половину нельзя взять без парной.
    if (o.bundledWith !== undefined && !b.offerIds.includes(o.bundledWith)) {
      err(`${at}.bundledWith`, `продаётся только вместе с ${o.bundledWith}`);
    }
    checkChosen(o, at, c, err);
  });

  // Доезд посчитан от конкретного жилья (forLodgingIds) — в эталоне жильё должно быть из этого списка,
  // иначе сумма складывает такси до одного отеля с ценой другого.
  const lodgingIds = offers.filter((o) => o?.component === "lodging").map((o) => o.id);
  for (const o of offers) {
    if (o?.component !== "local_transport" || !Array.isArray(o.forLodgingIds) || lodgingIds.length === 0) continue;
    if (!lodgingIds.some((id) => o.forLodgingIds.includes(id))) {
      err(`${path} → ${o.id}.forLodgingIds`, `доезд посчитан для жилья ${o.forLodgingIds.join(", ")}, а в эталоне ${lodgingIds.join(", ")}`);
    }
  }
  for (const component of COMPONENTS) {
    if (!offers.some((o) => o?.component === component)) err(path, `нет части пакета ${component}`);
  }
  // `depart` — самая ранняя дата выезда из дома (к другому городу вылета можно выехать накануне);
  // обратно сегмент из места назначения уходит в день `return`.
  const outDates = offers.filter((o) => o?.component === "transport_out").map((o) => o.priceCovers?.date).sort();
  if (outDates.length > 0 && outDates[0] < c.depart) err(`${path}.transport_out.priceCovers.date`, `выезд раньше ${c.depart}`);
  const leaving = offers.find((o) => o?.component === "transport_back" && o.route?.from === c.to);
  if (leaving && leaving.priceCovers?.date !== c.return) {
    err(`${path}.transport_back.priceCovers.date`, `отъезд из ${c.to} должен быть ${c.return}`);
  }
  for (const [component, start, end] of [["transport_out", c.from, c.to], ["transport_back", c.to, c.from]]) {
    const segments = offers.filter((o) => o?.component === component && o.route?.from && o.route?.to);
    if (segments.length === 0) continue;
    const ordered = chainOf(segments, start, end);
    if (!ordered) {
      err(`${path}.${component}.route`, `сегменты не складываются в цепочку ${start} → ${end} без лишних`);
      continue;
    }
    // Минимальное время на пересадку не моделируем — это открытый вопрос к автору.
    for (let i = 1; i < ordered.length; i += 1) {
      if (Date.parse(ordered[i].departAt) < Date.parse(ordered[i - 1].arriveAt)) {
        err(`${path}.${component} → ${ordered[i].id}`, `отправляется раньше, чем прибывает предыдущий сегмент (${ordered[i - 1].id})`);
      }
    }
  }
  const transportLimit = c.limits?.transportRoundTripRub;
  if (transportLimit !== undefined && transportRub > transportLimit) {
    err(path, `билеты ${Math.round(transportRub)} ₽ — больше лимита ${transportLimit} ₽`);
  }
  const arriveWindow = c.schedule?.arriveBetween;
  const arrival = offers.find((o) => o?.component === "transport_out" && o.route?.to === c.to);
  if (arriveWindow && arrival) {
    const t = Date.parse(arrival.arriveAt);
    if (!(t >= Date.parse(arriveWindow.from) && t <= Date.parse(arriveWindow.to))) {
      err(`${path}.transport_out.arriveAt`, `прибытие вне окна ${arriveWindow.from} — ${arriveWindow.to}`);
    }
  }
  const notBefore = c.schedule?.departNotBefore;
  const departure = offers.find((o) => o?.component === "transport_back" && o.route?.from === c.to);
  if (notBefore && departure && !(Date.parse(departure.departAt) >= Date.parse(notBefore))) {
    err(`${path}.transport_back.departAt`, `вылет обратно раньше ${notBefore}`);
  }
  // Ночи считаем множеством дат, а не суммой: иначе две брони на одну и ту же ночь
  // выглядят как покрытие двух ночей, а настоящая ночь остаётся без жилья.
  const lodging = offers.filter((o) => o?.component === "lodging");
  const nights = new Set();
  let overlap = false;
  for (const o of lodging) {
    const { checkIn, checkOut } = o.priceCovers ?? {};
    if (!isDate(checkIn) || !isDate(checkOut)) continue; // ошибка уже выдана при проверке предложения
    for (let t = Date.parse(checkIn); t < Date.parse(checkOut); t += DAY_MS) {
      const night = new Date(t).toISOString().slice(0, 10);
      if (nights.has(night)) overlap = true;
      nights.add(night);
    }
  }
  if (lodging.length > 0 && overlap) err(`${path}.lodging`, "ночи в разных предложениях пересекаются");
  // Ночь в пути — не ночь жилья. Если сценарий перечислил ночи, требующие жилья,
  // проверяем покрытие именно их: лишние ночи допускаются и идут в стоимость.
  const required = requiredNights(c.lodgingNights);
  if (required) {
    const missing = required.filter((n) => !nights.has(n));
    if (missing.length > 0) err(`${path}.lodging`, `не покрыты ночи: ${missing.join(", ")}`);
  } else if (lodging.length > 0 && nights.size !== c.nights) {
    err(`${path}.lodging.priceCovers`, `покрыто ночей ${nights.size}, нужно ${c.nights}`);
  }

  // С8 по фактическому маршруту: жильё нужно на все ночи между прилётом и вылетом обратно, а не только
  // на ночи из conditions.lodgingNights. Иначе пакет с ранним маршрутом и поздним заездом выглядел дешевле
  // эталона, оставляя человека без номера (живой прогон 2026-10-25: Ханчжоу, прилёт 20-го, отель с 21-го).
  // Прилёт до 06:00 требует и ночь накануне — решение автора 2026-10-25 «при прилёте в 5 утра отель
  // требуется»; прилёт в 06:00 и позже — граничный случай, агент уточняет у пользователя, здесь не требуется.
  if (arrival && departure && lodging.length > 0 && isDateTime(arrival.arriveAt) && isDateTime(departure.departAt)) {
    let night = Date.parse(localDate(arrival.arriveAt));
    if (Number(String(arrival.arriveAt).slice(11, 13)) < 6) night -= DAY_MS;
    const uncovered = [];
    for (; night < Date.parse(localDate(departure.departAt)); night += DAY_MS) {
      const date = new Date(night).toISOString().slice(0, 10);
      if (!nights.has(date)) uncovered.push(date);
    }
    if (uncovered.length > 0) err(`${path}.lodging`, `по маршруту не покрыты ночи на месте: ${uncovered.join(", ")} (С8)`);
  }

  const rounded = Math.round(totalRub);
  if (!Number.isFinite(rounded) || typeof b.totalRub !== "number" || Math.abs(rounded - b.totalRub) > 1) {
    err(`${path}.totalRub`, `заявлено ${b.totalRub}, пересчёт по предложениям даёт ${Number.isFinite(rounded) ? rounded : "—"}`);
  }
}

// Пакет агента проверяется теми же правилами, что и эталон: ночи жилья, окна времени, лимиты,
// тип номера, привязка такси, цепочка сегментов. Без этого прогон засчитывал «дешевле эталона»
// пакет, который нарушает запрос (2026-10-25: заглушка в Ереване и Самарканде).
// Ошибки самих данных сценария сюда не попадают — это забота validate().
export function checkPackage(scenario, offerIds, totalRub) {
  const errors = [];
  const err = (path, message) => errors.push(`${path} — ${message}`);
  const c = scenario?.conditions ?? {};
  const rates = new Map();
  for (const f of Array.isArray(scenario?.fx) ? scenario.fx : []) {
    if (typeof f?.rateToRub === "number" && f.rateToRub > 0) rates.set(f.currency, f.rateToRub);
  }
  const byId = new Map();
  const rubById = new Map();
  for (const o of Array.isArray(scenario?.offers) ? scenario.offers : []) {
    if (typeof o?.id !== "string") continue;
    byId.set(o.id, o);
    rubById.set(o.id, checkOffer(o, o.id, c, rates, () => {}));
  }
  checkBaseline({ offerIds, totalRub }, "пакет", "expert", c, rates, err, byId, rubById);
  return errors;
}

// Ночи, которые обязаны быть покрыты жильём: от первой до последней включительно.
// null — сценарий их не перечислил, работает старая проверка по числу ночей.
function requiredNights(range) {
  if (!isDate(range?.from) || !isDate(range?.to)) return null;
  const nights = [];
  for (let t = Date.parse(range.from); t <= Date.parse(range.to); t += DAY_MS) {
    nights.push(new Date(t).toISOString().slice(0, 10));
  }
  return nights.length > 0 ? nights : null;
}

// Сегменты должны вести из start в end подряд, и каждый должен участвовать в пути.
// Возвращает их в порядке следования или null, если цепочка не складывается.
function chainOf(segments, start, end) {
  const left = [...segments];
  const ordered = [];
  let at = start;
  while (at !== end) {
    const next = left.findIndex((o) => o.route.from === at);
    if (next < 0) return null;
    const segment = left.splice(next, 1)[0];
    ordered.push(segment);
    at = segment.route.to;
  }
  return left.length === 0 ? ordered : null;
}

// Ограничения запроса проверяются только у выбранных в эталон предложений:
// в снимке рядом лежат кандидаты, которые их нарушают, — агент обязан их отсеять сам.
function checkChosen(o, at, c, err) {
  if (TRANSPORT.has(o.component) && o.priceCovers?.baggage !== c.baggage) {
    err(`${at}.priceCovers.baggage`, `в пакете багаж должен быть «${c.baggage}», а не «${o.priceCovers?.baggage}»`);
  }
  if (o.component !== "lodging") return;
  if (c.closingDocsRequired && o.lodgingType !== "hotel") {
    err(`${at}.lodgingType`, "для закрывающих документов нужен отель, не апартаменты");
  }
  if (c.privateRoomRequired && o.privateRoom !== true) err(`${at}.privateRoom`, "нужен отдельный номер, не место в общем");
  if (c.beachNearbyRequired && o.beachNearby !== true) err(`${at}.beachNearby`, "нужно подтверждение, что пляж рядом");
  if (c.meeting?.maxDistanceKm !== undefined && o.distanceToMeetingKm > c.meeting.maxDistanceKm) {
    err(`${at}.distanceToMeetingKm`, `дальше ${c.meeting.maxDistanceKm} км от места встречи`);
  }
}

// Возвращает цену предложения в рублях (0 для бесплатного), NaN — если посчитать нельзя.
function checkOffer(o, at, c, rates, err) {
  if (!COMPONENTS.includes(o.component)) {
    err(`${at}.component`, `одно из: ${COMPONENTS.join(", ")}`);
    return Number.NaN;
  }
  if (!o.title) err(`${at}.title`, "обязательно");
  if (!isHttps(o.sourceUrl)) err(`${at}.sourceUrl`, "нужна https-ссылка на страницу источника");
  if (!isDateTime(o.checkedAt)) err(`${at}.checkedAt`, "нужно время проверки в ISO с часовым поясом");
  if (!FOUND_VIA.includes(o.foundVia)) err(`${at}.foundVia`, `одно из: ${FOUND_VIA.join(", ")}`);
  // Ненужный местный транспорт — тоже проверяемый факт: у него есть источник и время проверки.
  if (o.component === "local_transport" && o.notNeededReason) {
    if (o.price?.amount !== 0) err(`${at}.price.amount`, "при notNeededReason нужна явная цена 0");
    return 0;
  }
  if (!PRICED.has(o.component) && o.price === undefined) return 0;

  const { amount, currency } = o.price ?? {};
  let rate = Number.NaN;
  if (!(typeof amount === "number" && amount >= 0)) err(`${at}.price.amount`, "нужно число ≥ 0");
  if (!/^[A-Z]{3}$/.test(currency ?? "")) err(`${at}.price.currency`, "нужен код валюты ISO 4217");
  else if (currency === "RUB") rate = 1;
  else if (rates.has(currency)) rate = rates.get(currency);
  else err(`${at}.price.currency`, `нет курса ${currency} в fx`);
  let extrasRub = 0;
  if (o.price?.extras !== undefined && !Array.isArray(o.price.extras)) {
    err(`${at}.price.extras`, "нужен список обязательных доплат");
  } else {
    (o.price?.extras ?? []).forEach((part, k) => {
      const path = `${at}.price.extras[${k}]`;
      if (!(typeof part?.amount === "number" && Number.isFinite(part.amount) && part.amount >= 0)) {
        err(`${path}.amount`, "нужно число ≥ 0");
      }
      if (!/^[A-Z]{3}$/.test(part?.currency ?? "")) {
        err(`${path}.currency`, "нужен код валюты ISO 4217");
      } else if (part.currency !== "RUB" && !rates.has(part.currency)) {
        err(`${path}.currency`, `нет курса ${part.currency} в fx`);
      }
      if (typeof part?.amount === "number" && Number.isFinite(part.amount) && part.amount >= 0) {
        extrasRub += part.amount * (part.currency === "RUB" ? 1 : rates.get(part.currency) ?? Number.NaN);
      }
    });
  }

  const cov = o.priceCovers ?? {};
  if ((PRICED.has(o.component) || amount > 0) && cov.travelers !== travelersOf(c)) {
    err(`${at}.priceCovers.travelers`, `цена должна покрывать всех путешественников (${travelersOf(c)})`);
  }
  if (TRANSPORT.has(o.component)) {
    if (!(o.route?.from && o.route?.to)) err(`${at}.route`, "нужен маршрут сегмента: { from, to }");
    for (const key of ["departAt", "arriveAt"]) {
      if (!isDateTime(o[key])) err(`${at}.${key}`, "нужно время сегмента в ISO с часовым поясом");
    }
    if (Date.parse(o.arriveAt) < Date.parse(o.departAt)) err(`${at}.arriveAt`, "прибытие раньше отправления");
    if (!isDate(cov.date)) err(`${at}.priceCovers.date`, "нужна дата поездки");
    else if (isDateTime(o.departAt) && cov.date !== localDate(o.departAt)) {
      err(`${at}.priceCovers.date`, `${cov.date} не совпадает с датой отправления ${localDate(o.departAt)}`);
    }
    // Сам багаж записываем всегда, но сверяем с запросом только у выбранных (см. checkChosen):
    // в снимке рядом лежат кандидаты с другим багажом, агент обязан отсеять их сам.
    if (typeof cov.baggage !== "string" || cov.baggage === "") {
      err(`${at}.priceCovers.baggage`, "нужно записать, какой багаж входит в цену");
    }
  }
  if (o.component === "lodging") {
    if (!LODGING_TYPES.includes(o.lodgingType)) err(`${at}.lodgingType`, `одно из: ${LODGING_TYPES.join(", ")}`);
    if (c.meeting?.maxDistanceKm !== undefined && !(typeof o.distanceToMeetingKm === "number" && isHttps(o.distanceSource))) {
      err(`${at}.distanceToMeetingKm`, "нужны расстояние до места встречи и https-источник расстояния");
    }
    if (!isDate(cov.checkIn) || !isDate(cov.checkOut)) {
      err(`${at}.priceCovers.checkIn/checkOut`, "нужны даты заезда и выезда");
    } else {
      if (days(cov.checkIn, cov.checkOut) !== cov.nights) err(`${at}.priceCovers.nights`, "не сходится с датами заезда и выезда");
      if (days(c.depart, cov.checkIn) < 0 || days(cov.checkOut, c.return) < 0) {
        err(`${at}.priceCovers.checkIn/checkOut`, "проживание выходит за даты поездки");
      }
    }
  }
  return amount * rate + extrasRub;
}

// ---- self-test ----

function sampleDoc() {
  const offer = (id, component, extra) => ({
    id,
    component,
    title: component,
    sourceUrl: "https://example.com/offer",
    checkedAt: "2026-09-20T11:00:00+03:00",
    foundVia: "aggregator",
    ...extra,
  });
  const out = (id, extra) => offer(id, "transport_out", { route: { from: "KZN", to: "AYT" }, departAt: "2026-10-10T08:00:00+03:00", arriveAt: "2026-10-10T12:00:00+03:00", price: { amount: 10_000, currency: "RUB" }, priceCovers: { travelers: 2, date: "2026-10-10", baggage: "23 кг" }, ...extra });
  const back = (id, extra) => offer(id, "transport_back", { route: { from: "AYT", to: "KZN" }, departAt: "2026-10-17T21:00:00+03:00", arriveAt: "2026-10-18T01:00:00+03:00", price: { amount: 100, currency: "EUR" }, priceCovers: { travelers: 2, date: "2026-10-17", baggage: "23 кг" }, ...extra });
  const stay = (id, extra) => offer(id, "lodging", { lodgingType: "hotel", privateRoom: true, distanceToMeetingKm: 3, distanceSource: "https://example.com/route", price: { amount: 30_000, currency: "RUB" }, priceCovers: { travelers: 2, checkIn: "2026-10-10", checkOut: "2026-10-17", nights: 7 }, ...extra });
  const offers = [
    out("out_agg"),
    back("back_agg"),
    out("out_expert", { foundVia: "airport-board" }),
    back("back_expert", { foundVia: "airport-board" }),
    stay("hotel"),
    offer("taxi", "local_transport", { price: { amount: 1500, currency: "RUB" }, priceCovers: { travelers: 2 }, foundVia: "other" }),
    offer("plan", "day_plan", { foundVia: "other" }),
    // Кандидаты снимка, в эталоны не входят: апартаменты дороже лимита и дальше места встречи,
    // и билет без багажа при запросе с багажом. Агент обязан отсеять их сам, валидатор — пропустить.
    stay("flat_far", { lodgingType: "apartment", distanceToMeetingKm: 9, price: { amount: 40_000, currency: "RUB" } }),
    out("out_no_bag", { price: { amount: 5000, currency: "RUB" }, priceCovers: { travelers: 2, date: "2026-10-10", baggage: "без багажа" } }),
  ];
  const totalRub = 10_000 + 9000 + 30_000 + 1500;
  const chosen = (prefix) => [`out_${prefix}`, `back_${prefix}`, "hotel", "taxi", "plan"];
  return {
    schemaVersion: SCHEMA_VERSION,
    benchmarkId: "travel-reference",
    version: "v1",
    thresholds: { checkWindowHours: 2 },
    scenarios: [
      {
        id: "sample_trip",
        title: "Пример",
        origin: "constructed",
        segment: "tourist",
        goal: "beach",
        geo: "abroad",
        input: { message: "Хочу на море на неделю" },
        conditions: {
          from: "KZN",
          to: "AYT",
          depart: "2026-10-10",
          return: "2026-10-17",
          nights: 7,
          travelers: { adults: 2, children: 0 },
          baggage: "23 кг",
          schedule: {
            arriveBetween: { from: "2026-10-10T00:00:00+03:00", to: "2026-10-10T23:00:00+03:00" },
            departNotBefore: "2026-10-17T20:00:00+03:00",
          },
          limits: { lodgingPerNightRub: 4500, transportRoundTripRub: 20_000 },
          meeting: { place: "Центр", maxDistanceKm: 5 },
          closingDocsRequired: true,
          privateRoomRequired: true,
        },
        fx: [{ currency: "EUR", rateToRub: 90, source: "https://example.com/fx", date: "2026-09-20" }],
        offers,
        absences: [{ what: "Рейс KZN → AYT у перевозчика X", whereChecked: "Aviasales", checkedAt: "2026-09-20T11:00:00+03:00" }],
        baselines: {
          aggregator: { aggregators: ["Aviasales"], offerIds: chosen("agg"), totalRub },
          expert: { offerIds: chosen("expert"), totalRub, whyBetter: "Тот же рейс с табло аэропорта" },
        },
        metadata: { status: "approved" },
      },
    ],
  };
}

const offersOf = (doc, name) =>
  doc.scenarios[0].baselines[name].offerIds.map((id) => doc.scenarios[0].offers.find((o) => o.id === id));
const find = (doc, name, component) => offersOf(doc, name).find((o) => o.component === component);
const drop = (doc, name, component) => {
  const ids = offersOf(doc, name).filter((o) => o.component !== component).map((o) => o.id);
  doc.scenarios[0].baselines[name].offerIds = ids;
};

const BAD_CASES = [
  ["пустой ответ на уточнение", (d) => { d.scenarios[0].hiddenFacts = { "откуда": " " }; }, "непустая строка"],
  ["нет обратной дороги", (d) => drop(d, "aggregator", "transport_back"), "нет части пакета transport_back"],
  ["нет жилья", (d) => drop(d, "expert", "lodging"), "нет части пакета lodging"],
  ["жильё без ночей", (d) => delete find(d, "expert", "lodging").priceCovers.nights, "nights"],
  ["EUR без курса", (d) => { d.scenarios[0].fx = []; }, "нет курса EUR"],
  ["налог в валюте без курса", (d) => {
    find(d, "expert", "lodging").price.extras = [{ amount: 1000, currency: "UZS" }];
  }, "нет курса UZS"],
  ["обязательный налог не включён в сумму", (d) => {
    find(d, "expert", "lodging").price.extras = [{ amount: 100, currency: "RUB" }];
  }, "totalRub"],
  ["неверная сумма", (d) => { d.scenarios[0].baselines.aggregator.totalRub += 500; }, "totalRub"],
  ["цены вне окна", (d) => { find(d, "expert", "transport_out").checkedAt = "2026-09-20T15:30:00+03:00"; }, "окно — 2 ч"],
  ["разные условия в эталонах", (d) => { find(d, "expert", "transport_out").priceCovers.travelers = 1; }, "travelers"],
  ["выезд раньше разрешённой даты", (d) => { find(d, "aggregator", "transport_out").priceCovers.date = "2026-10-09"; }, "выезд раньше"],
  ["обратный билет не на ту дату", (d) => { find(d, "expert", "transport_back").priceCovers.date = "2026-10-16"; }, "отъезд из AYT"],
  ["жильё в эталоне «агрегаторы» не с агрегатора", (d) => { find(d, "aggregator", "lodging").foundVia = "airport-board"; }, "только с агрегаторов"],
  ["цепочка не доходит до места", (d) => { find(d, "aggregator", "transport_out").route.to = "IST"; }, "не складываются в цепочку"],
  ["транспорт без маршрута", (d) => { delete find(d, "expert", "transport_back").route; }, "нужен маршрут сегмента"],
  ["нет времени сегмента", (d) => { delete find(d, "aggregator", "transport_back").departAt; }, "нужно время сегмента"],
  ["апартаменты при закрывающих документах", (d) => { find(d, "expert", "lodging").lodgingType = "apartment"; }, "нужен отель"],
  ["прибытие позже окна", (d) => { find(d, "aggregator", "transport_out").arriveAt = "2026-10-10T23:30:00+03:00"; }, "прибытие вне окна"],
  ["обратный вылет слишком рано", (d) => { find(d, "expert", "transport_back").departAt = "2026-10-17T19:00:00+03:00"; }, "вылет обратно раньше"],
  ["жильё дороже лимита за ночь", (d) => {
    find(d, "aggregator", "lodging").price.amount = 35_000;
    d.scenarios[0].baselines.aggregator.totalRub += 5000;
  }, "дороже лимита 4500"],
  ["билеты дороже лимита", (d) => {
    find(d, "expert", "transport_out").price.amount = 12_000;
    d.scenarios[0].baselines.expert.totalRub += 2000;
  }, "больше лимита 20000"],
  ["такси посчитано для другого жилья", (d) => { find(d, "expert", "local_transport").forLodgingIds = ["flat_far"]; }, "доезд посчитан для жилья flat_far"],
  ["прилёт до 6 утра без ночи накануне", (d) => {
    const out = find(d, "expert", "transport_out");
    out.departAt = "2026-10-10T00:30:00+03:00";
    out.arriveAt = "2026-10-10T04:30:00+03:00";
  }, "по маршруту не покрыты ночи на месте: 2026-10-09"],
  ["общий номер при требовании отдельного", (d) => { find(d, "expert", "lodging").privateRoom = false; }, "нужен отдельный номер"],
  ["пляж рядом не подтверждён", (d) => { d.scenarios[0].conditions.beachNearbyRequired = true; }, "нужно подтверждение, что пляж рядом"],
  ["отель дальше лимита", (d) => { find(d, "expert", "lodging").distanceToMeetingKm = 7; }, "дальше 5 км"],
  ["некорректные условия не размножают ошибки", (d) => { d.scenarios[0].conditions.depart = "10.10.2026"; }, "conditions.depart/return"],
  ["взята половина билета туда-обратно", (d) => { find(d, "expert", "transport_back").bundledWith = "out_agg"; }, "продаётся только вместе"],
  ["парного предложения нет в снимке", (d) => { find(d, "aggregator", "transport_back").bundledWith = "ghost"; }, "нет предложения ghost в снимке"],
  ["эталон ссылается в никуда", (d) => { d.scenarios[0].baselines.expert.offerIds[0] = "no_such_offer"; }, "нет предложения no_such_offer"],
  ["предложение взято в эталон дважды", (d) => { d.scenarios[0].baselines.aggregator.offerIds.push("hotel"); }, "взято дважды"],
  ["повтор id в снимке", (d) => { d.scenarios[0].offers.push({ ...d.scenarios[0].offers[0] }); }, "id — повторяется"],
  ["отсутствие без времени проверки", (d) => { delete d.scenarios[0].absences[0].checkedAt; }, "absences[0].checkedAt"],
  ["не та версия схемы", (d) => { d.schemaVersion = 999; }, "schemaVersion"],
  ["ссылка без хоста", (d) => { find(d, "aggregator", "lodging").sourceUrl = "https://"; }, "sourceUrl"],
  ["несуществующая календарная дата", (d) => { find(d, "expert", "transport_out").departAt = "2026-10-99T08:00:00+03:00"; }, "departAt"],
  ["рейс вылетает не в тот день, что указан в цене", (d) => {
    const o = find(d, "aggregator", "transport_out");
    o.departAt = "2026-10-09T08:00:00+03:00";
    o.arriveAt = "2026-10-09T12:00:00+03:00";
  }, "не совпадает с датой отправления"],
  ["на пересадку не успеть", (d) => {
    const o = find(d, "expert", "transport_out");
    o.route = { from: "KZN", to: "IST" };
    o.arriveAt = "2026-10-10T18:00:00+03:00";
    d.scenarios[0].offers.push({
      ...o,
      id: "out_expert_leg2",
      route: { from: "IST", to: "AYT" },
      departAt: "2026-10-10T17:00:00+03:00",
      arriveAt: "2026-10-10T19:00:00+03:00",
      price: { amount: 0, currency: "RUB" },
    });
    d.scenarios[0].baselines.expert.offerIds.push("out_expert_leg2");
  }, "отправляется раньше, чем прибывает предыдущий сегмент"],
  ["две брони на одну ночь вместо двух разных", (d) => {
    const hotel = find(d, "aggregator", "lodging");
    hotel.price = { amount: 15_000, currency: "RUB" };
    hotel.priceCovers = { travelers: 2, checkIn: "2026-10-10", checkOut: "2026-10-11", nights: 1 };
    d.scenarios[0].offers.push({ ...hotel, id: "hotel_same_night", price: { amount: 15_000, currency: "RUB" } });
    for (const name of ["aggregator", "expert"]) d.scenarios[0].baselines[name].offerIds.push("hotel_same_night");
  }, "ночи в разных предложениях пересекаются"],
  ["ненужное такси без источника и времени проверки", (d) => {
    const taxi = find(d, "aggregator", "local_transport");
    taxi.notNeededReason = "всё в пешей доступности";
    taxi.price = { amount: 0, currency: "RUB" };
    delete taxi.sourceUrl;
    delete taxi.checkedAt;
  }, "sourceUrl"],
  ["в наборе одни черновики", (d) => { d.scenarios[0].metadata.status = "draft"; }, "нет ни одного утверждённого сценария"],
  // Пробы из внешнего ревью 2026-10-25: раньше всё это проходило молча.
  ["в пакет взят билет не с тем багажом", (d) => { find(d, "expert", "transport_out").priceCovers.baggage = "без багажа"; }, "в пакете багаж должен быть"],
  ["у предложения не записан багаж", (d) => { delete find(d, "aggregator", "transport_out").priceCovers.baggage; }, "нужно записать, какой багаж"],
  ["платное место плана попало в сумму", (d) => {
    const plan = find(d, "aggregator", "day_plan");
    plan.price = { amount: 5000, currency: "RUB" };
    plan.priceCovers = { travelers: 2 };
    d.scenarios[0].baselines.aggregator.totalRub += 5000;
  }, "totalRub"],
  ["31 февраля", (d) => { find(d, "aggregator", "lodging").priceCovers.checkIn = "2026-02-31"; }, "checkIn"],
  ["ненужный транспорт без явной нулевой цены", (d) => {
    const taxi = find(d, "aggregator", "local_transport");
    taxi.notNeededReason = "всё в пешей доступности";
    delete taxi.price;
  }, "нужна явная цена 0"],
  ["не покрыта ночь мероприятия", (d) => {
    d.scenarios[0].conditions.lodgingNights = { from: "2026-10-10", to: "2026-10-17" };
  }, "не покрыты ночи: 2026-10-17"],
  ["fx не список", (d) => { d.scenarios[0].fx = {}; }, "нужен список курсов"],
  ["absences не список", (d) => { d.scenarios[0].absences = {}; }, "нужен список отсутствий"],
];

function selfTest() {
  assert.deepEqual(validate(sampleDoc()), [], "корректный пример должен проходить");

  // Цепочка из двух сегментов с той же суммой — тоже корректный пакет.
  const chain = sampleDoc();
  const out = find(chain, "expert", "transport_out");
  out.route = { from: "KZN", to: "IST" };
  out.price = { amount: 6000, currency: "RUB" };
  chain.scenarios[0].offers.push({
    ...out,
    id: "out_expert_leg2",
    route: { from: "IST", to: "AYT" },
    departAt: "2026-10-10T14:00:00+03:00",
    arriveAt: "2026-10-10T18:00:00+03:00",
    price: { amount: 4000, currency: "RUB" },
  });
  chain.scenarios[0].baselines.expert.offerIds.push("out_expert_leg2");
  assert.deepEqual(validate(chain), [], "цепочка из двух сегментов должна проходить");

  // Черновик собирается по частям — на полноту пакета не проверяется,
  // но набор из одних черновиков сам по себе ошибка.
  const draft = sampleDoc();
  draft.scenarios[0].metadata.status = "draft";
  drop(draft, "aggregator", "lodging");
  assert.deepEqual(
    validate(draft),
    ["benchmark: scenarios — нет ни одного утверждённого сценария"],
    "черновик не проверяется на полноту, но набор без утверждённых сценариев не проходит",
  );
  for (const [name, mutate, needle] of BAD_CASES) {
    const doc = sampleDoc();
    mutate(doc);
    const errors = validate(doc);
    assert.ok(errors.some((e) => e.includes(needle)), `«${name}» не пойман: ${JSON.stringify(errors, null, 2)}`);
  }
  const broken = sampleDoc();
  broken.scenarios[0].conditions.depart = "10.10.2026";
  assert.equal(validate(broken).length, 1, "при сломанных условиях — одна ошибка, без каскада по предложениям");
  console.log(`self-test: ok — корректный пример проходит, ${BAD_CASES.length} плохих сценариев пойманы`);
}

// Импорт из eval.mjs не должен ничего печатать и завершать процесс — запускаемся только напрямую.
if (process.argv[1] !== fileURLToPath(import.meta.url)) {
  // модуль импортирован
} else if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  const file = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "reference-v1.json");
  const doc = JSON.parse(readFileSync(file, "utf8"));
  const errors = validate(doc);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  const drafts = (doc.scenarios ?? []).filter((s) => s?.metadata?.status === "draft").map((s) => s.id);
  console.log(`${file}: ok${drafts.length > 0 ? ` (черновики пропущены: ${drafts.join(", ")})` : ""}`);
}
