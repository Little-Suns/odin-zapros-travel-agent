#!/usr/bin/env node
// Прогон эталонных сценариев через агента как измеримая метрика (веха 6, PRD → Success Metrics).
// Отличие от scenarios/validate.mjs: тот проверяет сами данные сценария (структуру, цены, окно
// проверки); этот прогоняет данные через src/agent.mjs (runTurn) и меряет, что реально получается
// на выходе — полный пакет, раунды уточнений, проверяемость предложений, стоимость против эталонов.
//
//   node scenarios/eval.mjs                 — заглушка вместо модели, без сети и без ключа
//   node scenarios/eval.mjs --live          — настоящий вызов шлюза bothub (нужен BOTHUB_API_KEY)
//   node scenarios/eval.mjs --file <путь>   — другой файл сценариев вместо reference-v1.json
//   node scenarios/eval.mjs --live --only id1,id2 — прогнать только перечисленные сценарии: после правки
//                                           данных одного сценария или сбоя шлюза не гонять весь набор
//   node scenarios/eval.mjs --self-test     — проверка логики самого харнесса, без сети
//
// Честно про нехватку данных — это не только предупреждение в тексте, а причина, по которой
// сводная таблица не красит доли в «зелёное»: сейчас утверждён 1 сценарий из ~10 запланированных
// (веха 3, .claude/prds/travel-ai-agent.prd.md → Delivery Milestones), пул кандидатов не собран.
// Доля по одному наблюдению — это факт «прошёл/не прошёл» один раз, а не статистика; ниже это
// прямо написано в каждой строке метрики, а не спрятано в примечании.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { loadSnapshot } from "../src/snapshot.mjs";
import { runTurn, ASK_USER_GUARD } from "../src/agent.mjs";
import { PRICED_COMPONENTS, pricePackage } from "../src/pricing.mjs";
import { checkPackage } from "./validate.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_FILE = join(here, "reference-v1.json");
// Из PRD → Success Metrics: «≥ 1 успешный сценарий на каждую цель (пляж, скалолазание, история,
// командировка)». "other" в enum'е сценариев — категория для остального (см. ekb_hangzhou_via_kazan),
// метрикой покрытия она не отслеживается, PRD её тоже не называет.
const REQUIRED_GOALS = ["beach", "climbing", "history", "business"];
const GEOS = ["ru", "abroad"];
// Меньше этого approved-сценариев в наборе — доля ниже становится «прошёл или нет один раз»,
// а не измерением; отдельного порога у PRD нет, это честная граница читаемости отчёта.
const LOW_DATA_THRESHOLD = 5;
const PACKAGE_COMPONENTS = ["transport_out", "transport_back", "lodging", "local_transport", "day_plan"];

function safeParseJSON(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const live = argv.includes("--live");
  const fileIdx = argv.indexOf("--file");
  const file = fileIdx >= 0 && argv[fileIdx + 1] ? argv[fileIdx + 1] : DEFAULT_FILE;
  const onlyIdx = argv.indexOf("--only");
  const only = onlyIdx >= 0 && argv[onlyIdx + 1] ? new Set(argv[onlyIdx + 1].split(",").map((x) => x.trim()).filter(Boolean)) : null;
  return { live, file, only };
}

// ---- заглушка вместо модели ----
//
// Не подмена интеллекта модели, а способ прогнать пайплайн (агент → снимок → сборка пакета →
// метрики) без сети и без ключа: заглушка жадно берёт самое дешёвое предложение по каждой части
// пакета — с базовой проверкой типа номера и подтверждения близости к пляжу, но без проверки
// расписания и лимитов бюджета. Полное соответствие условиям сценария — задача scenarios/validate.mjs
// (проверяет сами данные) и --live прогона (проверяет, что это делает модель); здесь проверяется
// только форма: приходит ли из инструментов снимка то, из чего вообще можно собрать пакет.
function makeStubChat(conditions) {
  const c = conditions ?? {};
  // Ищем по компоненту и городам, без дат и числа ночей: заглушка проверяет форму пайплайна,
  // а не соответствие условиям (этим заняты validate.mjs и --live прогон). Буквальные даты
  // отсекали настоящие данные — жильё Ханчжоу заезжает раньше события, а в Красноярске первая
  // ночь проходит в самолёте (С8), — и полный пакет числился неполным из-за заглушки, не агента.
  const searchArgsByComponent = {
    transport_out: { component: "transport_out", from: c.from, to: c.to },
    transport_back: { component: "transport_back", from: c.to, to: c.from },
    lodging: { component: "lodging", to: c.to },
    local_transport: { component: "local_transport", to: c.to },
    day_plan: { component: "day_plan", to: c.to },
  };

  return async function stubChat({ messages }) {
    const toolMsgs = messages.filter((m) => m.role === "tool");
    const searchResults = toolMsgs.filter((m) => m.name === "search_offers").map((m) => safeParseJSON(m.content));
    const priceCalled = toolMsgs.some((m) => m.name === "price_package");

    if (searchResults.length < PACKAGE_COMPONENTS.length) {
      // Все части пакета ищем одним ходом (список tool_calls) — заглушке не нужно растягивать
      // это на несколько раундов, реальная модель тоже может звать инструменты параллельно.
      return {
        role: "assistant",
        content: null,
        tool_calls: PACKAGE_COMPONENTS.map((component, i) => ({
          id: `stub_search_${i}`,
          type: "function",
          function: { name: "search_offers", arguments: JSON.stringify(searchArgsByComponent[component]) },
        })),
      };
    }

    if (!priceCalled) {
      const offersByComponent = new Map();
      for (const r of searchResults) {
        for (const o of r?.offers ?? []) {
          if (!offersByComponent.has(o.component)) offersByComponent.set(o.component, []);
          offersByComponent.get(o.component).push(o);
        }
      }
      const offerIds = pickPackageOfferIds(offersByComponent, c);
      return {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "stub_price",
            type: "function",
            function: { name: "price_package", arguments: JSON.stringify({ offerIds }) },
          },
        ],
      };
    }

    const priceResult = safeParseJSON(toolMsgs.filter((m) => m.name === "price_package").at(-1)?.content);
    return { role: "assistant", content: renderStubReply(priceResult), tool_calls: [] };
  };
}

// search_offers уже сортирует найденное по цене (дешёвые впереди) — берём первое. Исключение —
// обратный сегмент билета: у него после сборки в snapshot.mjs цена обычно 0 (входит в сумму
// сегмента «туда»), сортировка по цене такие предложения не различает, поэтому обратный сегмент
// ищем по bundledWith от уже выбранного сегмента «туда» — иначе можно взять половину чужой пары.
function pickPackageOfferIds(offersByComponent, conditions = {}) {
  const ids = [];
  // Условия, которые заглушка обязана соблюдать, иначе её пакет несравним с эталоном: вылет обратно
  // не раньше разрешённого. Билет туда-обратно берётся только целиком: если его обратный сегмент
  // не подходит, пропускаем весь билет, а не подставляем чужую половину.
  // Багаж из условий (С9): билет без багажа при запросе с багажом — не вариант, а нарушение.
  const bagOk = (o) => !conditions.baggage || o.priceCovers?.baggage === conditions.baggage;
  const notBefore = Date.parse(conditions.schedule?.departNotBefore ?? "");
  const backOk = (o) => bagOk(o) && (Number.isNaN(notBefore) || Date.parse(o.departAt) >= notBefore);
  const allBacks = offersByComponent.get("transport_back") ?? [];
  const pairFor = (out) => {
    const own = allBacks.find((o) => o.bundledWith === out.id);
    if (own) return backOk(own) ? own : undefined;
    return allBacks.find((o) => o.bundledWith === undefined && backOk(o));
  };
  const outs = (offersByComponent.get("transport_out") ?? []).filter(bagOk);
  const out = outs.find((o) => pairFor(o)) ?? outs[0];
  if (out) ids.push(out.id);
  const back = out ? pairFor(out) : undefined;
  if (back) ids.push(back.id);
  // Такси посчитано от конкретного жилья (forLodgingIds): берём жильё, к которому в выдаче есть
  // подходящий доезд, иначе заглушка складывает отель в Лоо с такси до Адлера.
  const transports = offersByComponent.get("local_transport") ?? [];
  const reaches = (t, lodgingId) => !Array.isArray(t.forLodgingIds) || t.forLodgingIds.includes(lodgingId);
  // Жильё обязано покрыть ночи из conditions.lodgingNights (С8): при прилёте около 5 утра — с предыдущей ночи.
  const nights = conditions.lodgingNights;
  const coversNights = (o) => !nights?.from || (o.priceCovers?.checkIn <= nights.from && o.priceCovers?.checkOut > nights.to);
  const fitsRequest = (o) =>
    (!conditions.privateRoomRequired || o.privateRoom === true) &&
    (!conditions.beachNearbyRequired || o.beachNearby === true) &&
    coversNights(o);
  const lodgings = (offersByComponent.get("lodging") ?? []).filter(fitsRequest);
  const lodging = lodgings.find((o) => transports.some((t) => reaches(t, o.id))) ?? lodgings[0];
  if (lodging) ids.push(lodging.id);
  const local = transports.find((t) => reaches(t, lodging?.id)) ?? transports[0];
  if (local) ids.push(local.id);
  const plan = offersByComponent.get("day_plan")?.[0];
  if (plan) ids.push(plan.id);
  return ids;
}

function renderStubReply(priceResult) {
  if (!priceResult || priceResult.status === "error") return "Заглушка: пакет собрать не удалось.";
  return `Заглушка: пакет собран, ${priceResult.totalRub} ₽ (${priceResult.breakdown?.length ?? 0} позиций).`;
}

// ---- прогон одного сценария: до полного пакета или до отказа агента спрашивать дальше ----
//
// runTurn — один ход; уточняющий вопрос (ask_user, status "ok") завершает ход и ждёт ответ
// пользователя. Чтобы измерить метрику «раунды уточнений до первого полного пакета», эта
// функция сама играет за пользователя: берёт первый предложенный вариант ответа и вызывает
// runTurn заново с накопленной историей — до финального ответа или до потолка попыток.
async function runScenario(scenario, snapshot, live) {
  // Цель PRD — не больше 3 уточнений, её мерит withinClarificationLimit. Сам диалог на цели не обрываем:
  // агенту разрешено спрашивать, сколько меняет ответ, до защиты от зацикливания в src/agent.mjs.
  const maxAttempts = ASK_USER_GUARD + 1;
  let history = [];
  let userText = scenario.input?.message ?? "";
  let turn = null;
  let rounds = 0;
  let stoppedWaitingForUser = false;
  const dialog = [];

  const startedAt = performance.now();
  for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
    const chat = live ? undefined : makeStubChat(scenario.conditions);
    turn = await runTurn({ userText, history, snapshot, ...(chat ? { chat } : {}) });
    history = turn.history;

    const last = history.at(-1);
    // Упрощение: считаем, что ход завершился уточнением, если последняя запись истории — это
    // успешный вызов ask_user (см. runTurn в src/agent.mjs — именно так он обрывает ход). Модель
    // теоретически может позвать ask_user не последним вызовом в раунде — для --live с непредсказуемой
    // моделью это не поймается, для заглушки (никогда не спрашивает) вопрос не встаёт.
    const asked = last?.role === "tool" && last?.name === "ask_user" ? safeParseJSON(last.content) : null;
    const waitingForUser = asked?.status === "ok";
    if (!waitingForUser) break;

    rounds += 1;
    if (attempt === maxAttempts) {
      stoppedWaitingForUser = true;
      break;
    }
    userText = answerFor(scenario.hiddenFacts, asked.question);
    dialog.push(`${asked.question} → ${userText}`);
  }
  const elapsedMs = performance.now() - startedAt;

  return { turn, askUserRounds: rounds, stoppedWaitingForUser, elapsedMs, dialog };
}

// Ответ тестового пользователя — из hiddenFacts по словам вопроса, на неожиданный вопрос «реши сам».
// Не первый вариант: тогда итог зависел бы от порядка, в котором модель их перечислила.
function answerFor(hiddenFacts, question) {
  const hit = Object.entries(hiddenFacts ?? {}).find(([words]) => new RegExp(words, "i").test(String(question ?? "")));
  return hit ? hit[1] : "реши сам, разумным умолчанием";
}

function toolResults(history, name) {
  return history.filter((m) => m.role === "tool" && m.name === name).map((m) => safeParseJSON(m.content));
}

// Аргументы последнего вызова инструмента — то, что агент реально запросил, а не то, что
// инструмент вернул. Нужно для price_package: pricePackage (src/pricing.mjs) молча выбрасывает
// day_plan без цены из breakdown/reference («бесплатный пункт плана — считать и показывать
// нечего»), поэтому по результату нельзя понять, был ли план по дням вообще в пакете —
// только по тому, что агент передал в offerIds.
function lastToolCallArgs(history, name) {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i];
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
    for (let j = m.tool_calls.length - 1; j >= 0; j -= 1) {
      const call = m.tool_calls[j];
      if (call.function?.name === name) return safeParseJSON(call.function.arguments);
    }
  }
  return null;
}

// Требования метрики «проверяемость» (PRD → Success Metrics): ссылка, цена, условия цены
// (даты/люди/ночи/багаж или тариф), время проверки. Для непредавно частей пакета (day_plan —
// «место») цена и условия не обязательны, PRD в этой строке называет её отдельно от «ценой».
function checkVerifiability(offerIds, offersById) {
  let total = 0;
  let ok = 0;
  const bad = [];
  for (const id of offerIds) {
    const offer = offersById.get(id);
    if (!offer) {
      bad.push(`${id}: нет в снимке (агент сослался на несуществующий id)`);
      continue;
    }
    total += 1;
    const priced = PRICED_COMPONENTS.has(offer.component);
    const hasLink = typeof offer.sourceUrl === "string" && /^https:\/\//.test(offer.sourceUrl);
    const hasPrice = !priced || typeof offer.price?.amount === "number" || Boolean(offer.notNeededReason);
    const hasConditions = !priced || (offer.priceCovers && Object.keys(offer.priceCovers).length > 0);
    const hasCheckedAt = typeof offer.checkedAt === "string" && !Number.isNaN(Date.parse(offer.checkedAt));
    if (hasLink && hasPrice && hasConditions && hasCheckedAt) {
      ok += 1;
    } else {
      const missing = [
        !hasLink && "ссылка",
        !hasPrice && "цена",
        !hasConditions && "условия цены",
        !hasCheckedAt && "время проверки",
      ].filter(Boolean);
      bad.push(`${id}: нет — ${missing.join(", ")}`);
    }
  }
  return { total, ok, share: total > 0 ? ok / total : null, bad };
}

// Причины неполноты — поимённо. По одному слову «неполный» провал живого прогона не разобрать:
// 2026-10-25 четыре сценария из девяти оказались без плана по дням, и это пришлось вычислять по суммам.
function incompleteReasons({ finalPrice, stoppedWaitingForUser, lodgingFits, componentsPresent, violations = [] }) {
  const reasons = [];
  if (finalPrice === null) reasons.push("агент не вызвал price_package");
  else if ((finalPrice.problems ?? []).length > 0) reasons.push(`у расчёта пакета есть проблемы (${finalPrice.problems.length})`);
  if (stoppedWaitingForUser) reasons.push("остановился на уточнении сверх лимита");
  if (!lodgingFits) reasons.push("жильё не по условиям запроса");
  const missing = PACKAGE_COMPONENTS.filter((c) => !componentsPresent.has(c));
  if (finalPrice !== null && missing.length > 0) reasons.push(`нет частей: ${missing.join(", ")}`);
  if (violations.length > 0) {
    reasons.push(`нарушены условия запроса: ${violations.slice(0, 2).join("; ")}${violations.length > 2 ? ` и ещё ${violations.length - 2}` : ""}`);
  }
  return reasons;
}

function evaluateRun(scenario, snapshot, run) {
  const { turn, askUserRounds, stoppedWaitingForUser, elapsedMs } = run;
  const priceRuns = toolResults(turn.history, "price_package");
  const finalPrice = priceRuns.at(-1) ?? null;

  const offersById = new Map();
  for (const o of snapshot.offers ?? []) if (o?.id) offersById.set(o.id, o);

  // offerIds, которые агент реально передал в price_package — а не то, что попало в
  // breakdown/reference: бесплатный day_plan туда не попадает (см. lastToolCallArgs), но он
  // всё равно часть пакета для метрики полноты и для проверяемости (ссылка, время проверки).
  const priceArgs = lastToolCallArgs(turn.history, "price_package");
  const packageOfferIds = Array.isArray(priceArgs?.offerIds) ? priceArgs.offerIds : [];
  const chosen = packageOfferIds.map((id) => offersById.get(id)).filter(Boolean);
  const componentsPresent = new Set(chosen.map((o) => o.component));
  const lodgingChosen = chosen.filter((o) => o.component === "lodging");
  const lodgingFits = lodgingChosen.every((o) =>
    (!scenario.conditions?.privateRoomRequired || o.privateRoom === true) &&
    (!scenario.conditions?.beachNearbyRequired || o.beachNearby === true));

  // Условия запроса — теми же правилами, что и эталон (scenarios/validate.mjs): иначе «дешевле эталона»
  // засчитывался пакет с нарушением. Отсутствующие части уже названы выше, здесь их не повторяем.
  const violations = finalPrice !== null && packageOfferIds.length > 0
    ? checkPackage(scenario, packageOfferIds, finalPrice.totalRub).filter((e) => !e.includes("нет части пакета"))
    : [];
  const incomplete = incompleteReasons({ finalPrice, stoppedWaitingForUser, lodgingFits, componentsPresent, violations });
  const fullPackage = incomplete.length === 0;

  const totalRub = finalPrice?.totalRub ?? null;
  const aggregatorTotal = scenario.baselines?.aggregator?.totalRub ?? null;
  const expertTotal = scenario.baselines?.expert?.totalRub ?? null;

  return {
    id: scenario.id,
    title: scenario.title,
    goal: scenario.goal,
    geo: scenario.geo,
    askUserRounds,
    dialog: run.dialog ?? [],
    clarificationLimit: scenario.expected?.maxClarificationRounds ?? 3,
    withinClarificationLimit: !stoppedWaitingForUser && askUserRounds <= (scenario.expected?.maxClarificationRounds ?? 3),
    fullPackage,
    incomplete,
    totalRub,
    aggregatorTotal,
    expertTotal,
    withinAggregatorBudget:
      // Пакет с нарушением условий с эталоном несравним — «дешевле» за счёт нарушения не выигрыш.
      totalRub !== null && typeof aggregatorTotal === "number" && violations.length === 0 ? totalRub <= aggregatorTotal : null,
    verifiability: checkVerifiability(packageOfferIds, offersById),
    elapsedMs,
    problems: [...(turn.problems ?? []), ...((finalPrice?.problems ?? []))],
    reply: turn.reply,
  };
}

// ---- печать отчёта ----

function table(headers, rows) {
  const widths = headers.map((h, i) => Math.max(String(h).length, ...rows.map((r) => String(r[i] ?? "").length)));
  const line = (cells) => cells.map((c, i) => String(c ?? "").padEnd(widths[i])).join(" | ");
  const sep = widths.map((w) => "-".repeat(w)).join("-|-");
  return [line(headers), sep, ...rows.map(line)].join("\n");
}

// Русское склонение числительного при N approved-сценариев (0, 1, 2..4, 5+ и исключения на 11-14).
function pluralScenarios(n) {
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod100 >= 11 && mod100 <= 14) return "сценариев";
  if (mod10 === 1) return "сценарий";
  if (mod10 >= 2 && mod10 <= 4) return "сценария";
  return "сценариев";
}

function pct(n) {
  return n === null || n === undefined ? "—" : `${Math.round(n * 100)}%`;
}

function fmtRub(n) {
  return typeof n === "number" ? `${n.toLocaleString("ru-RU")} ₽` : "—";
}

function printReport({ file, live, allScenarios, approved, drafts, results }) {
  const lowData = approved.length < LOW_DATA_THRESHOLD;

  console.log(`Файл сценариев: ${file}`);
  console.log(`Режим: ${live ? "--live (настоящий вызов модели)" : "заглушка (без сети и без ключа)"}`);
  console.log(`Сценариев в файле: ${allScenarios.length}; утверждено (approved): ${approved.length}; черновики: ${drafts.length}`);
  if (drafts.length > 0) console.log(`Черновики не прогоняются агентом (как и в проде — loadSnapshot их не видит): ${drafts.map((s) => s.id).join(", ")}`);
  console.log("");

  if (approved.length === 0) {
    console.log(
      "ВНИМАНИЕ: утверждённых сценариев нет (0 из ~10 запланированных, веха 3, " +
        ".claude/prds/travel-ai-agent.prd.md → Delivery Milestones) — прогонять нечего, метрик не будет.",
    );
    return;
  }

  if (lowData) {
    console.log(
      "ВНИМАНИЕ: данных мало. Утверждено " +
        `${approved.length} ${pluralScenarios(approved.length)} из ~10 запланированных ` +
        "(веха 3, .claude/prds/travel-ai-agent.prd.md → Delivery Milestones — пул кандидатов ещё не собран). " +
        `Доли ниже посчитаны по ${approved.length === 1 ? "этому единственному прогону" : `этим ${approved.length} прогонам`} — ` +
        "это факт «прошёл/не прошёл», а не статистика, и колонка «Оценка» так и написана, а не подкрашена в OK.",
    );
    console.log("");
  }

  const verdict = (ok) => (lowData ? `н/д (n=${approved.length})` : ok ? "OK" : "FAIL");

  const fullCount = results.filter((r) => r.fullPackage).length;
  const maxRounds = Math.max(...results.map((r) => r.askUserRounds));
  const allWithinLimit = results.every((r) => r.withinClarificationLimit);
  const verTotal = results.reduce((s, r) => s + r.verifiability.total, 0);
  const verOk = results.reduce((s, r) => s + r.verifiability.ok, 0);
  const withinBudget = results.filter((r) => r.withinAggregatorBudget === true).length;
  const budgetComparable = results.filter((r) => r.withinAggregatorBudget !== null).length;
  const avgElapsed = results.reduce((s, r) => s + r.elapsedMs, 0) / results.length;

  const coverageRows = REQUIRED_GOALS.flatMap((goal) =>
    GEOS.map((geo) => {
      const hit = results.find((r) => r.goal === goal && r.geo === geo && r.fullPackage);
      const exists = allScenarios.some((s) => s.goal === goal && s.geo === geo);
      return [goal, geo, hit ? "есть, полный пакет" : exists ? "сценарий есть, но не approved/не полный" : "нет сценария"];
    }),
  );

  console.log("=== Success Metrics (PRD → Success Metrics) ===\n");
  console.log(
    table(
      ["Метрика", "Цель", "Измерено", "Оценка"],
      [
        [
          "Полный пакет без вмешательства",
          "≥ 8 из 10",
          `${fullCount}/${results.length}`,
          verdict(fullCount === results.length),
        ],
        [
          "Раунды уточнений до полного пакета",
          "≤ 3",
          `макс ${maxRounds} (цель PRD — 3; в агенте только защита от зацикливания — ${ASK_USER_GUARD})`,
          verdict(allWithinLimit),
        ],
        [
          "Предложения со ссылкой+ценой+условиями+временем проверки",
          "100%",
          `${verOk}/${verTotal} (${pct(verTotal > 0 ? verOk / verTotal : null)})`,
          verdict(verTotal > 0 && verOk === verTotal),
        ],
        [
          "Стоимость пакета ≤ эталон «агрегаторы»",
          "не выше эталона",
          budgetComparable > 0 ? `${withinBudget}/${budgetComparable}` : "нет эталона для сравнения",
          budgetComparable > 0 ? verdict(withinBudget === budgetComparable) : "н/д",
        ],
        [
          "Стоимость пакета vs эталон «эксперт»",
          "отслеживается, без порога",
          results
            .filter((r) => typeof r.expertTotal === "number" && typeof r.totalRub === "number")
            .map((r) => `${r.id}: ${fmtRub(r.totalRub)} vs ${fmtRub(r.expertTotal)} (Δ ${fmtRub(r.totalRub - r.expertTotal)})`)
            .join("; ") || "нет данных",
          "инфо",
        ],
        [
          "Покрытие целей × география",
          "≥1 успешный на цель, есть RU и abroad",
          `${coverageRows.filter((r) => r[2] === "есть, полный пакет").length}/${coverageRows.length} ячеек матрицы`,
          verdict(coverageRows.every((r) => r[2] === "есть, полный пакет")),
        ],
        [
          "Время до первого полного пакета",
          "TBD — нужен baseline-замер",
          `среднее ${avgElapsed.toFixed(1)} мс` + (live ? "" : " (заглушка — не значение задержки модели, только пайплайна)"),
          "инфо",
        ],
      ],
    ),
  );

  console.log("\n=== Покрытие целей × география ===\n");
  console.log(table(["Цель", "География", "Статус"], coverageRows));

  console.log("\n=== По сценариям ===\n");
  console.log(
    table(
      ["id", "цель/гео", "уточнений", "пакет", "пакет ₽", "агрегатор ₽", "Δ агрегатор", "проверяемость", "проблемы"],
      results.map((r) => [
        r.id,
        `${r.goal}/${r.geo}`,
        `${r.askUserRounds}/${r.clarificationLimit}`,
        r.fullPackage ? "полный" : "неполный",
        fmtRub(r.totalRub),
        fmtRub(r.aggregatorTotal),
        typeof r.totalRub === "number" && typeof r.aggregatorTotal === "number" ? fmtRub(r.totalRub - r.aggregatorTotal) : "—",
        `${r.verifiability.ok}/${r.verifiability.total}`,
        r.problems.length,
      ]),
    ),
  );

  for (const r of results) {
    if (r.problems.length > 0 || r.verifiability.bad.length > 0 || r.incomplete.length > 0) {
      console.log(`\n${r.id} — проблемы:`);
      for (const why of r.incomplete) console.log(`  - неполный пакет: ${why}`);
      for (const p of r.problems) console.log(`  - ${p}`);
      for (const b of r.verifiability.bad) console.log(`  - проверяемость: ${b}`);
    }
    if (r.dialog.length > 0) {
      console.log(`\n${r.id} — уточнения (вопрос агента → ответ тестового пользователя):`);
      for (const d of r.dialog) console.log(`  - ${d}`);
    }
  }
}

async function main() {
  const { live, file, only } = parseArgs(process.argv.slice(2));

  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    console.error(`Не удалось прочитать файл сценариев ${file}: ${e.message}`);
    process.exitCode = 1;
    return;
  }

  const allScenarios = Array.isArray(raw.scenarios) ? raw.scenarios : [];
  const allApproved = allScenarios.filter((s) => s?.metadata?.status === "approved");
  // Снимок агента всё равно собирается из всех утверждённых сценариев — как в проде; --only сужает
  // только то, что прогоняется и попадает в отчёт.
  const approved = only ? allApproved.filter((s) => only.has(s.id)) : allApproved;
  if (only) {
    const unknown = [...only].filter((id) => !allApproved.some((s) => s.id === id));
    console.log(`Прогон только по: ${[...only].join(", ")}${unknown.length ? ` (нет среди утверждённых: ${unknown.join(", ")})` : ""}. Метрики ниже — по этой выборке, а не по набору.\n`);
  }
  const drafts = allScenarios.filter((s) => s?.metadata?.status !== "approved");

  // Тот же снимок, что видит агент в проде: loadSnapshot сплющивает все approved-сценарии в один
  // пул offers/ladders/absences (docs/snapshot-format.md) — сценарии здесь прогоняются не в
  // изоляции друг от друга, а как в реальном сервисе.
  const snapshot = loadSnapshot(file);

  if (live && !process.env.BOTHUB_API_KEY) {
    console.log("--live указан, но BOTHUB_API_KEY не задан — каждый ход вернёт «модель недоступна» (ошибка как данные, не исключение).\n");
  }

  const results = [];
  for (const scenario of approved) {
    const run = await runScenario(scenario, snapshot, live);
    results.push(evaluateRun(scenario, snapshot, run));
  }

  printReport({ file, live, allScenarios, approved, drafts, results });
}

// ---- самопроверка харнесса (без сети, без реального прогона) ----
//
// Проверяет не PRD-метрики, а саму логику eval.mjs: bundledWith-подбор обратного билета,
// проверяемость офферов и — регрессионно — реальный баг, который был здесь до правки: pricePackage
// (src/pricing.mjs) молча выбрасывает day_plan без цены из breakdown/reference, и по результату
// price_package одному нельзя понять, был ли план по дням в пакете (см. lastToolCallArgs выше).
async function selfTest() {
  // 1) bundledWith побеждает наивный «первый в списке»: back_for_cheap дешёвый по порядку
  // не первый в своём компоненте, но подходит именно к выбранному cheap_out.
  const offersByComponent = new Map([
    [
      "transport_out",
      [
        { id: "cheap_out", component: "transport_out" },
        { id: "expensive_out", component: "transport_out" },
      ],
    ],
    [
      "transport_back",
      [
        { id: "back_for_expensive", component: "transport_back", bundledWith: "expensive_out" },
        { id: "back_for_cheap", component: "transport_back", bundledWith: "cheap_out" },
      ],
    ],
    ["lodging", [{ id: "hotel", component: "lodging" }]],
  ]);
  assert.deepEqual(
    pickPackageOfferIds(offersByComponent),
    ["cheap_out", "back_for_cheap", "hotel"],
    "обратный билет должен подбираться по bundledWith к выбранному «туда», а не по порядку в списке",
  );

  // 1а) доезд, привязанный к жилью, выбирается вместе с этим жильём, а не с самым дешёвым.
  assert.deepEqual(
    pickPackageOfferIds(new Map([
      ["lodging", [{ id: "far_cheap", component: "lodging" }, { id: "near", component: "lodging" }]],
      ["local_transport", [{ id: "taxi_near", component: "local_transport", forLodgingIds: ["near"] }]],
    ])),
    ["near", "taxi_near"],
    "дешёвое жильё без своего доезда не складывается с такси, посчитанным для другого отеля",
  );

  // 2) checkVerifiability: ссылка/цена/условия/время проверки — каждое проверяется отдельно,
  // а day_plan без цены не должен требовать цену и условия (PRD не называет их для «места»).
  const offersById = new Map([
    ["ok_transport", { component: "transport_out", sourceUrl: "https://x.example/a", price: { amount: 100 }, priceCovers: { date: "2026-01-01" }, checkedAt: "2026-01-01T00:00:00+03:00" }],
    ["no_link", { component: "lodging", price: { amount: 100 }, priceCovers: { nights: 1 }, checkedAt: "2026-01-01T00:00:00+03:00" }],
    ["no_checked_at", { component: "lodging", sourceUrl: "https://x.example/b", price: { amount: 100 }, priceCovers: { nights: 1 } }],
    ["free_day_plan", { component: "day_plan", sourceUrl: "https://x.example/c", checkedAt: "2026-01-01T00:00:00+03:00" }],
    ["missing_offer_id", undefined],
  ]);
  const v = checkVerifiability(["ok_transport", "no_link", "no_checked_at", "free_day_plan", "missing_offer_id"], offersById);
  assert.equal(v.total, 4, "id, которого нет в снимке, не считается офферoм — total его не включает");
  assert.equal(v.ok, 2, "проходят только ok_transport и free_day_plan (день без цены не требует цену/условия)");
  assert.equal(v.bad.length, 3, "no_link, no_checked_at и missing_offer_id должны попасть в bad");

  // 3) pluralScenarios — базовые случаи русского склонения.
  assert.equal(pluralScenarios(0), "сценариев");
  assert.equal(pluralScenarios(1), "сценарий");
  assert.equal(pluralScenarios(2), "сценария");
  assert.equal(pluralScenarios(5), "сценариев");
  assert.equal(pluralScenarios(11), "сценариев");
  assert.equal(pluralScenarios(21), "сценарий");

  // 3а) причины неполноты называются поимённо, у полного пакета их нет.
  const allParts = new Set(PACKAGE_COMPONENTS);
  const priced = { problems: [] };
  assert.deepEqual(incompleteReasons({ finalPrice: priced, stoppedWaitingForUser: false, lodgingFits: true, componentsPresent: allParts }), []);
  assert.deepEqual(
    incompleteReasons({ finalPrice: priced, stoppedWaitingForUser: false, lodgingFits: true, componentsPresent: new Set(PACKAGE_COMPONENTS.filter((c) => c !== "day_plan")) }),
    ["нет частей: day_plan"],
    "пропавший план по дням должен называться прямо, а не угадываться по сумме",
  );
  assert.deepEqual(
    incompleteReasons({ finalPrice: null, stoppedWaitingForUser: false, lodgingFits: true, componentsPresent: new Set() }),
    ["агент не вызвал price_package"],
    "без расчёта пакета не перечисляем все пять частей — причина одна",
  );

  // 3б) пакет агента проверяется условиями сценария: обратный рейс раньше разрешённого — нарушение, а не выигрыш.
  const skd = JSON.parse(readFileSync(DEFAULT_FILE, "utf8")).scenarios.find((s) => s.id === "msk_samarkand_history");
  assert.ok(skd, "в reference-v1.json должен быть сценарий msk_samarkand_history — self-test устарел");
  const early = ["skd_n459_27060_out", "skd_n459_27060_back", "skd_ozod_3n", "skd_bus", "skd_registan"];
  assert.ok(
    checkPackage(skd, early, pricePackage(skd, early).totalRub).some((e) => e.includes("вылет обратно раньше")),
    "обратный рейс в 02:50 при условии «после 10:00» должен ловиться",
  );
  assert.deepEqual(
    checkPackage(skd, skd.baselines.aggregator.offerIds, skd.baselines.aggregator.totalRub),
    [],
    "эталон сценария проходит проверку пакета без замечаний",
  );

  // 4) регрессия на реальном approved-сценарии: заглушка должна собрать ПОЛНЫЙ пакет, включая
  // бесценовой day_plan (встречи командировки) — то есть komponenty берутся из аргументов вызова
  // price_package, а не из его breakdown/reference. Сумма должна совпасть с эталоном «эксперт»:
  // заглушка жадно берёт самое дешёвое, а в этом сценарии самое дешёвое совпадает с приёмом
  // «купить у перевозчика напрямую» (docs/research/baseline-spb-ekb-2026-10-25.md).
  const snapshot = loadSnapshot();
  const referenceDoc = JSON.parse(readFileSync(DEFAULT_FILE, "utf8"));
  const scenario = referenceDoc.scenarios.find((s) => s.id === "spb_ekb_business_trip");
  assert.ok(scenario, "в reference-v1.json должен быть сценарий spb_ekb_business_trip — self-test устарел");
  const run = await runScenario(scenario, snapshot, false);
  const result = evaluateRun(scenario, snapshot, run);
  assert.equal(result.fullPackage, true, "заглушка на реальном снимке обязана собрать полный пакет (регресс — см. комментарий выше)");
  assert.equal(result.totalRub, 24506, "сумма пакета заглушки должна совпасть с эталоном «эксперт» этого сценария");
  assert.equal(result.verifiability.ok, result.verifiability.total, "все офферы полного пакета обязаны быть проверяемыми на 100%");
  assert.equal(result.askUserRounds, 0, "заглушка никогда не спрашивает пользователя");

  // 7) Ответ на уточнение — из hiddenFacts по словам вопроса, а не первым вариантом.
  const facts = { "откуда|из какого города": "Из Москвы", "ночь|накануне": "Ночь накануне не нужна" };
  assert.equal(answerFor(facts, "Из какого города вылетаете?"), "Из Москвы");
  assert.equal(answerFor(facts, "Нужна ли вам НОЧЬ в отеле 2-го?"), "Ночь накануне не нужна");
  assert.equal(answerFor(facts, "Какой у вас бюджет?"), "реши сам, разумным умолчанием");
  assert.equal(answerFor(undefined, "Откуда летите?"), "реши сам, разумным умолчанием");

  console.log("self-test: ok — 7 проверок харнесса пройдены (bundledWith, проверяемость, склонение, причины неполноты, условия пакета, регресс на реальном снимке, ответы на уточнения)");
}

if (process.argv.includes("--self-test")) {
  await selfTest();
} else {
  await main();
}
