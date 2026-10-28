#!/usr/bin/env node
// Самопроверка src/server.mjs — на node:test, без обращения к настоящей модели.
//
// Разделение с src/contract.test.mjs (он уже есть и проверяет форму контракта docs/backend-contract.md:
// createApp({runTurn}), формы {reply}/{error:{code,message}}, 409 через gated runTurn) — этому файлу
// оставлено то, что contract.test.mjs сознательно не проверяет:
//   - отдача статики (createApp вообще не трогает runTurn — незачем подделывать модель);
//   - подчистка протухших сессий при старте (cleanupStaleSessions зовётся только в ветке
//     "это входная точка процесса", т.е. недостижима через одно только createApp());
//   - сохранение сессии в SQLite МЕЖДУ ПЕРЕЗАПУСКАМИ процесса (:memory: у contract.test.mjs
//     специально не переживает рестарт — там это и не нужно, а здесь это и есть предмет проверки).
// Приём сообщения и поток событий тоже проверяются — легковесно, через тот же официальный
// шов тестируемости createApp({runTurn}), без реального похода к bothub.
//
// Для двух пунктов, которые проверяются только настоящим перезапуском процесса (подчистка при
// старте, персистентность между рестартами), сервер поднимается как ОТДЕЛЬНЫЙ процесс
// (node src/server.mjs) с SESSIONS_DB_FILE=<временный файл> и БЕЗ ключа модели: пустой
// BOTHUB_API_KEY гарантирует, что chat() в agent.mjs бросит исключение ДО любого fetch —
// runTurn по правилу проекта отдаёт это как данные (не бросает), так что процессы работают
// полностью офлайн и детерминированно, а история всё равно растёт и проверяет персистентность.
//   node src/server.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const SERVER_PATH = join(here, "server.mjs");

// server.mjs читает SESSIONS_DB_FILE один раз при импорте — задаём ДО импорта, как и
// src/contract.test.mjs, чтобы самопроверка не писала в настоящий data/sessions.db приложения.
process.env.SESSIONS_DB_FILE = ":memory:";
process.env.TELEGRAM_API_KEY = "токен-бота-для-теста"; // ключ бота сервер считает при импорте
const { checkWatches, createApp, processMessage, tripStore } = await import("./server.mjs");
const { botKey } = await import("./auth.mjs");


// Чат — только после входа (решение автора 2026-10-26): тесты входят один раз и шлют куку.
let cookie = "";
function postJson(base, path, payload, headers = {}) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: JSON.stringify(payload),
  });
}
async function registerAs(login) {
  const res = await fetch(`${base}/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ login, password: "пароль-для-теста" }) });
  return { res, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] };
}

// ==== часть 1: приём сообщения, поток событий, статика — createApp({runTurn}) в этом же процессе ====

// Настоящую модель не зовём совсем: подделка возвращает эхо и попутно записывает, с какой
// историей её позвали — так проверяется, что вторая история дошла до SQLite (:memory:) и обратно,
// не поднимая при этом отдельный процесс (это не про рестарт, а про приём сообщения как таковой).
const runTurnCalls = [];
async function fakeRunTurn({ userText, history = [], onEvent }) {
  runTurnCalls.push({ userText, history });
  onEvent({ type: "progress", message: "тестовый прогресс" });
  // Тип события не из документированного списка — сервер обязан транслировать его как есть
  // (см. отчёт автора: "события... как есть... сервер их не фильтрует").
  onEvent({ type: "недокументированный_маркер", note: "должен дойти до клиента дословно" });
  const reply = `Эхо: ${userText}`;
  onEvent({ type: "done", reply });
  return {
    reply,
    history: [...history, { role: "user", content: userText }, { role: "assistant", content: reply }],
    problems: [],
  };
}

const app = createApp({ runTurn: fakeRunTurn });
await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${app.address().port}`;
cookie = (await registerAs(`tester${Date.now()}`)).cookie;

await test("POST /message — приём сообщения: reply от подделки модели, история копится в SQLite между запросами", async () => {
  const sid = `msg-${randomUUID()}`;

  const res1 = await postJson(base, "/message", { sessionId: sid, text: "первое сообщение" });
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.reply, "Эхо: первое сообщение");

  const res2 = await postJson(base, "/message", { sessionId: sid, text: "второе сообщение" });
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.reply, "Эхо: второе сообщение");

  const callsForSession = runTurnCalls.filter((c) => c.userText === "второе сообщение");
  assert.equal(callsForSession.length, 1);
  // Если бы loadSession/saveSession не работали, второй вызов получил бы пустую историю
  assert.equal(callsForSession[0].history.length, 2, "второй вызов должен увидеть user+assistant первого хода");
  assert.equal(callsForSession[0].history[0].content, "первое сообщение");
});

await test("POST /message — кириллица, разрезанная TCP-чанками посреди символа, доходит целой", async () => {
  // fetch не даёт управлять чанками — пишем в сокет руками, разрывая тело внутри 2-байтовой буквы.
  const { connect } = await import("node:net");
  const sid = `utf8-${randomUUID()}`;
  const text = "Хочу в Екатеринбург на выходные";
  const body = Buffer.from(JSON.stringify({ sessionId: sid, text }));
  const cut = body.indexOf(Buffer.from("Екатеринбург")) + 3; // внутри «Е» или «к» — посреди символа
  const port = app.address().port;
  const raw = await new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1", () => {
      sock.write(`POST /message HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nCookie: ${cookie}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`);
      sock.write(body.subarray(0, cut));
      setTimeout(() => sock.write(body.subarray(cut)), 30);
    });
    let data = "";
    sock.on("data", (c) => (data += c));
    sock.on("end", () => resolve(data));
    sock.on("error", reject);
  });
  // ответ chunked — JSON вырезаем по скобкам, а не по заголовкам
  assert.equal(JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)).reply, `Эхо: ${text}`);
});

await test("POST /message — без sessionId это 400, а не падение", async () => {
  const res = await postJson(base, "/message", { text: "привет" });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error?.code, "invalid_request");
});

await test("GET /stream — события хода доходят как есть (включая недокументированный тип) и совпадают с ответом POST; обрыв клиентом не роняет сервер", async () => {
  const sid = `sse-${randomUUID()}`;
  const controller = new AbortController();
  const streamRes = await fetch(`${base}/stream?sessionId=${sid}`, { signal: controller.signal, headers: { Cookie: cookie } });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get("content-type") ?? "", /text\/event-stream/);

  const reader = streamRes.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const events = [];
  const untilDone = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf("\n\n")) >= 0) {
        const raw = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        for (const line of raw.split("\n")) {
          if (line.startsWith("data:")) events.push(JSON.parse(line.slice(5).trim()));
        }
      }
      if (events.some((e) => e.type === "done")) return;
    }
  })();

  const postPromise = postJson(base, "/message", { sessionId: sid, text: "расскажи о туре" });

  // Таймер без unref держал бы процесс теста 5 с после последней проверки.
  const guard = setTimeout(() => controller.abort(new Error("SSE: не дождались done за 5с")), 5000).unref();
  await untilDone;
  clearTimeout(guard);
  controller.abort(); // клиент сам обрывает поток

  const postBody = await (await postPromise).json();
  assert.ok(events.some((e) => e.type === "progress"));
  assert.ok(
    events.some((e) => e.type === "недокументированный_маркер" && e.note === "должен дойти до клиента дословно"),
    "сервер не должен фильтровать неизвестные типы событий",
  );
  assert.equal(events.find((e) => e.type === "done")?.reply, postBody.reply);

  // Сервер пережил обрыв клиентом — новый запрос всё ещё обслуживается штатно
  const after = await postJson(base, "/message", { sessionId: sid, text: "ещё вопрос" });
  assert.equal(after.status, 200);
});

await test("POST /message — тело больше MAX_BODY_BYTES: чистый 413, а не обрыв соединения", async () => {
  // Регрессия на баг из отчёта: req.destroy() внутри readBody рвал общий с res сокет раньше,
  // чем sendJson успевал отдать 413 — клиент получал "fetch failed" вместо контрактного тела
  // { error: { code: "payload_too_large" } } (docs/backend-contract.md, строка про 413).
  const sid = `big-${randomUUID()}`;
  const res = await postJson(base, "/message", { sessionId: sid, text: "a".repeat(300_000) });
  assert.equal(res.status, 413);
  const body = await res.json();
  assert.equal(body.error?.code, "payload_too_large");

  // Сервер и это же соединение(-пул) пережили обрыв — следующий обычный запрос отрабатывает штатно
  const after = await postJson(base, "/message", { sessionId: sid, text: "обычное сообщение" });
  assert.equal(after.status, 200);
});

await test("вход: без куки — 401; регистрация, вход, выход; чужой Origin и не-JSON — отказ; чужой аккаунт не видит разговор", async () => {
  const anon = await fetch(`${base}/message`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: "s", text: "привет" }) });
  assert.equal(anon.status, 401);
  assert.equal((await fetch(`${base}/stream?sessionId=s`)).status, 401);

  const login = `user${Date.now()}`;
  const reg = await registerAs(login);
  assert.equal(reg.res.status, 201);
  assert.match(reg.res.headers.get("set-cookie") ?? "", /HttpOnly; SameSite=Strict/);
  assert.equal((await registerAs(login)).res.status, 409, "логин занят");
  const me = await fetch(`${base}/auth/me`, { headers: { Cookie: reg.cookie } });
  assert.deepEqual(await me.json(), { login });
  const bad = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ login, password: "неверный-пароль" }) });
  assert.equal(bad.status, 401);
  const good = await fetch(`${base}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ login, password: "пароль-для-теста" }) });
  assert.equal(good.status, 200);

  const cross = await postJson(base, "/message", { sessionId: "s", text: "привет" }, { Origin: "https://evil.example" });
  assert.equal(cross.status, 403, "запрос с чужого сайта");
  const plain = await fetch(`${base}/message`, { method: "POST", headers: { "Content-Type": "text/plain", Cookie: cookie }, body: JSON.stringify({ sessionId: "s", text: "привет" }) });
  assert.equal(plain.status, 415);

  // Один и тот же sessionId у двух аккаунтов — два разных разговора.
  const shared = `shared-${randomUUID()}`;
  await postJson(base, "/message", { sessionId: shared, text: "секрет первого" });
  await postJson(base, "/message", { sessionId: shared, text: "второй пишет" }, { Cookie: reg.cookie });
  const second = runTurnCalls.find((c) => c.userText === "второй пишет");
  assert.equal(second.history.length, 0, "чужая история не видна");

  await fetch(`${base}/auth/logout`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: reg.cookie }, body: "{}" });
  assert.equal((await fetch(`${base}/auth/me`, { headers: { Cookie: reg.cookie } })).status, 401, "после выхода кука не действует");
});

await test("бот входит ключом от токена: аккаунт — хэш пользователя Telegram; чужой ключ или голый id — 401", async () => {
  const key = botKey("токен-бота-для-теста");
  const tg = "tg-" + "a".repeat(32);
  const ok = await fetch(`${base}/message`, { method: "POST", headers: { "Content-Type": "application/json", "X-Bot-Key": key }, body: JSON.stringify({ sessionId: "tg:1", text: "привет", userId: tg }) });
  assert.equal(ok.status, 200);
  const wrongKey = await fetch(`${base}/message`, { method: "POST", headers: { "Content-Type": "application/json", "X-Bot-Key": "0".repeat(64) }, body: JSON.stringify({ sessionId: "tg:1", text: "привет", userId: tg }) });
  assert.equal(wrongKey.status, 401);
  const bareId = await fetch(`${base}/message`, { method: "POST", headers: { "Content-Type": "application/json", "X-Bot-Key": key }, body: JSON.stringify({ sessionId: "tg:1", text: "привет", userId: "12345" }) });
  assert.equal(bareId.status, 401, "голый id Telegram — не аккаунт");
});

await test("статика: GET / отдаёт web/index.html", async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  assert.ok((await res.text()).length > 0);
});

await test("GET /health — 200 и {status: ok} без входа: по нему Docker проверяет готовность", async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok", mode: "demo" });
});

await test("статика: несуществующий файл — 404, не падение сервера", async () => {
  const res = await fetch(`${base}/net-takogo-fayla.xyz`);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error?.code, "not_found");
});

await test("статика: закодированный path traversal (..%2f) блокируется", async () => {
  const res = await fetch(`${base}/..%2f..%2f..%2fetc%2fpasswd`);
  assert.notEqual(res.status, 200);
  assert.ok([400, 403, 404].includes(res.status), `неожиданный статус ${res.status}`);
});

await test("пакет попутчикам, календарь, слежение за ценой и воронка (решения автора 2026-10-27)", async () => {
  const tg = `tg-${"a".repeat(32)}`;
  const account = `tg:${tg}`;
  const shareId = "b".repeat(32);
  const pkg = {
    totalRub: 30000,
    breakdown: [
      { component: "transport_out", title: "<script>alert(1)</script> Поезд", rub: 9000, checkedAt: "2026-10-27T09:00:00Z", sourceUrl: "javascript:alert(1)" },
      { component: "lodging", title: "Отель «Море»", rub: 21000, checkedAt: "2026-10-26", sourceUrl: "https://ostrovok.ru/hotel/1" },
    ],
    calendar: [{ title: "Поезд", start: "2099-11-21T08:15:00+03:00", end: "2099-11-22T06:40:00+03:00" }],
  };
  tripStore.set(`share:${shareId}`, { package: pkg, sessionId: `${account}|разговор`, watch: { args: { to: "Сочи" }, label: "самый дешёвый", totalRub: 30000, departAt: "2099-11-21T08:15:00+03:00" } });

  const page = await fetch(`${base}/p/${shareId}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(!html.includes("<script>alert"), "название из источника экранировано");
  assert.ok(!html.includes("javascript:"), "ссылка не https — не показываем");
  assert.match(html, /href="https:\/\/ostrovok\.ru\/hotel\/1"/);
  assert.match(html, /30\s000 ₽/);
  assert.match(html, /кэш обновлён 26\.10/, "дата без времени — без выдуманных часов");
  assert.equal((await fetch(`${base}/p/${"c".repeat(32)}`)).status, 404);

  const ics = await fetch(`${base}/p/${shareId}.ics`);
  assert.match(ics.headers.get("content-type"), /text\/calendar/);
  assert.match(await ics.text(), /DTSTART:20991121T051500Z/);

  const watch = (body, key = botKey(process.env.TELEGRAM_API_KEY)) => fetch(`${base}/watch`, { method: "POST", headers: { "Content-Type": "application/json", "X-Bot-Key": key }, body: JSON.stringify(body) });
  assert.equal((await watch({ userId: `tg-${"d".repeat(32)}`, chatId: 7, shareId })).status, 404, "чужой пакет не подписать");
  const ok = await watch({ userId: tg, chatId: 7, shareId });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, totalRub: 30000 });
  assert.equal((await watch({ userId: tg, chatId: 7, shareId })).status, 200, "повторное нажатие — та же подписка");

  // Проверка раз в сутки: сразу после подписки не пересобирает; через сутки — пишет только при снижении.
  const sent = [];
  let price = 31000;
  let delivered = true;
  const deps = (at) => ({ recheck: async () => ({ totalRub: price }), notify: async (chatId, text) => delivered && sent.push({ chatId, text }), now: () => at });
  await checkWatches(deps(Date.now()));
  await checkWatches(deps(Date.now() + 25 * 3_600_000));
  assert.equal(sent.length, 0, "подорожание — молчим");
  price = 28500;
  delivered = false;
  await checkWatches(deps(Date.now() + 50 * 3_600_000));
  assert.equal(sent.length, 0, "Telegram не принял — снижение не запомнили");
  delivered = true;
  await checkWatches(deps(Date.now() + 51 * 3_600_000));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, 7);
  assert.match(sent[0].text, /30\s000 ₽ → 28\s500 ₽/);
  await checkWatches(deps(Date.now() + 76 * 3_600_000));
  assert.equal(sent.length, 1, "та же цена — повторно не пишем");
  assert.equal((await (await watch({ userId: tg, chatId: 7, shareId })).json()).totalRub, 28500, "повторная подписка не сбрасывает минимум");

  // Шестая подписка вытесняет самую старую — отписки кнопкой нет.
  let last;
  for (let i = 0; i < 5; i += 1) {
    const id = String(i).repeat(32);
    tripStore.set(`share:${id}`, { package: pkg, sessionId: `${account}|разговор`, watch: { args: {}, label: "самый дешёвый", totalRub: 1, departAt: "2099-11-21T08:15:00+03:00" } });
    last = await (await watch({ userId: tg, chatId: 7, shareId: id })).json();
  }
  assert.match(last.note ?? "", /самая старая подписка снята/);
  assert.equal(tripStore.get(`watch:${shareId}|${account}`), undefined, "первая подписка вытеснена");

  const stats = await (await fetch(`${base}/stats`)).text();
  assert.match(stats, /Открыли ссылку на пакет<\/td><td>1</);
  assert.match(stats, /Следят за ценой<\/td><td>1</);
});

app.closeAllConnections(); // иначе keep-alive сокеты fetch держат процесс несколько секунд
await new Promise((resolve) => app.close(resolve));

// ==== часть 2: то, что требует настоящего перезапуска процесса ==============================

const scratchDir = mkdtempSync(join(tmpdir(), "server-test-db-"));
const dbFile = join(scratchDir, "sessions.db");
const liveChildren = new Set();

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function spawnServer(extraEnv = {}) {
  const port = await getFreePort();
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: ROOT,
    // Пустой BOTHUB_API_KEY: process.loadEnvFile НЕ перезаписывает уже установленную (пусть и
    // пустой строкой) переменную окружения — проверено отдельно — так что модель гарантированно
    // недоступна и chat() падает раньше любого fetch. Сеть не идёт вообще.
    env: { ...process.env, PORT: String(port), SESSIONS_DB_FILE: dbFile, BOTHUB_API_KEY: "", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  liveChildren.add(child);
  child.on("exit", () => liveChildren.delete(child));

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      clearInterval(poll);
      reject(new Error(`сервер не поднялся за 5с. stdout: ${stdout} stderr: ${stderr}`));
    }, 5000);
    const poll = setInterval(() => {
      if (stdout.includes("сервер слушает")) {
        clearInterval(poll);
        clearTimeout(timer);
        resolve();
      }
    }, 20);
    child.once("exit", (code) => {
      clearInterval(poll);
      clearTimeout(timer);
      reject(new Error(`процесс сервера завершился раньше готовности, код ${code}. stderr: ${stderr}`));
    });
  });

  const base2 = `http://localhost:${port}`;
  const stop = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      // killTimer чистим сразу по факту выхода — иначе он держит event loop процесса теста
      // ещё 2с даже после штатного (быстрого) завершения дочернего сервера.
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 2000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      child.kill("SIGTERM");
    });

  return { base: base2, child, stop };
}

process.on("exit", () => {
  for (const child of liveChildren) {
    try {
      child.kill("SIGKILL");
    } catch {
      // мог уже завершиться сам — не страшно
    }
  }
  try {
    rmSync(scratchDir, { recursive: true, force: true }); // временный файл БД — не оставляем после теста
  } catch {
    // лучшая попытка, не критично для результата самопроверки
  }
});

await test("подчистка старых сессий: при старте сервер удаляет протухшие строки и не трогает свежие", async () => {
  const seedDb = new DatabaseSync(dbFile);
  seedDb.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, history TEXT NOT NULL, problems TEXT NOT NULL, updated_at INTEGER NOT NULL
    )
  `);
  const insert = seedDb.prepare("INSERT INTO sessions (id, history, problems, updated_at) VALUES (?, ?, ?, ?)");
  insert.run("stale-session", "[]", "[]", 1); // 1970-й — протухла при любом разумном TTL
  insert.run("fresh-session", "[]", "[]", Date.now());
  seedDb.close(); // закрываем до старта дочернего процесса — второй писатель на тот же файл ни к чему

  const srv = await spawnServer(); // cleanupStaleSessions() зовётся синхронно до server.listen()
  await srv.stop();

  const checkDb = new DatabaseSync(dbFile);
  const stale = checkDb.prepare("SELECT id FROM sessions WHERE id = ?").get("stale-session");
  const fresh = checkDb.prepare("SELECT id FROM sessions WHERE id = ?").get("fresh-session");
  checkDb.close();
  assert.equal(stale, undefined, "протухшая сессия должна быть удалена при старте");
  assert.ok(fresh, "свежая сессия не должна пострадать от подчистки");
});

await test("сессия переживает перезапуск процесса: второй процесс продолжает историю первого из SQLite-файла", async () => {
  const sid = `restart-${randomUUID()}`;

  const a = await spawnServer();
  // Вход — в базе дочернего процесса: кука переживает перезапуск вместе с файлом.
  const reg = await fetch(`${a.base}/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ login: `restart${Date.now()}`, password: "пароль-для-теста" }) });
  const own = { Cookie: (reg.headers.get("set-cookie") ?? "").split(";")[0] };
  const r1 = await postJson(a.base, "/message", { sessionId: sid, text: "первый ход перед перезапуском" }, own);
  assert.equal(r1.status, 200); // модель недоступна — но это данные (200 + текст), не сбой HTTP
  await a.stop(); // настоящее завершение процесса: SIGTERM → db.close() → exit

  const b = await spawnServer(); // новый процесс, новый DatabaseSync-коннект к тому же файлу
  const r2 = await postJson(b.base, "/message", { sessionId: sid, text: "второй ход после перезапуска" }, own);
  assert.equal(r2.status, 200);
  await b.stop();

  const checkDb = new DatabaseSync(dbFile);
  const row = checkDb.prepare("SELECT history FROM sessions WHERE id LIKE ?").get(`%|${sid}`); // разговор — внутри аккаунта
  checkDb.close();
  assert.ok(row, "строка сессии должна остаться в файле после ходов в двух разных процессах");
  const history = JSON.parse(row.history);
  // Без модели runTurn кладёт в историю только реплики пользователя (см. agent.mjs, путь отказа
  // модели). Если бы второй процесс не подхватил файл первого, тут была бы 1 запись, а не 2.
  assert.equal(history.length, 2, "история должна содержать оба хода — до и после перезапуска");
  assert.equal(history[0].content, "первый ход перед перезапуском");
  assert.equal(history[1].content, "второй ход после перезапуска");
});


test("память между разговорами: условия из plan_trip — в профиль userId, в новый разговор — как memory, forgotten стирает (веха 13)", async () => {
  const seen = [];
  const plan = { role: "assistant", content: null, tool_calls: [{ id: "p", type: "function", function: { name: "plan_trip", arguments: JSON.stringify({ from: "Москва", to: "Казань", dateFrom: "2026-11-21", guests: 2 }) } }] };
  // plan_trip — только когда пользователь называет поездку; остальные ходы его не зовут.
  const fake = (extra = {}) => async ({ userText, history, memory }) => {
    seen.push(memory);
    const ok = { role: "tool", tool_call_id: "p", name: "plan_trip", content: JSON.stringify({ status: "ok" }) };
    return { reply: "ок", history: [...history, { role: "user", content: userText }, ...(/в Казань/.test(userText) ? [plan, ok] : [])], problems: [], ...extra };
  };
  const user = `web-user-${randomUUID()}`;
  await processMessage(`s1-${randomUUID()}`, "в Казань вдвоём", fake(), user);
  assert.equal(seen[0], null, "первого разговора нечего вспоминать");
  const s2 = `s2-${randomUUID()}`;
  await processMessage(s2, "хочу в Сочи", fake(), user);
  assert.deepEqual(seen[1], { from: "Москва", guests: 2 }, "новый разговор получает прошлые условия");
  await processMessage(s2, "да", fake(), user);
  assert.equal(seen[2], null, "внутри разговора память уже в истории");
  await processMessage(`s3-${randomUUID()}`, "забудь", fake({ forgotten: true }), user);
  await processMessage(`s4-${randomUUID()}`, "привет", fake(), user);
  assert.equal(seen[4], null, "после «забудь» прошлые условия не предлагаются");
  await processMessage(`s5-${randomUUID()}`, "привет", fake(), null);
  assert.equal(seen[5], null, "без userId памяти нет");

  // Старая вкладка с plan_trip в истории после «забудь» не возвращает забытое.
  const old = `old-${randomUUID()}`;
  const other = `web-user-${randomUUID()}`;
  await processMessage(old, "в Казань вдвоём", fake(), other);
  await processMessage(`f-${randomUUID()}`, "забудь", fake({ forgotten: true }), other);
  await processMessage(old, "а что с погодой?", fake(), other);
  await processMessage(`n-${randomUUID()}`, "привет", fake(), other);
  assert.equal(seen.at(-1), null, "история старой вкладки не восстанавливает профиль");
});

test("«забудь» стирает заказы и варианты всех разговоров аккаунта, чужие остаются (152-ФЗ, ревью 2026-10-27)", async () => {
  const me = `u:${randomUUID()}`;
  const other = `u:${randomUUID()}`;
  const put = (code, num, sessionId) => {
    tripStore.set(`variant:${code}`, { code, sessionId });
    tripStore.set(`order:${code}`, { number: num, code, sessionId, travelers: [{ name: "Иван Петров", birthDate: "1990-01-01" }] });
    tripStore.set(`ordernum:${num}`, code);
  };
  put("MEAAAA-1", "OZ-MEAAAA", `${me}|старый-разговор`);
  put("MEBBBB-1", "OZ-MEBBBB", `${me}|текущий`);
  put("OTHERR-1", "OZ-OTHERR", `${other}|разговор`);
  // Аккаунт с тем же началом id — не наш: граница по «|».
  put("PREFIX-1", "OZ-PREFIX", `${me}x|разговор`);
  await processMessage(`${me}|текущий`, "забудь", async ({ history, userText }) => ({ reply: "ок", history: [...history, { role: "user", content: userText }], problems: [], forgotten: true }), me);
  for (const k of ["variant:MEAAAA-1", "order:MEAAAA-1", "ordernum:OZ-MEAAAA", "variant:MEBBBB-1", "order:MEBBBB-1", "ordernum:OZ-MEBBBB"]) {
    assert.equal(tripStore.get(k), undefined, `${k} должен быть стёрт`);
  }
  for (const k of ["order:OTHERR-1", "ordernum:OZ-OTHERR", "order:PREFIX-1", "variant:PREFIX-1"]) assert.ok(tripStore.get(k), `${k} чужой — остаётся`);
  let seen;
  await processMessage(`${me}|текущий`, "привет", async ({ history, userText }) => ((seen = history), { reply: "ок", history: [...history, { role: "user", content: userText }], problems: [] }), me);
  assert.deepEqual(seen, [], "история разговора стёрта вместе с заказами — имена не вернутся модели");

  // Ход другого разговора, начатый до «забудь», после него не возвращает ни заказ, ни историю.
  let release;
  const slow = processMessage(`${me}|другой`, "оформи", async ({ history, userText }) => {
    await new Promise((r) => (release = r));
    tripStore.set("order:LATEEE-1", { code: "LATEEE-1", sessionId: `${me}|другой`, travelers: [{ name: "Иван Петров" }] });
    return { reply: "оформлено", history: [...history, { role: "user", content: userText }], problems: [] };
  }, me);
  await new Promise((r) => setTimeout(r, 5));
  await processMessage(`${me}|текущий`, "забудь", async ({ history, userText }) => ({ reply: "ок", history: [...history, { role: "user", content: userText }], problems: [], forgotten: true }), me);
  tripStore.set("order:NEWWWW-1", { code: "NEWWWW-1", sessionId: `${me}|новый`, travelers: [] }); // оформлен уже после «забудь»
  release();
  await slow;
  assert.equal(tripStore.get("order:LATEEE-1"), undefined, "заказ хода, начатого до «забудь», стёрт");
  assert.ok(tripStore.get("order:NEWWWW-1"), "заказ, оформленный после «забудь», остаётся");
  await processMessage(`${me}|другой`, "привет", async ({ history, userText }) => ((seen = history), { reply: "ок", history: [...history, { role: "user", content: userText }], problems: [] }), me);
  assert.deepEqual(seen, [], "история хода, начатого до «забудь», не сохранилась");
});

