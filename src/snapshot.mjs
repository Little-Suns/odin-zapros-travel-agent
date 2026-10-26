// Снимок данных для агента: загрузка сценариев в плоский вид и поиск по предложениям.
// Агент не должен знать про сценарии — loadSnapshot стирает их границы (id, title, conditions,
// baselines, hiddenFacts, expected), оставляя только offers/ladders/absences (docs/snapshot-format.md).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "scenarios", "reference-v1.json");

// Пустой снимок — это не сбой выполнения, а данные: агенту нечего показать,
// и problem объясняет, почему. Бросать исключение здесь нельзя — проект прямо это запрещает.
function emptySnapshot(problem) {
  return { offers: [], ladders: [], absences: [], problem };
}

export function loadSnapshot(file = DEFAULT_FILE) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    return emptySnapshot(`снимок не читается (${file}): ${e.message}`);
  }

  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (e) {
    return emptySnapshot(`снимок повреждён, не разбирается как JSON (${file}): ${e.message}`);
  }

  if (!Array.isArray(doc?.scenarios)) {
    return emptySnapshot(`снимок без поля scenarios (${file})`);
  }

  const offers = [];
  const ladders = [];
  const absences = [];

  for (const scenario of doc.scenarios) {
    // Черновики собраны не полностью — агенту их не показываем, только валидатору.
    if (scenario?.metadata?.status !== "approved") continue;

    // Курс — по сценарию: у одной и той же валюты в разных сценариях может быть разная
    // дата проверки ЦБ (С6), поэтому резолвим относительно fx именно этого сценария,
    // пока граница сценария ещё видна, а не после того, как всё смешалось в общий список.
    // scenario.fx/offers/priceLadder/absences должны быть массивами по формату снимка, но снимок
    // мог собраться некорректно ещё до прогона scenarios/validate.mjs — падать здесь нельзя,
    // просто считаем такой раздел сценария пустым (Array.isArray, а не `?? []`: у `?? []`
    // объект вроде `fx: {}` труден — не null и не undefined, `for...of` по нему бросит исключение).
    // Город назначения сценария. У жилья, местного транспорта и плана по дням маршрута нет,
    // поэтому искать их по городу было нечем: пока сценариев было два, агент почти не путался,
    // а на шести снимок отдаёт такси всех городов сразу на запрос «местный транспорт в Сочи»
    // (живой прогон 2026-10-25 — агент выжег на этом все ходы). Границу сценария не раскрываем:
    // город назначения и так виден в маршруте транспорта.
    const scenarioCity = scenario?.conditions?.to;

    const fxByCurrency = new Map();
    for (const entry of Array.isArray(scenario.fx) ? scenario.fx : []) {
      if (entry?.currency) fxByCurrency.set(entry.currency, entry);
    }

    for (const offer of Array.isArray(scenario.offers) ? scenario.offers : []) {
      const flat = { ...offer };
      if (!flat.route && flat.city === undefined && typeof scenarioCity === "string") flat.city = scenarioCity;
      const currency = flat.price?.currency;
      if (currency && currency !== "RUB") {
        const fx = fxByCurrency.get(currency);
        // Курса может не быть, если сценарий собран некорректно — это ловит scenarios/validate.mjs.
        // Здесь курс не выдумываем: предложение остаётся с исходной валютой, но без fx.
        if (fx) flat.fx = { ...fx };
      }
      if (Array.isArray(flat.price?.extras)) {
        flat.price = {
          ...flat.price,
          extras: flat.price.extras.map((part) => ({
            ...part,
            ...(part.currency !== "RUB" && fxByCurrency.has(part.currency)
              ? { fx: { ...fxByCurrency.get(part.currency) } }
              : {}),
          })),
        };
      }
      offers.push(flat);
    }

    // Ленте цен курс нужен так же, как предложениям: записи в ней бывают в валюте,
    // а сценариев и их fx снимок агента не показывает. Кладём курс по каждой валюте,
    // встреченной в ленте, — иначе nearby_dates не посчитает разницу в рублях.
    for (const ladder of Array.isArray(scenario.priceLadder) ? scenario.priceLadder : []) {
      const flat = { ...ladder };
      const fx = {};
      for (const price of Array.isArray(ladder.prices) ? ladder.prices : []) {
        const currency = price?.currency;
        if (currency && currency !== "RUB" && fxByCurrency.has(currency)) fx[currency] = { ...fxByCurrency.get(currency) };
      }
      if (Object.keys(fx).length > 0) flat.fx = fx;
      ladders.push(flat);
    }
    for (const absence of Array.isArray(scenario.absences) ? scenario.absences : []) absences.push({ ...absence });
  }

  return { offers, ladders, absences };
}

// Цена предложения в рублях. undefined — посчитать нечем (нет цены или курс не разрешён):
// это не то же самое, что 0, иначе бесценовое предложение выглядело бы как бесплатное.
// Экспортируется для agent.mjs (цена ночи для С7) — без округления, в отличие от breakdown.
export function priceRub(offer) {
  const price = offer?.price;
  if (!price || typeof price.amount !== "number") return undefined;
  if (!Array.isArray(price.extras ?? [])) return undefined;
  const parts = [{ amount: price.amount, currency: price.currency, fx: offer.fx }, ...(price.extras ?? [])];
  let rub = 0;
  for (const part of parts) {
    if (typeof part?.amount !== "number" || !Number.isFinite(part.amount) || part.amount < 0) return undefined;
    const rate = part.currency === "RUB" ? 1 : part.fx?.rateToRub;
    if (!(typeof rate === "number" && rate > 0)) return undefined;
    rub += part.amount * rate;
  }
  return rub;
}

const norm = (v) => String(v ?? "").trim().toLowerCase();

function matchesQuery(offer, query) {
  // Битое предложение в снимке (null, не объект) — не совпадение, а не повод упасть.
  if (!offer || typeof offer !== "object") return false;
  if (query.component !== undefined && offer.component !== query.component) return false;
  if (query.foundVia !== undefined && offer.foundVia !== query.foundVia) return false;

  // Маршрут есть только у транспорта. У жилья, такси и плана по дням его нет, поэтому
  // фильтр по городу к ним не применяем: иначе запрос «жильё в Екатеринбурге» отсекал
  // ровно то, что искали, и агент получал «предложений нет» при полном снимке.
  if (offer.route) {
    if (query.from !== undefined && norm(offer.route.from) !== norm(query.from)) return false;
    if (query.to !== undefined && norm(offer.route.to) !== norm(query.to)) return false;
  } else if (offer.city !== undefined && query.to !== undefined && norm(offer.city) !== norm(query.to)) {
    // Жильё, такси и план по дням привязаны к городу поездки (loadSnapshot проставляет city).
    // Предложения без city не отсекаем — снимок мог быть собран вручную, до этого поля.
    return false;
  }

  if (query.date !== undefined && offer.priceCovers?.date !== query.date) return false;
  if (query.checkIn !== undefined && offer.priceCovers?.checkIn !== query.checkIn) return false;

  if (query.nights !== undefined && Number(query.nights) !== offer.priceCovers?.nights) return false;
  if (query.beachNearby === true && offer.component === "lodging" && offer.beachNearby !== true) return false;

  if (query.maxPriceRub !== undefined) {
    const rub = priceRub(offer);
    if (rub === undefined || rub > Number(query.maxPriceRub)) return false;
  }

  // «Не дальше N км от места встречи» — жёсткое ограничение запроса (О1), и отфильтровать
  // его было нечем: модель уходила в ложный вывод «в базе нет отелей в пределах 5 км»,
  // хотя отель в 4,99 км лежит в снимке. Предложения без расстояния не отсекаем —
  // у транспорта и плана его нет по смыслу, а не по недосмотру.
  if (query.maxDistanceKm !== undefined && typeof offer.distanceToMeetingKm === "number") {
    if (offer.distanceToMeetingKm > Number(query.maxDistanceKm)) return false;
  }

  return true;
}

export function searchOffers(snapshot, query = {}) {
  // Снимок мог прийти битым (не от loadSnapshot, а собранным вручную) — offers не массив
  // не должно валить поиск исключением, только вернуть пустой результат.
  const offers = Array.isArray(snapshot?.offers) ? snapshot.offers : [];
  // Модель иногда передаёт null в необязательных фильтрах. Для поиска это то же,
  // что отсутствие фильтра, иначе maxPriceRub:null превращается в лимит 0 ₽.
  const q = Object.fromEntries(Object.entries(query ?? {}).filter(([, value]) => value !== null));

  const found = offers.filter((offer) => matchesQuery(offer, q));

  // Бесплатные (0 ₽) и бесценовые (курса нет, цены нет) — в конец списка, а не в начало
  // сортировки по возрастанию: «не указано, сколько» — это не то же самое, что «самое дешёвое».
  const priced = [];
  const rest = [];
  for (const offer of found) {
    const rub = priceRub(offer);
    if (typeof rub === "number" && rub > 0) priced.push({ offer, rub });
    else rest.push(offer);
  }
  priced.sort((a, b) => a.rub - b.rub);

  return [...priced.map((p) => p.offer), ...rest];
}
