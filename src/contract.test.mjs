#!/usr/bin/env node
// Проверка контракта бэкенда (docs/backend-contract.md) против реального кода.
// Две независимые части — см. документ, раздел «Как это проверяется»:
//   1. Форма событий runTurn (src/agent.mjs) — без сети, поддельный chat.
//      Этот кусок границы уже существует в коде, проверка настоящая.
//   2. HTTP-слой (src/server.mjs) — сервера пока нет на диске (2026-10-25),
//      поэтому часть честно сообщает об этом (SKIP) и не падает: по правилу
//      проекта «ошибка — данные, а не исключение» отсутствие ещё не написанного
//      файла — это не ошибка теста, это факт текущего состояния проекта.
//   node src/contract.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runTurn } from "./agent.mjs";

const here = dirname(fileURLToPath(import.meta.url));


// ---- часть 1: форма событий против таблицы из docs/backend-contract.md ----

// Ровно эти пять типов и ровно эти поля документированы как контракт (раздел
// «Типы событий»). Лишние необъявленные поля не запрещаем молча падать — это
// было бы совместимой добавкой по правилу «Порядок изменения контракта», а не
// нарушением, — но каждое ОБЯЗАТЕЛЬНОЕ поле обязано быть нужного типа.
const EVENT_CHECKS = {
  usage: (e) => {
    assert.equal(typeof e.round, "number", "usage.round должен быть числом");
    assert.ok(e.usage && typeof e.usage === "object", "usage.usage должен быть объектом шлюза");
    assert.equal(typeof e.totalUsd, "number", "usage.totalUsd должен быть числом");
  },
  progress: (e) => {
    assert.equal(typeof e.message, "string", "progress.message должен быть строкой");
  },
  delta: (e) => {
    assert.equal(typeof e.text, "string", "delta.text должен быть строкой");
  },
  tool: (e) => {
    assert.equal(typeof e.name, "string", "tool.name должен быть строкой");
    assert.ok(
      ["ok", "warning", "error"].includes(e.status),
      `tool.status должен быть ok|warning|error, получено: ${e.status}`,
    );
    assert.equal(typeof e.summary, "string", "tool.summary должен быть строкой");
  },
  done: (e) => {
    assert.equal(typeof e.reply, "string", "done.reply должен быть строкой");
    assert.ok(e.reply.length > 0, "done.reply не должен быть пустым — канал печатает его как ответ");
    if (e.package !== undefined) {
      assert.ok(Array.isArray(e.package.breakdown), "done.package.breakdown должен быть списком");
      assert.equal(typeof e.package.totalRub, "number", "done.package.totalRub должен быть числом");
    }
    if (e.question !== undefined) {
      assert.equal(typeof e.question.text, "string", "done.question.text должен быть строкой");
      assert.ok(Array.isArray(e.question.options) && e.question.options.length >= 2, "done.question.options — 2+ строк");
    }
  },
};

function assertContractEvent(e) {
  assert.ok(e && typeof e === "object", "событие должно быть объектом");
  assert.equal(typeof e.type, "string", "у события должен быть строковый type");
  const check = EVENT_CHECKS[e.type];
  assert.ok(check, `тип события не описан в контракте: ${e.type}`);
  check(e);
  // SSE отдаёт JSON — событие обязано пережить сериализацию без потери полей контракта.
  const roundtrip = JSON.parse(JSON.stringify(e));
  assert.equal(roundtrip.type, e.type, "type должен сохраняться при JSON-сериализации кадра SSE");
}

// Минимальный снимок — часть 1 проверяет только форму событий runTurn, а не
// его бизнес-логику подбора (это забота src/agent.test.mjs, читать который
// сюда незачем — самопроверка обязана оставаться независимой от чужих тестов).
const emptySnapshot = { offers: [], absences: [], priceLadder: [] };

await test("обычный путь: progress → tool → progress → delta* → done, склейка delta = reply", async () => {
  const steps = [
    {
      toolCalls: [{ name: "search_offers", args: { component: "lodging" } }],
      deltas: [{ type: "reasoning", text: "Ищу жильё в снимке" }],
    },
    { content: "Ничего не нашлось.", deltas: [{ type: "content", text: "Ничего " }, { type: "content", text: "не нашлось." }] },
  ];
  let call = 0;
  const chat = async ({ onDelta }) => {
    const step = steps[call];
    call += 1;
    for (const d of step.deltas ?? []) onDelta(d);
    if (step.toolCalls) {
      return {
        role: "assistant",
        content: null,
        tool_calls: step.toolCalls.map((tc, i) => ({
          id: `call_${i}`,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) },
        })),
      };
    }
    return { role: "assistant", content: step.content };
  };

  const events = [];
  const result = await runTurn({ userText: "Хочу в Ханчжоу", snapshot: emptySnapshot, chat, onEvent: (e) => events.push(e) });

  assert.ok(events.length > 0, "ход должен произвести хотя бы одно событие");
  events.forEach(assertContractEvent);

  const last = events[events.length - 1];
  assert.equal(last.type, "done", "последнее событие хода обязано быть done");
  assert.equal(events.filter((e) => e.type === "done").length, 1, "done должен быть ровно один за ход");
  assert.equal(events.filter((e) => e.type === "tool").length, 1, "в этом сценарии ровно один вызов инструмента");

  const deltaText = events.filter((e) => e.type === "delta").map((e) => e.text).join("");
  assert.equal(deltaText, last.reply, "на обычном пути склейка delta обязана побайтово совпасть с done.reply");
  assert.equal(result.reply, last.reply, "POST /message вернёт то же значение, что несёт последний done");
});

await test("путь ask_user: без tool_calls-инструментов подбора, done.reply непустой, delta может отсутствовать", async () => {
  const chat = async () => ({
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "call_0",
        type: "function",
        function: {
          name: "ask_user",
          arguments: JSON.stringify({ question: "Какой бюджет?", options: ["до 20 000 ₽", "до 30 000 ₽"] }),
        },
      },
    ],
  });

  const events = [];
  await runTurn({ userText: "Подбери поездку", snapshot: emptySnapshot, chat, onEvent: (e) => events.push(e) });

  events.forEach(assertContractEvent);
  assert.equal(events.filter((e) => e.type === "delta").length, 0, "путь ask_user не формулирует ответ моделью — delta не бывает");
  const last = events[events.length - 1];
  assert.equal(last.type, "done");
  assert.ok(last.reply.length > 0, "даже без delta done.reply обязан быть непустым");
  assert.deepEqual(last.question, { text: "Какой бюджет?", options: ["до 20 000 ₽", "до 30 000 ₽"] }, "done.question — вопрос с вариантами для каналов с кнопками");
});

await test("путь отказа модели: chat бросает исключение — runTurn не бросает, а отдаёт done как данные", async () => {
  const chat = async () => {
    throw new Error("шлюз недоступен (проверка контракта, не настоящая сеть)");
  };

  const events = [];
  await assert.doesNotReject(
    () => runTurn({ userText: "Привет", snapshot: emptySnapshot, chat, onEvent: (e) => events.push(e) }),
    "ошибка агента обязана прийти как событие done, а не как отклонённый промис — таково правило проекта",
  );

  events.forEach(assertContractEvent);
  assert.equal(events.length, 2, "ожидается: progress хода 1, затем done");
  assert.equal(events[events.length - 1].type, "done");
  assert.ok(events[events.length - 1].reply.length > 0);
});

await test("путь исчерпанного лимита ходов: maxRounds=1 и модель всё время зовёт инструмент — done всё равно приходит", async () => {
  const chat = async () => ({
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "call_0",
        type: "function",
        function: { name: "search_offers", arguments: "{}" },
      },
    ],
  });

  const events = [];
  await runTurn({ userText: "Ищи дальше", snapshot: emptySnapshot, chat, maxRounds: 1, onEvent: (e) => events.push(e) });

  events.forEach(assertContractEvent);
  const last = events[events.length - 1];
  assert.equal(last.type, "done", "предохранитель maxRounds обязан завершиться событием done, не тишиной и не исключением");
  assert.ok(last.reply.length > 0);
});

// Читает поток SSE до первой содержательной строки `data:`, пропуская комментарии-преамбулы
// вроде ":ok" и heartbeat ":ping" (docs/backend-contract.md → «Успех — 200, поток»: это не
// событие контракта, а поддержание соединения живым, наивный построчный разбор обязан их пропускать).
async function readFirstSseEvent(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) return null;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      for (const line of block.split("\n")) {
        if (line.startsWith("data:")) return JSON.parse(line.slice(5).trim());
      }
    }
  }
}

// ---- часть 2: HTTP-слой — только если src/server.mjs уже существует ----

const serverPath = join(here, "server.mjs");
if (!existsSync(serverPath)) {
  console.log(
    "SKIP: src/server.mjs ещё не существует — HTTP-часть контракта (POST /message, GET /stream) " +
      "не проверена. См. docs/backend-contract.md → «Как это проверяется». Это ожидаемое состояние " +
      "проекта на 2026-10-25, не провал проверки.",
  );
} else {
  // Самопроверка не должна писать в настоящий файл сессий рядом с приложением — server.mjs
  // читает эту переменную один раз при импорте (docs/backend-contract.md → «Как это проверяется»).
  process.env.SESSIONS_DB_FILE = ":memory:";

  await test("src/server.mjs экспортирует createApp({ runTurn }) по контракту тестируемости", async () => {
    const mod = await import("./server.mjs");
    assert.equal(
      typeof mod.createApp,
      "function",
      "docs/backend-contract.md → «Как это проверяется» требует export function createApp({ runTurn })",
    );

    const fakeRunTurn = async ({ userText, history, onEvent }) => {
      onEvent({ type: "progress", message: "тест" });
      onEvent({ type: "done", reply: "фейковый ответ" });
      return { reply: "фейковый ответ", history: [...history, { role: "user", content: userText }], problems: [] };
    };

    const app = mod.createApp({ runTurn: fakeRunTurn });
    assert.ok(!app.listening, "createApp не должен сам вызывать listen() — это дело теста/вызывающего кода");

    await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
    const { port } = app.address();
    const base = `http://127.0.0.1:${port}`;
    // Чат — только после входа (docs/backend-contract.md → «Вход»): одна регистрация на обе копии сервера — база общая.
    const reg = await fetch(`${base}/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ login: `contract${Date.now()}`, password: "пароль-для-теста" }) });
    assert.equal(reg.status, 201);
    const Cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0];

    try {
      // ---- POST /message: успех, тело несёт ровно reply (не problems/history/events) ----
      const anon = await fetch(`${base}/message`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: "contract-test", text: "привет" }) });
      assert.equal(anon.status, 401, "без входа — 401");
      assert.equal((await anon.json()).error?.code, "unauthorized");

      const okRes = await fetch(`${base}/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie },
        body: JSON.stringify({ sessionId: "contract-test", text: "привет" }),
      });
      assert.equal(okRes.status, 200);
      const okBody = await okRes.json();
      assert.ok(Object.keys(okBody).every((k) => ["reply", "package", "question"].includes(k)), `успешный ответ несёт только reply/package/question — канал не должен видеть problems/history, получено: ${Object.keys(okBody)}`);
      assert.equal(okBody.reply, "фейковый ответ");
      assert.match(okRes.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/, "страницу нельзя встроить во фрейм");

      // ---- вход: логин не того вида — 401 сразу; неверный пароль — 401; верный — кука ----
      const login = (l, p) => fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ login: l, password: p }) });
      assert.equal((await login("x".repeat(100_000), "пароль-для-теста")).status, 401, "длинный логин отвергается до счётчика");
      const regLogin = (await (await fetch(`${base}/auth/me`, { headers: { Cookie } })).json()).login;
      assert.equal((await login(regLogin, "не-тот-пароль")).status, 401);
      const good = await login(regLogin, "пароль-для-теста");
      assert.equal(good.status, 200);
      assert.match(good.headers.get("set-cookie") ?? "", /^oz_session=[0-9a-f]{64};/);

      // ---- POST /message: невалидный запрос ----
      const badRes = await fetch(`${base}/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie },
        body: JSON.stringify({ sessionId: "", text: "привет" }),
      });
      assert.equal(badRes.status, 400);
      const badBody = await badRes.json();
      assert.equal(badBody.error?.code, "invalid_request");
      assert.equal(typeof badBody.error?.message, "string");

      // ---- GET /stream: невалидный запрос ----
      const badStream = await fetch(`${base}/stream`);
      assert.equal(badStream.status, 400);
      assert.equal((await badStream.json()).error?.code, "invalid_request");

      // ---- GET /stream: успех — заголовки и хотя бы одно контрактное событие ----
      const controller = new AbortController();
      const streamRes = await fetch(`${base}/stream?sessionId=contract-test-2`, { signal: controller.signal, headers: { Cookie } });
      assert.equal(streamRes.status, 200);
      assert.match(streamRes.headers.get("content-type") ?? "", /text\/event-stream/);

      const firstEventPromise = readFirstSseEvent(streamRes.body);
      await fetch(`${base}/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie },
        body: JSON.stringify({ sessionId: "contract-test-2", text: "привет" }),
      });

      const firstEvent = await firstEventPromise;
      assert.ok(firstEvent, "поток обязан отдать хотя бы одно событие после POST /message на ту же sessionId");
      assertContractEvent(firstEvent);
      controller.abort();
    } finally {
      app.closeAllConnections(); // иначе keep-alive сокеты fetch держат процесс несколько секунд
      await new Promise((resolve) => app.close(resolve));
    }

    // ---- POST /message: конфликт (409), когда ход на ту же sessionId ещё выполняется ----
    // Без гонки по времени: второй запрос отправляется, только когда первый уже точно вошёл
    // в runTurn (сигнал entered), и отпускается явным releaseFirst — не таймером наугад.
    let releaseFirst;
    let resolveEntered;
    const entered = new Promise((resolve) => {
      resolveEntered = resolve;
    });
    const gatedRunTurn = async () => {
      resolveEntered();
      await new Promise((resolve) => {
        releaseFirst = resolve;
      });
      return { reply: "готово", history: [], problems: [] };
    };

    const gatedApp = mod.createApp({ runTurn: gatedRunTurn });
    await new Promise((resolve) => gatedApp.listen(0, "127.0.0.1", resolve));
    const gatedBase = `http://127.0.0.1:${gatedApp.address().port}`;

    try {
      const firstCall = fetch(`${gatedBase}/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie },
        body: JSON.stringify({ sessionId: "busy-session", text: "1" }),
      });
      await entered;

      const secondRes = await fetch(`${gatedBase}/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie },
        body: JSON.stringify({ sessionId: "busy-session", text: "2" }),
      });
      assert.equal(secondRes.status, 409, "второй POST /message на занятую sessionId обязан получить 409");
      assert.equal((await secondRes.json()).error?.code, "turn_in_progress");

      releaseFirst();
      const firstRes = await firstCall;
      assert.equal(firstRes.status, 200, "после освобождения первый ход обязан благополучно завершиться");
    } finally {
      gatedApp.closeAllConnections();
      await new Promise((resolve) => gatedApp.close(resolve));
    }
  });
}

