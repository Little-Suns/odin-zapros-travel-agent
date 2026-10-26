// Расчёт стоимости пакета из выбранных предложений снимка.
// Здесь считает код, а не модель: суммы и пересчёт валют — не модельная работа
// (docs/architecture.md → «Разделение обязанностей жёсткое»).
//
// Правила, которым подчиняется расчёт (docs/search-rules.md):
//   С1 — в сумму входят дорога, жильё и местный транспорт; платные места плана
//        по дням (component "day_plan") в сумму не входят и идут в reference справочно.
//   С6 — цена не в рублях пересчитывается по курсу, который уже лежит в снимке
//        (ЦБ + 3% заложены при сборе); нет курса — проблема, а не расчёт по курсу 1.
//   Билет туда-обратно — одна покупка: у обратного сегмента цена 0 и bundledWith
//        на пару; взять только половину такой пары нельзя.
//
// Ошибка источника — данные, а не исключение: pricePackage ничего не бросает
// и не печатает, а складывает проблему в problems с понятным поводом.

export const PRICED_COMPONENTS = new Set(["transport_out", "transport_back", "lodging", "local_transport"]);
const DAY_PLAN = "day_plan";
const KNOWN_COMPONENTS = new Set([...PRICED_COMPONENTS, DAY_PLAN]);
const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * Складывает выбранные предложения снимка в пакет.
 * @param {{ offers?: unknown, fx?: unknown }} snapshot — снимок (или сценарий с теми же полями):
 *   offers — плоский список предложений, fx — курсы не-рублёвых валют (см. docs/snapshot-format.md).
 * @param {unknown} offerIds — идентификаторы выбранных предложений.
 * @returns {{ totalRub: number, breakdown: Array<object>, reference: Array<object>, problems: string[] }}
 */
export function pricePackage(snapshot, offerIds) {
  const problems = [];
  const offers = Array.isArray(snapshot?.offers) ? snapshot.offers : null;
  if (!offers) {
    problems.push("snapshot.offers — нужен список предложений, посчитать пакет не из чего");
    return { totalRub: 0, breakdown: [], reference: [], problems };
  }
  if (!Array.isArray(offerIds) || offerIds.length === 0) {
    problems.push("offerIds — нужен непустой список идентификаторов предложений");
    return { totalRub: 0, breakdown: [], reference: [], problems };
  }

  const byId = new Map();
  for (const o of offers) if (typeof o?.id === "string") byId.set(o.id, o);
  const rates = buildRateMap(snapshot?.fx, problems);

  // Повтор в запросе не должен задвоить сумму, но промолчать об этом нельзя.
  const seen = new Set();
  const resolved = []; // { id, offer } — то, что реально нашлось в снимке
  for (const id of offerIds) {
    if (seen.has(id)) {
      problems.push(`${id} — указано в пакете дважды, считаю один раз`);
      continue;
    }
    seen.add(id);
    const offer = byId.get(id);
    if (!offer) {
      problems.push(`${id} — такого предложения нет в снимке`);
      continue;
    }
    resolved.push({ id, offer });
  }
  const takenIds = new Set(resolved.map((r) => r.id));

  checkBundledPairs(resolved, takenIds, byId, problems);
  checkLodgingBinding(resolved, problems);

  // Полнота пакета — по всем взятым предложениям, включая план по дням без цены: в разбивку он
  // не попадает, и по сумме модель не видела, что план выпал (живой прогон 2026-10-25: 4 из 9).
  const present = new Set(resolved.map((r) => r.offer.component));
  const missing = [...KNOWN_COMPONENTS].filter((c) => !present.has(c));

  const breakdown = [];
  const reference = [];
  let totalRub = 0;

  for (const { id, offer } of resolved) {
    const component = offer.component;
    if (!KNOWN_COMPONENTS.has(component)) {
      problems.push(`${id} — неизвестный component «${component}», в пакет не включено`);
      continue;
    }
    const isDayPlan = component === DAY_PLAN;
    if (isDayPlan && offer.price === undefined) {
      reference.push({ offerId: id, component, title: offer.title ?? null, rub: null });
      continue; // место без указанной цены показываем справочно и не включаем в бюджет
    }

    const rub = priceInRub(offer, rates, id, problems);
    if (rub === null) continue; // проблема уже записана — не включаем ни в сумму, ни в разбивку

    const entry = { offerId: id, component, title: offer.title ?? null, rub: Math.round(rub) };
    if (typeof offer.price?.currency === "string" && offer.price.currency !== "RUB") {
      entry.amount = offer.price.amount;
      entry.currency = offer.price.currency;
    }

    if (isDayPlan) {
      reference.push(entry);
    } else {
      breakdown.push(entry);
      // Складываем НЕокруглённое и округляем один раз в конце — ровно так считает
      // scenarios/validate.mjs. Арифметика обязана совпадать: пакет агента сверяется
      // с эталоном тем же валидатором, а два разных способа счёта сделали бы сверку
      // недействительной. Строки в разбивке округлены отдельно, для показа.
      totalRub += rub;
    }
  }

  return { totalRub: Math.round(totalRub), breakdown, reference, problems, missing };
}

// Курс для каждой не-RUB валюты берём готовым из снимка (С6) — сами по ЦБ не считаем.
function buildRateMap(fx, problems) {
  const rates = new Map();
  if (fx === undefined) return rates;
  if (!Array.isArray(fx)) {
    problems.push("snapshot.fx — нужен список курсов, курсы не учтены");
    return rates;
  }
  for (const f of fx) {
    if (typeof f?.currency === "string" && typeof f?.rateToRub === "number" && f.rateToRub > 0) {
      rates.set(f.currency, f.rateToRub);
    }
  }
  return rates;
}

// Билет туда-обратно — одна покупка: обратный сегмент ссылается на прямой через
// bundledWith с ценой 0. Половина пары в любую сторону — пакет, который нельзя купить.
function checkBundledPairs(resolved, takenIds, byId, problems) {
  for (const { id, offer } of resolved) {
    if (offer.bundledWith === undefined) continue;
    if (!byId.has(offer.bundledWith)) {
      problems.push(`${id} — bundledWith ссылается на ${offer.bundledWith}, которого нет в снимке`);
    } else if (!takenIds.has(offer.bundledWith)) {
      problems.push(`${id} продаётся только вместе с ${offer.bundledWith} — в пакете взята половина билета, так купить нельзя`);
    }
  }
  // Обратная сторона: в снимке пара может ссылаться на взятое предложение,
  // а само оно в пакет не попало — та же ошибка, только с другого конца.
  for (const o of byId.values()) {
    if (o.bundledWith !== undefined && takenIds.has(o.bundledWith) && !takenIds.has(o.id)) {
      problems.push(`${o.bundledWith} продаётся только вместе с ${o.id} — в пакете взята половина билета, так купить нельзя`);
    }
  }
}

// Такси считается от конкретного жилья: цена «аэропорт ↔ отель в Адлере» не годится для отеля
// в Лоо в 55 км. forLodgingIds — для какого жилья посчитан доезд; без поля — городской транспорт,
// годный для любого жилья (метро, автобус). Живой прогон 2026-10-25 собрал в Сочи именно такой
// несогласованный пакет, и он оказался «дешевле эталона».
function checkLodgingBinding(resolved, problems) {
  const lodgingIds = resolved.filter((r) => r.offer.component === "lodging").map((r) => r.id);
  if (lodgingIds.length === 0) return;
  for (const { id, offer } of resolved) {
    if (offer.component !== "local_transport" || !Array.isArray(offer.forLodgingIds)) continue;
    if (!lodgingIds.some((l) => offer.forLodgingIds.includes(l))) {
      problems.push(
        `${id} — доезд посчитан для жилья ${offer.forLodgingIds.join(", ")}, а в пакете ${lodgingIds.join(", ")}: ` +
          "возьми местный транспорт для выбранного жилья или посчитай его через route_cost",
      );
    }
  }
}

// Цена предложения в рублях, null — если посчитать нельзя (проблема уже записана).
function priceInRub(offer, rates, id, problems) {
  if (offer.component === "local_transport" && offer.notNeededReason) {
    if (offer.price?.amount !== 0) {
      problems.push(`${id} — при notNeededReason цена должна быть явным нулём, а указано ${offer.price?.amount}`);
    }
    return 0;
  }

  const { amount, currency, extras } = offer.price ?? {};
  if (!(typeof amount === "number" && amount >= 0)) {
    problems.push(`${id} — нет корректной цены (price.amount), в сумму не включено`);
    return null;
  }
  if (extras !== undefined && !Array.isArray(extras)) {
    problems.push(`${id} — price.extras должен быть списком обязательных доплат`);
    return null;
  }
  const parts = [{ amount, currency, fx: offer.fx }, ...(extras ?? [])];
  let total = 0;
  for (const [index, part] of parts.entries()) {
    if (!(typeof part?.amount === "number" && Number.isFinite(part.amount) && part.amount >= 0)
      || !CURRENCY_CODE.test(part.currency ?? "")) {
      problems.push(`${id} — ${index === 0 ? "price" : `price.extras[${index - 1}]`} содержит неверную сумму или валюту`);
      return null;
    }
    if (part.amount === 0) continue;
    const ownRate = part.fx?.rateToRub;
    const rate = part.currency === "RUB" ? 1 :
      (typeof ownRate === "number" && ownRate > 0 ? ownRate : rates.get(part.currency));
    if (rate === undefined) {
      problems.push(`${id} — нет курса ${part.currency} в снимке, цену ${part.amount} ${part.currency} посчитать в рублях нельзя`);
      return null;
    }
    total += part.amount * rate;
  }
  return total;
}

// ---- comparePackages — сравнение 2–3 вариантов по полной стоимости и времени в дороге ----
// PRD обещает показывать «дальше, но дешевле с учётом такси» и «дешевле, но дольше»: без этого
// расчёта модель сравнивала бы варианты на глаз, а числа — не её работа. Считаем ровно две
// величины, по которым варианты реально расходятся в собранных сценариях: рубли и минуты в пути.

const TRANSPORT_COMPONENTS = new Set(["transport_out", "transport_back"]);

// Минуты в дороге по всем сегментам варианта. null — если у сегмента нет времён:
// тогда сравнивать по времени нельзя, и лучше сказать это прямо, чем показать неверную разницу.
function travelMinutesOf(snapshot, offerIds) {
  const offers = Array.isArray(snapshot?.offers) ? snapshot.offers : [];
  const byId = new Map(offers.filter((o) => typeof o?.id === "string").map((o) => [o.id, o]));
  let minutes = 0;
  let known = false;
  for (const id of offerIds) {
    const offer = byId.get(id);
    if (!offer || !TRANSPORT_COMPONENTS.has(offer.component)) continue;
    const from = Date.parse(offer.departAt ?? "");
    const to = Date.parse(offer.arriveAt ?? "");
    if (Number.isNaN(from) || Number.isNaN(to) || to < from) return null;
    minutes += (to - from) / 60_000;
    known = true;
  }
  return known ? Math.round(minutes) : null;
}

/**
 * options — [{ label, offerIds }], от двух до трёх вариантов одного и того же пакета.
 * Возврат: { options: [{ label, totalRub, travelMinutes, deltaRub, deltaMinutes, breakdown, problems }],
 *            cheapest, fastest, tradeoff, problems }.
 * deltaRub — насколько вариант дороже самого дешёвого, deltaMinutes — насколько дольше самого быстрого.
 * tradeoff — есть ли компромисс: самый дешёвый и самый быстрый это разные варианты.
 */
export function comparePackages(snapshot, options) {
  const problems = [];
  if (!Array.isArray(options) || options.length < 2) {
    problems.push("options — нужно от двух вариантов, иначе сравнивать нечего");
    return { options: [], cheapest: null, fastest: null, tradeoff: false, problems };
  }
  if (options.length > 3) {
    problems.push("options — больше трёх вариантов пользователю не показываем, беру первые три");
  }

  const priced = options.slice(0, 3).map((option, i) => {
    const label = typeof option?.label === "string" && option.label.trim() !== "" ? option.label : `вариант ${i + 1}`;
    const result = pricePackage(snapshot, option?.offerIds);
    return {
      label,
      offerIds: Array.isArray(option?.offerIds) ? option.offerIds : [],
      totalRub: result.totalRub,
      travelMinutes: travelMinutesOf(snapshot, Array.isArray(option?.offerIds) ? option.offerIds : []),
      breakdown: result.breakdown,
      problems: result.problems,
    };
  });

  // Варианты, которые не посчитались, в сравнение не идут: разница с «нулём из-за ошибки»
  // выглядела бы как выгода, а это худший вид вранья — с числами.
  const usable = priced.filter((p) => p.problems.length === 0);
  if (usable.length < 2) {
    problems.push("посчитать удалось меньше двух вариантов — сравнивать нечего, смотри problems у каждого");
    return { options: priced, cheapest: null, fastest: null, tradeoff: false, problems };
  }

  const cheapest = usable.reduce((a, b) => (b.totalRub < a.totalRub ? b : a));
  const timed = usable.filter((p) => p.travelMinutes !== null);
  const fastest = timed.length >= 2 ? timed.reduce((a, b) => (b.travelMinutes < a.travelMinutes ? b : a)) : null;
  if (timed.length < usable.length) {
    problems.push("у части вариантов нет времён сегментов — по времени сравниваю только те, где они есть");
  }

  for (const p of priced) {
    p.deltaRub = p.problems.length === 0 ? p.totalRub - cheapest.totalRub : null;
    p.deltaMinutes = fastest && p.travelMinutes !== null ? p.travelMinutes - fastest.travelMinutes : null;
  }

  return {
    options: priced,
    cheapest: cheapest.label,
    fastest: fastest ? fastest.label : null,
    // Компромисс есть, когда дешёвый и быстрый — разные варианты: именно это правило С2
    // велит показать пользователю числами, а не выбирать за него.
    tradeoff: Boolean(fastest && fastest.label !== cheapest.label),
    problems,
  };
}
