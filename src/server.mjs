// HTTP-сервер агента: POST /message, GET /stream (SSE), статика web/ на том же порту.
// Ноль зависимостей — только встроенные модули Node. По правилу проекта ошибки хода агента
// возвращаются как данные; здесь это же правило распространено на весь HTTP-слой —
// один упавший запрос не должен положить сервер для остальных сессий.
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdir } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { extname, join, normalize, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { rememberedFacts, runTurn, TASK_PROMPT, TASK_TOOLS, useTripStore } from "./agent.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WEB_ROOT = join(ROOT, "web");
const DATA_DIR = join(ROOT, "data");
// SESSIONS_DB_FILE — только для src/contract.test.mjs (":memory:"), чтобы самопроверка не писала
// в настоящий файл сессий рядом с приложением; в бою переменная не задаётся.
const DB_FILE = process.env.SESSIONS_DB_FILE || join(DATA_DIR, "sessions.db");

// .env — локальные ключи (BOTHUB_API_KEY и т.д.), см. .env.example. Файла может не быть
// (CI, чужая машина) — это не сбой запуска, просто вызовы модели потом откажут как данные.
try {
  process.loadEnvFile(join(ROOT, ".env"));
} catch {
  // нет файла — не страшно, ключей и так может не быть
}

const PORT = Number(process.env.PORT) || 3000;
// Сколько сессия может молчать, прежде чем её можно стереть, и как часто это проверяем.
const SESSION_TTL_MS = (Number(process.env.SESSION_TTL_HOURS) || 24) * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // раз в час — файл маленький, чаще незачем
const MAX_BODY_BYTES = 200_000; // с запасом на длинный текст пользователя, не на вложения

// Снимок данных общий для всех сессий и не меняется на лету — грузим один раз при старте.
// Пустой снимок — данные, а не исключение (правило проекта), но молчать о нём нельзя: иначе
// сервер живёт с нулём предложений, и каждый поиск выглядит как «ничего не нашлось».
// Снимок эталонов в работе не участвует (решение автора 2026-09-14): агент ищет живьём, снимок — только для тестов.

// --- Хранилище сессий: SQLite, а не память процесса ------------------------
// Причина решения автора: диалоги бросают на полпути, тысячи брошенных сессий в памяти
// никогда не освободятся. Файл на диске освобождать не нужно — просто чистим старые строки.
await mkdir(DATA_DIR, { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    history TEXT NOT NULL,
    problems TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )
`);

const selectSessionStmt = db.prepare("SELECT history, problems FROM sessions WHERE id = ?");
const upsertSessionStmt = db.prepare(`
  INSERT INTO sessions (id, history, problems, updated_at) VALUES (?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET history = excluded.history, problems = excluded.problems, updated_at = excluded.updated_at
`);
const deleteStaleStmt = db.prepare("DELETE FROM sessions WHERE updated_at < ?");

// Память между разговорами (веха 13): прошлые условия пользователя — откуда и сколько едет. Ключ — userId канала
// (веб — постоянный id браузера, Telegram — id пользователя); сессии живут сутки, профиль — пока не попросят забыть.
db.exec(`
  CREATE TABLE IF NOT EXISTS profiles (
    id TEXT PRIMARY KEY,
    facts TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )
`);
const selectProfileStmt = db.prepare("SELECT facts FROM profiles WHERE id = ?");
const upsertProfileStmt = db.prepare(`
  INSERT INTO profiles (id, facts, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET facts = excluded.facts, updated_at = excluded.updated_at
`);
const deleteProfileStmt = db.prepare("DELETE FROM profiles WHERE id = ?");
// Варианты и заказы (веха 14): в SQLite, а не в памяти процесса — заказ переживает перезапуск, и «после покупки»
// работает и завтра. Варианты живут как сессии, заказы — пока их не сотрёт сам файл базы.
db.exec(`
  CREATE TABLE IF NOT EXISTS trip_store (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )
`);
const selectTripStmt = db.prepare("SELECT value FROM trip_store WHERE key = ?");
const upsertTripStmt = db.prepare(`
  INSERT INTO trip_store (key, value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`);
// Вариант живёт, пока жива его сессия (она стирается через сутки молчания), а оформленный — пока жив заказ.
const deleteStaleVariantsStmt = db.prepare(`
  DELETE FROM trip_store WHERE key LIKE 'variant:%'
    AND CASE WHEN json_valid(value) THEN json_extract(value, '$.sessionId') NOT IN (SELECT id FROM sessions) ELSE 1 END -- битая строка — мусор, не повод не стартовать
    AND substr(key, 9) NOT IN (SELECT substr(key, 7) FROM trip_store WHERE key LIKE 'order:%')
`);
useTripStore({
  get(key) {
    try {
      const row = selectTripStmt.get(key);
      return row ? JSON.parse(row.value) : undefined;
    } catch {
      return undefined; // битая строка — как будто варианта нет: агент честно пересоберёт поездку
    }
  },
  set: (key, value) => upsertTripStmt.run(key, JSON.stringify(value), Date.now()),
});

function loadProfile(userId) {
  try {
    return JSON.parse(selectProfileStmt.get(userId)?.facts ?? "null");
  } catch {
    return null; // битая строка — помнить нечего, а не повод падать
  }
}

// Отдельного объекта "состояние подбора" не заводим: agent.mjs его не отдаёт, а история
// хода уже содержит результаты search_offers/price_package и вопросы ask_user — то есть
// что предложено, что выбрано и что уточнено. Вторая копия была бы дублированием источника правды.
function loadSession(sessionId) {
  const row = selectSessionStmt.get(sessionId);
  if (!row) return { history: [] };
  try {
    return { history: JSON.parse(row.history) };
  } catch {
    // Битая строка в базе — не повод падать, начинаем диалог для этой сессии заново
    return { history: [] };
  }
}

function saveSession(sessionId, history, problems) {
  upsertSessionStmt.run(sessionId, JSON.stringify(history), JSON.stringify(problems ?? []), Date.now());
}

function cleanupStaleSessions() {
  const cutoff = Date.now() - SESSION_TTL_MS;
  const { changes } = deleteStaleStmt.run(cutoff);
  deleteStaleVariantsStmt.run(); // после сессий: варианты стёртых сессий, кроме оформленных — по ним меняют даты
  if (changes > 0) console.log(`подчищено неактивных сессий: ${changes}`);
}

// --- Живые подписчики SSE на события хода -----------------------------------
// Ключ — sessionId, значение — множество функций-получателей одного открытого потока.
// Это не состояние диалога (оно в SQLite), а список открытых HTTP-соединений текущего
// процесса — переживать перезапуск ему не нужно, поэтому память для него уместна.
const subscribers = new Map();

function subscribe(sessionId, send) {
  if (!subscribers.has(sessionId)) subscribers.set(sessionId, new Set());
  subscribers.get(sessionId).add(send);
}

function unsubscribe(sessionId, send) {
  const set = subscribers.get(sessionId);
  if (!set) return;
  set.delete(send);
  if (set.size === 0) subscribers.delete(sessionId);
}

function publish(sessionId, event) {
  for (const send of subscribers.get(sessionId) ?? []) send(event);
}

// Блокировка хода на сессию: два параллельных runTurn по одному sessionId испортят историю
// (оба читают старую, оба пишут поверх). Хранится в памяти — это тоже не диалоговое состояние.
const busySessions = new Set();

/**
 * Один ход диалога поверх agent.runTurn: загружает историю, отдаёт события в SSE-подписчиков
 * сессии, сохраняет результат. Это и есть та единственная функция, о которой говорит контракт —
 * канал (сейчас HTTP, позже Telegram/MAX) сводится к вызову этой функции и передаче text/reply.
 * Ошибка возвращается как данные ({ error: { code, message } }), а не бросается — форма и коды
 * согласованы с docs/backend-contract.md, чтобы канал различал причину по code, не разбирая текст.
 * @param {string} sessionId
 * @param {string} text
 * @param {Function} [runTurnImpl] — подмена runTurn для src/contract.test.mjs (без сети и ключа
 *   модели), по умолчанию — настоящий агент. Тот же приём, что chat в agent.mjs: сеть и модель
 *   подменяются параметром, а не мок-библиотекой, которой в проекте нет.
 * @returns {Promise<{ reply: string, package?: object, question?: object } | { error: { code: string, message: string } }>}
 */
export async function processMessage(sessionId, text, runTurnImpl = runTurn, userId = null) {
  if (busySessions.has(sessionId)) {
    return {
      error: { code: "turn_in_progress", message: "предыдущий ход этой сессии ещё выполняется, подождите ответа" },
    };
  }
  busySessions.add(sessionId);
  let result;
  let history = [];
  try {
    ({ history } = loadSession(sessionId));
    // Прошлые условия — только в начале нового разговора: дальше они уже в истории (вопрос «как в прошлый раз?»).
    const memory = userId && history.length === 0 ? loadProfile(userId) : null;
    result = await runTurnImpl({
      memory,
      userText: text,
      history,
      tools: TASK_TOOLS,
      systemPrompt: TASK_PROMPT,
      // Варианты и заказы привязаны к сессии: чужой код не открывает чужой заказ с именами и датами рождения.
      sessionId,
      onEvent: (event) => publish(sessionId, event),
    });
  } catch (e) {
    // Сюда попадают только сбои самого сервера (не модели — те runTurn уже прячет как данные).
    // SSE-слушателям всё равно нужен "done", иначе прогресс-бар на клиенте зависнет навсегда.
    const reply = "Внутренняя ошибка обработки хода. Попробуйте повторить сообщение.";
    publish(sessionId, { type: "done", reply });
    return { error: { code: "internal_error", message: e.message } };
  } finally {
    busySessions.delete(sessionId);
  }
  // Отдельно от хода: runTurn уже отдал done подписчикам, ответ модели оплачен и настоящий.
  // Сбой записи (база занята, диск полон) теряет только историю этого хода — не ответ.
  try {
    saveSession(sessionId, result.history, result.problems);
    if (userId && result.forgotten) deleteProfileStmt.run(userId);
    else if (userId) {
      // Только то, что пользователь сказал в этом ходе: старая вкладка не должна вернуть забытое из своей истории.
      // Пересборка дополняет профиль; её прежние условия — из профиля, а не из истории (ревью 2026-10-26).
      // Ход — всё после последнего сообщения пользователя: длинную историю runTurn ужимает, индекс до хода не годится.
      const fresh = result.history.slice(result.history.findLastIndex((m) => m?.role === "user"));
      const facts = rememberedFacts(fresh, loadProfile(userId));
      if (facts) upsertProfileStmt.run(userId, JSON.stringify(facts), Date.now());
    }
  } catch (e) {
    console.error(`сессия ${sessionId} не сохранена: ${e.message}`);
  }
  // problems — внутренняя диагностика (для логов и БД), каналу её не отдаём: см.
  // docs/backend-contract.md → «Чего канал не должен знать», чтобы в чат не утёк текст
  // внутренних сбоев инструментов. package/question — те же, что в done, для каналов без /stream.
  return {
    reply: result.reply,
    ...(result.package ? { package: result.package } : {}),
    ...(result.question ? { question: result.question } : {}),
  };
}

// --- HTTP --------------------------------------------------------------

// Тело копим как Buffer'ы и декодируем один раз в конце: склейка строк по чанкам режет
// многобайтовую кириллицу на границе TCP-чанка в U+FFFD, и битый текст уезжает в модель.
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        // req.destroy() здесь рвал бы общий с res сокет ДО того, как sendJson успеет отдать 413 —
        // клиент видел бы обрыв соединения вместо контрактного 400/413 (docs/backend-contract.md).
        // Просто перестаём копить лишнее и даём ответу уйти нормально; хвост тела дочитается и
        // будет отброшен — на память это не влияет, chunks уже не растёт.
        if (!tooLarge) {
          tooLarge = true;
          reject(Object.assign(new Error("тело запроса слишком большое"), { code: "payload_too_large" }));
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

const ERROR_STATUS = { turn_in_progress: 409, internal_error: 500 };

async function handleMessageRequest(req, res, runTurnImpl) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (e) {
    // Обрыв сокета клиентом — не «слишком большое тело», а недочитанный запрос (400 по контракту)
    if (e.code === "payload_too_large") sendJson(res, 413, { error: { code: "payload_too_large", message: e.message } });
    else sendJson(res, 400, { error: { code: "invalid_request", message: `тело запроса не дочиталось: ${e.message}` } });
    return;
  }

  let body;
  try {
    body = JSON.parse(raw || "{}");
  } catch (e) {
    sendJson(res, 400, { error: { code: "invalid_request", message: `тело не разобралось как JSON: ${e.message}` } });
    return;
  }

  const { sessionId, text } = body ?? {};
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    sendJson(res, 400, { error: { code: "invalid_request", message: "нужен непустой sessionId (строка)" } });
    return;
  }
  if (typeof text !== "string" || !text.trim()) {
    sendJson(res, 400, { error: { code: "invalid_request", message: "нужен непустой text (строка)" } });
    return;
  }

  // userId — необязательный: канал без постоянного пользователя памяти между разговорами просто не получает.
  // Входа нет, поэтому userId — секрет канала, а не имя: веб шлёт случайный UUID, бот — хэш от своего токена и id
  // пользователя; голый id Telegram угадывается, и по нему чужой открыл бы или стёр профиль (ревью 2026-10-26).
  const { userId } = body;
  if (userId !== undefined && (typeof userId !== "string" || !userId.trim() || userId.length > 200)) {
    sendJson(res, 400, { error: { code: "invalid_request", message: "userId — непустая строка до 200 символов, если передан" } });
    return;
  }
  const result = await processMessage(sessionId, text, runTurnImpl, userId ?? null);
  sendJson(res, result.error ? ERROR_STATUS[result.error.code] ?? 500 : 200, result);
}

function handleStreamRequest(req, res, sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    sendJson(res, 400, { error: { code: "invalid_request", message: "нужен непустой sessionId в query-строке" } });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // если впереди окажется nginx — не давать ему буферизовать поток
  });
  res.write(":ok\n\n"); // сразу отдаём байты, чтобы клиент не решил, что соединение зависло

  const send = (event) => {
    try {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    } catch {
      // сокет мог закрыться в промежутке между событиями — 'close' ниже сам подчистит подписку
    }
  };
  subscribe(sessionId, send);

  // Без пинга простаивающее соединение рвут через 30-60с браузер/прокси по тайм-ауту простоя.
  const heartbeat = setInterval(() => {
    try {
      res.write(":ping\n\n");
    } catch {
      // см. комментарий в send()
    }
  }, 25_000);

  // 'close' у обоих объектов срабатывает и на штатное завершение, и на обрыв клиентом —
  // одного обработчика достаточно, слушателей на каждый connect больше не копится
  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe(sessionId, send);
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function serveStatic(res, pathname) {
  const rel = pathname === "/" ? "/index.html" : pathname;
  let filePath;
  try {
    filePath = normalize(join(WEB_ROOT, decodeURIComponent(rel)));
  } catch (e) {
    sendJson(res, 400, { error: { code: "invalid_request", message: `битый путь: ${e.message}` } });
    return;
  }
  // decodeURIComponent + normalize съедают "..", но выход за WEB_ROOT проверяем и явно —
  // на случай непредвиденной последовательности символов
  if (filePath !== WEB_ROOT && !filePath.startsWith(WEB_ROOT + sep)) {
    sendJson(res, 403, { error: { code: "forbidden", message: "путь вне каталога статики" } });
    return;
  }

  const stream = createReadStream(filePath);
  stream.on("open", () => {
    res.writeHead(200, { "Content-Type": MIME[extname(filePath)] || "application/octet-stream" });
  });
  stream.on("error", () => {
    // Нет файла или нет прав — обычный 404/403, не сбой сервера
    sendJson(res, 404, { error: { code: "not_found", message: "не найдено" } });
  });
  stream.pipe(res);
}

// Фабрика, а не единственный синглтон-сервер — нужна ради src/contract.test.mjs: тест подменяет
// runTurn (см. processMessage) заглушкой без сети и ключа модели, точно так же как agent.test.mjs
// подменяет chat. Название createApp, а не createServer — второе уже занято импортом node:http.
export function createApp({ runTurn: runTurnImpl = runTurn } = {}) {
  return createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");

    if (req.method === "POST" && url.pathname === "/message") {
      handleMessageRequest(req, res, runTurnImpl).catch((e) => {
        // Последняя сеть: сюда дойти не должны (все внутренние сбои — данные), но если дошли —
        // отвечаем как данные, не роняем процесс
        sendJson(res, 500, { error: { code: "internal_error", message: e.message } });
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/stream") {
      handleStreamRequest(req, res, url.searchParams.get("sessionId"));
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      serveStatic(res, url.pathname);
      return;
    }

    sendJson(res, 404, { error: { code: "not_found", message: "не найдено" } });
  });
}

const server = createApp();

// Сеть безопасности уровня процесса: правило проекта — ошибка есть данные, а не повод падать
// целиком (это положило бы все параллельные сессии разом). Настоящие баги всё равно видны в логе.
process.on("uncaughtException", (e) => console.error("uncaughtException:", e));
process.on("unhandledRejection", (e) => console.error("unhandledRejection:", e));

// Запуск и подчистку по интервалу включаем только когда файл — точка входа процесса,
// а не когда его импортируют (например, будущий адаптер Telegram возьмёт только processMessage).
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  cleanupStaleSessions();
  const cleanupTimer = setInterval(cleanupStaleSessions, CLEANUP_INTERVAL_MS);
  cleanupTimer.unref(); // сам по себе процесс не держит

  server.listen(PORT, () => {
    console.log(`сервер слушает на http://localhost:${PORT}`);
  });

  const shutdown = () => {
    clearInterval(cleanupTimer);
    server.close();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

export { server };
