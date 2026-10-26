// Путь до оформления на рабочем агенте (веха 11, метрики ТЗ Д3): тот же runTurn, инструменты задач и живые источники,
// что у сервера. Тестовый пользователь отвечает на уточнения из hiddenFacts, после первой рекомендации просит оформить
// самый дешёвый вариант и называет путешественников. Эталоны reference-v1 сюда не идут: их даты уже прошли.
//
//   node --env-file=.env scenarios/journey.mjs                 — все запросы набора режима: демо — unseen-sochi-v1.json,
//                                                                DATA_MODE=live — unseen-v1.json
//   node --env-file=.env scenarios/journey.mjs --set unseen-v1.json — набор явно
//   node --env-file=.env scenarios/journey.mjs --only id1,id2  — только перечисленные
//   node scenarios/journey.mjs --self-test                     — проверка тестового пользователя без сети
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { runTurn, TASK_PROMPT, TASK_TOOLS } from "../src/agent.mjs";
import { DATA_MODE } from "../src/trips.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const MAX_TURNS = 8;
const BOOK = "Оформи самый дешёвый вариант";
const ORDER = /Заказ OZ-[A-Z2-9]{6}/;
const PEOPLE = ["Иван Петров, 12.03.1990", "Анна Петрова, 01.07.1992", "Мария Петрова, 05.05.2019", "Олег Петров, 20.10.1960"];

/**
 * Что тестовый пользователь скажет дальше. Чистая функция — её и проверяет --self-test.
 * Возвращает { text, kind }: kind — "book" (просит оформить), "people" (имена), "answer" (уточнение).
 */
export function nextUserMessage({ reply = "", question = null, recommended = false }, hiddenFacts = {}) {
  const asked = question?.text ?? reply;
  if (/(^|[^а-яё])им(я|ена)([^а-яё]|$)|дат\S* рождения/i.test(asked)) {
    const n = Number(asked.match(/из (\d+) путешеств/)?.[1] ?? 1);
    return { kind: "people", text: PEOPLE.slice(0, n).join("; ") };
  }
  // Вопрос агента не про оформление («нужна ли ночь накануне?») — сначала ответ, иначе оформится недособранный пакет.
  if (recommended && (!question || /оформ/i.test(question.text ?? ""))) return { kind: "book", text: BOOK };
  // Ответ на уточнение: последний абзац ответа — сам вопрос, по нему и ищем; не нашли — «реши сам», а не первый вариант.
  const hit = Object.entries(hiddenFacts).find(([words]) => new RegExp(words, "i").test(asked.split("\n\n").at(-1) ?? asked));
  return { kind: "answer", text: hit ? hit[1] : "Реши сам, разумным умолчанием" };
}

async function runQuery(q) {
  const sessionId = `journey:${q.id}:${Date.now()}`;
  const started = Date.now();
  let history = [];
  let text = q.message;
  const run = { id: q.id, turns: 0, clarifications: 0, firstRecommendationMs: null, booking: false, booked: false, connectionErrors: 0, usd: 0, problems: [], last: "" };
  for (let turn = 1; turn <= MAX_TURNS; turn += 1) {
    const r = await runTurn({ userText: text, history, tools: TASK_TOOLS, systemPrompt: TASK_PROMPT, sessionId });
    history = r.history;
    run.turns = turn;
    run.usd += r.cost?.usd ?? 0;
    run.problems.push(...(r.problems ?? []));
    run.last = r.reply;
    run.connectionErrors += (r.events ?? []).filter((e) => e.type === "tool" && e.name === "book_trip" && /ошибки в состыковках/.test(e.summary ?? "")).length;
    if (ORDER.test(r.reply)) {
      run.booked = true;
      break;
    }
    // Первая рекомендация — пакет или подбор направлений с ценами (PRD: «до первого направления или пакета»).
    const directions = (r.events ?? []).some((e) => e.type === "tool" && e.name === "suggest_destinations" && e.status === "ok");
    if ((r.package || directions) && run.firstRecommendationMs === null) run.firstRecommendationMs = Date.now() - started;
    const recommended = Boolean(r.package) || run.booking;
    if (r.package) run.booking = true;
    const next = nextUserMessage({ reply: r.reply, question: r.question, recommended }, q.hiddenFacts);
    if (next.kind === "answer") run.clarifications += 1;
    text = next.text;
  }
  return run;
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? null : s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const sec = (ms) => (ms === null ? "—" : `${Math.round(ms / 1000)} с`);

async function main() {
  // Набор — под режим данных: демо-база знает только Большой Сочи, живые источники — любые города.
  const setIdx = process.argv.indexOf("--set");
  const file = setIdx >= 0 ? process.argv[setIdx + 1] : DATA_MODE === "live" ? "unseen-v1.json" : "unseen-sochi-v1.json";
  const set = JSON.parse(readFileSync(join(here, file), "utf8"));
  console.log(`набор ${file}, режим данных ${DATA_MODE}`);
  const onlyIdx = process.argv.indexOf("--only");
  const only = onlyIdx >= 0 ? new Set(process.argv[onlyIdx + 1].split(",")) : null;
  const queries = set.queries.filter((q) => !only || only.has(q.id));
  if (!process.env.BOTHUB_API_KEY) console.log("Нет BOTHUB_API_KEY — каждый ход вернёт «модель недоступна». Запуск: node --env-file=.env scenarios/journey.mjs\n");
  const runs = [];
  for (const q of queries) {
    console.log(`… ${q.id}`);
    runs.push(await runQuery(q));
  }
  console.log("\n| Запрос | Оформлено | До первой рекомендации | Уточнений | Ошибок состыковок | Ходов | $ |");
  console.log("|---|---|---|---|---|---|---|");
  for (const r of runs) {
    console.log(`| ${r.id} | ${r.booked ? "да" : "нет"} | ${sec(r.firstRecommendationMs)} | ${r.clarifications} | ${r.connectionErrors} | ${r.turns} | ${r.usd.toFixed(4)} |`);
  }
  const recs = runs.map((r) => r.firstRecommendationMs).filter((x) => x !== null);
  console.log(`\nМетрики ТЗ (набор ${set.writtenAt}, ${runs.length} запросов):`);
  console.log(`- доведено до оформления: ${runs.filter((r) => r.booked).length} из ${runs.length}`);
  console.log(`- время до первой рекомендации: медиана ${sec(median(recs))}, без рекомендации — ${runs.length - recs.length}`);
  console.log(`- ошибок в состыковках при оформлении: ${runs.reduce((s, r) => s + r.connectionErrors, 0)}`);
  console.log(`- уточнений за разговор: в среднем ${(runs.reduce((s, r) => s + r.clarifications, 0) / Math.max(runs.length, 1)).toFixed(1)}`);
  for (const r of runs.filter((x) => !x.booked)) console.log(`\n${r.id} — не оформлено. Последний ответ агента:\n${r.last.slice(0, 600)}${r.problems.length ? `\nСбои: ${[...new Set(r.problems)].join("; ")}` : ""}`);
}

function selfTest() {
  const facts = { "когда|дат": "С 2 по 7 января" };
  assert.deepEqual(nextUserMessage({ reply: "Когда едем?" }, facts), { kind: "answer", text: "С 2 по 7 января" });
  assert.equal(nextUserMessage({ reply: "Откуда летите?" }, facts).text, "Реши сам, разумным умолчанием", "неизвестный вопрос — не первый вариант");
  assert.equal(nextUserMessage({ reply: "Варианты…", recommended: true }, facts).kind, "book");
  assert.equal(nextUserMessage({ question: { text: "Нужна ли ночь накануне?", options: ["Да", "Нет"] }, recommended: true }, facts).kind, "answer", "сначала вопрос агента");
  assert.equal(nextUserMessage({ question: { text: "Какой вариант оформить?", options: ["Дешёвый"] }, recommended: true }, facts).kind, "book");
  const people = nextUserMessage({ question: { text: "Назовите имя и дату рождения каждого из 2 путешественников" }, recommended: true }, facts);
  assert.deepEqual(people, { kind: "people", text: "Иван Петров, 12.03.1990; Анна Петрова, 01.07.1992" });
  assert.equal(nextUserMessage({ reply: "Как зовут путешественника? Нужно имя.", recommended: true }).kind, "people");
  assert.equal(nextUserMessage({ reply: "Знаменитый кремль рядом", recommended: true }).kind, "book", "«знаменитый» — не «имя»");
  // Вопрос — последний абзац: слова из блока вариантов («дата выезда») не должны сойти за вопрос о датах.
  assert.equal(nextUserMessage({ reply: "Туда: дата выезда 02.01\n\nКуда едем?" }, facts).text, "Реши сам, разумным умолчанием");
  console.log("journey self-test: ok");
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
