// Самопроверка Telegram-адаптера без сети: сервер и Telegram подменены.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chunks, formatted, handleCallback, handleMessage, MENU, packageText, stampText, START_TEXT, statusText, stepOf, transcribe, userIdOf } from "./telegram.mjs";

const sent = () => {
  const log = [];
  return { log, send: async (chatId, text, extra) => log.push({ chatId, text, extra }) };
};

test("telegram: ответ сервера — текстом, пакет — отдельным сообщением со ссылками, сессия на чат", async () => {
  const { log, send } = sent();
  const asked = [];
  const pkg = {
    totalRub: 17977,
    breakdown: [
      { component: "transport_out", title: "рейс DP 6843", rub: 12796, checkedAt: "2026-10-25", sourceUrl: "https://aviasales.ru/x" },
      { component: "lodging", title: "Дюжина", rub: 4000, checkedAt: "2026-10-26T15:04:00Z", sourceUrl: "https://ostrovok.ru/h" },
    ],
    reference: [{ component: "day_plan", title: "Кремль", sourceUrl: "https://osm.org/k" }],
  };
  await handleMessage({ chat: { id: 42, type: "private" }, from: { id: 5 }, text: " В Казань " }, { post: async (...a) => (asked.push(a), { ok: true, status: 200, body: { reply: "Варианты", package: pkg } }), send });
  assert.deepEqual(asked, [["tg:42", "В Казань", undefined]], "userId считает сам бот — здесь подмена по умолчанию");
  assert.equal(log[0].text, "Варианты");
  assert.equal(log[1].text, formatted(packageText(pkg)).text);
  assert.equal(log[1].text, "🧳 Пакет поездки\n\nДорога туда — 12\u00a0796 ₽\nрейс DP 6843\nкэш обновлён 25.10\nпроверить сейчас\n\nЖильё — 4\u00a0000 ₽\nДюжина\nпроверено 26.10, 18:04 МСК\nпроверить сейчас\n\n💰 Итого: 17\u00a0977 ₽\n\nСправочно:\n\nПлан — вне суммы\nКремль\nпроверить сейчас");
  // Адрес — под текстом «проверить сейчас», а не полотном; подписи частей и итог — жирным, время проверки — курсивом.
  const ents = log[1].extra.entities;
  assert.deepEqual(ents.filter((e) => e.type === "text_link").map((e) => e.url), ["https://aviasales.ru/x", "https://ostrovok.ru/h", "https://osm.org/k"]);
  assert.deepEqual(ents.filter((e) => e.type === "italic").map((e) => log[1].text.substr(e.offset, e.length)), ["кэш обновлён 25.10", "проверено 26.10, 18:04 МСК"]);
  assert.ok(ents.some((e) => e.type === "bold" && log[1].text.substr(e.offset, e.length) === "Итого: 17\u00a0977 ₽"));
  assert.deepEqual(log[1].extra.reply_markup, { remove_keyboard: true }, "без вопроса прежние кнопки убираются");
});

test("telegram: вопрос с вариантами — текст вопроса и кнопки; ошибки сервера — сетевой сбой; /start", async () => {
  const { log, send } = sent();
  await handleMessage({ chat: { id: 1, type: "private" }, from: { id: 5 }, text: "к морю" }, { post: async () => ({ ok: true, status: 200, body: { reply: "Куда едем?\n\n1. Анталья\n2. Сочи", question: { text: "Куда едем?", options: ["Анталья", "Сочи"] } } }), send });
  assert.equal(log[0].text, "Куда едем?");
  assert.deepEqual(log[0].extra.reply_markup.keyboard, [[{ text: "Анталья" }], [{ text: "Сочи" }]]);

  await handleMessage({ chat: { id: 1, type: "private" }, from: { id: 5 }, text: "ещё" }, { post: async () => ({ ok: false, status: 409, body: null }), send });
  assert.match(log.at(-1).text, /Ещё собираю ответ/);
  await handleMessage({ chat: { id: 1, type: "private" }, from: { id: 5 }, text: "ещё" }, { post: async () => ({ ok: false, status: 0, body: null }), send });
  assert.match(log.at(-1).text, /Не получилось связаться с агентом/);
  await handleMessage({ chat: { id: 1 }, text: "/start" }, { post: async () => assert.fail("/start не идёт агенту"), send });
  assert.equal(log.at(-1).text, START_TEXT);
  await handleMessage({ chat: { id: 1 }, sticker: {} }, { post: async () => assert.fail("не текст"), send });
  assert.match(log.at(-1).text, /текст и голосовые/);
});

test("telegram: голосовое — распознанный текст показан и ушёл агенту; сбой и долгое — причиной; в группе не распознаём", async () => {
  const log = [];
  const send = async (chat, text) => log.push(text);
  const asked = [];
  const post = async (sid, text) => (asked.push(text), { ok: true, status: 200, body: { reply: "Ок" } });
  const voice = (duration, type = "private") => ({ chat: { id: 1, type }, from: { id: 5 }, voice: { file_id: "f1", duration } });
  await handleMessage(voice(5), { post, send, transcribe: async (id) => (assert.equal(id, "f1"), { text: "В Сочи из Казани" }) });
  assert.deepEqual(asked, ["В Сочи из Казани"]);
  assert.deepEqual(log.slice(0, 2), ["🎙 В Сочи из Казани", "Ок"]);
  await handleMessage(voice(5), { post, send, transcribe: async () => ({ problem: "сбой сети" }) });
  assert.match(log.at(-1), /Не разобрал голосовое: сбой сети/);
  await handleMessage(voice(600), { post, send, transcribe: async () => assert.fail("длинное не распознаём") });
  assert.match(log.at(-1), /длиннее 3 минут/);
  await handleMessage(voice(5, "group"), { post, send, transcribe: async () => assert.fail("в группе не распознаём") });
  assert.equal(asked.length, 1);
  // Сам вызов: файл из Telegram уходит в whisper-1 на шлюз, ответ шлюза с ошибкой — причиной.
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    if (url.endsWith("/getFile")) return { ok: true, json: async () => ({ ok: true, result: { file_path: "voice/a.oga" } }) };
    if (url.includes("/file/bot")) return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
    assert.equal(init.body.get("model"), "whisper-1");
    return { ok: true, json: async () => ({ text: " Хочу в Сочи " }) };
  };
  assert.deepEqual(await transcribe("T", "f1", { fetchImpl, apiKey: "k" }), { text: "Хочу в Сочи" });
  assert.match(calls[1], /file\/botT\/voice\/a\.oga$/);
  const down = async (url, init) => (url.includes("bothub") ? { ok: false, status: 502, json: async () => ({}) } : fetchImpl(url, init));
  assert.match((await transcribe("T", "f1", { fetchImpl: down, apiKey: "k" })).problem, /HTTP 502/);
});

test("telegram: длинный ответ режется по абзацам в предел сообщения", () => {
  assert.deepEqual(chunks("а\n\nб\n\nв", 4), ["а\n\nб", "в"]);
  assert.deepEqual(chunks("абвгде", 4), ["абвг", "де"], "абзац длиннее предела режется");
  assert.deepEqual(chunks(""), []);
});

test("telegram: метка свежести цены как в веб-карточке", () => {
  assert.equal(stampText("2026-10-25"), "кэш обновлён 25.10");
  assert.equal(stampText("2026-10-26T15:04:00Z"), "проверено 26.10, 18:04 МСК");
  assert.equal(stampText(undefined), "");
});

test("telegram: /new начинает новый разговор; userId — хэш от токена, а не голый id (веха 13)", async () => {
  const { log, send } = sent();
  const posts = [];
  let current = "tg:7";
  const session = (id, fresh) => (fresh ? (current = `tg:${id}:новый`) : current);
  const post = async (...a) => (posts.push(a), { ok: true, status: 200, body: { reply: "ок" } });
  const userId = (id) => userIdOf("токен", id);
  await handleMessage({ chat: { id: 7, type: "private" }, from: { id: 99 }, text: "в Казань" }, { post, send, session, userId });
  await handleMessage({ chat: { id: 7, type: "private" }, from: { id: 99 }, text: "/new" }, { post, send, session, userId });
  await handleMessage({ chat: { id: 7, type: "private" }, from: { id: 99 }, text: "в Сочи" }, { post, send, session, userId });
  assert.deepEqual(posts.map((p) => p[0]), ["tg:7", "tg:7:новый"]);
  assert.match(log[1].text, /новый разговор/);
  assert.equal(posts[0][2], posts[1][2], "память одна на пользователя");
  assert.match(posts[0][2], /^tg-[0-9a-f]{32}$/);
  assert.doesNotMatch(posts[0][2], /99/);
  assert.notEqual(userIdOf("другой токен", 99), posts[0][2]);
  await handleMessage({ chat: { id: -5, type: "group" }, from: { id: 99 }, text: "в Сочи" }, { post, send, session: (id) => `tg:${id}`, userId });
  assert.equal(posts.length, 2, "в группе бот не ходит к агенту");
  assert.match(log.at(-1).text, /только в личных сообщениях/);
});

test("telegram: ход работы — шаги из событий, в конце раскрывающаяся цитата; меню кнопками (просьба автора 2026-10-26)", async () => {
  assert.equal(stepOf({ type: "progress", message: "Ход 1: обращаюсь к модели" }), null, "служебные ходы не показываем");
  assert.equal(stepOf({ type: "progress", message: "Собираю поездку" }), "• Собираю поездку");
  assert.equal(stepOf({ type: "tool", name: "plan_trip", status: "ok" }), "✓ Сборка поездки");
  assert.match(statusText(["✓ Сборка поездки"], false).text, /^⏳ Работаю над запросом…\n✓ Сборка поездки$/);
  const done = statusText(["• Собираю поездку", "✓ Сборка поездки"], true);
  assert.equal(done.text, "Ход работы — шагов: 2\n• Собираю поездку\n✓ Сборка поездки");
  assert.deepEqual(done.entities, [{ type: "expandable_blockquote", offset: 22, length: 34 }]);
  assert.equal(done.text.slice(22, 22 + 34), "• Собираю поездку\n✓ Сборка поездки", "смещения — в UTF-16, ровно по шагам");
  assert.equal(statusText([], true), null);

  const { log, send } = sent();
  await handleMessage({ chat: { id: 3, type: "private" }, from: { id: 5 }, text: "/start" }, { post: async () => assert.fail(), send });
  assert.deepEqual(log[0].extra.reply_markup, MENU);
  const posts = [];
  const order = [];
  const deps = {
    send,
    answer: async (id) => order.push(`ответ ${id}`),
    post: async (...a) => (posts.push(a), order.push("post"), { ok: true, status: 200, body: { reply: "ок" } }),
    track: () => ({ connected: Promise.resolve(order.push("поток")), finish: async () => order.push("свернуть") }),
  };
  await handleCallback({ id: "c1", data: "ex:1", from: { id: 5 }, message: { chat: { id: 3, type: "private" } } }, deps);
  assert.equal(posts[0][1], "Из Москвы в Казань на выходные вдвоём");
  assert.deepEqual(order.slice(0, 4), ["ответ c1", "поток", "post", "свернуть"], "поток открыт до POST, свёрнут после");
  await handleCallback({ id: "c2", data: "forget", from: { id: 5 }, message: { chat: { id: 3, type: "private" } } }, deps);
  assert.equal(posts[1][1], "Забудь мои прошлые данные");
});

test("telegram: **жирный**, `код` и заголовки — сущностями, без звёздочек (просьба автора 2026-10-26)", () => {
  const f = formatted("### Варианты\n1. **Расширить даты** — до 7 дней 🌴 **Сочи** и `OZ-1`");
  assert.equal(f.text, "Варианты\n1. Расширить даты — до 7 дней 🌴 Сочи и OZ-1");
  const pick = (e) => f.text.slice(e.offset, e.offset + e.length);
  assert.deepEqual(f.entities.map((e) => [e.type, pick(e)]), [["bold", "Варианты"], ["bold", "Расширить даты"], ["bold", "Сочи"], ["code", "OZ-1"]], "смещения верны и после эмодзи (UTF-16)");
  assert.deepEqual(formatted("2 * 3 = 6").entities, [], "одиночная звёздочка — не разметка");
  assert.equal(formatted("пишите `**так**`").text, "пишите **так**", "внутри кода — буквально");
});

test("telegram: ссылки — коротким текстом; скобки внутри адреса сохраняются, непарная и точка — текстом (ревью Codex)", () => {
  const f = formatted("См. https://x.ru/a_(b). И (тут https://y.ru/c) и [отель](https://z.ru/d_(e))\n| A | B |\n|---|---|\n| 1 | 2 |\n- пункт *важно*");
  assert.equal(f.text, "См. проверить. И (тут проверить) и отель\nA · B\n1 · 2\n• пункт важно");
  assert.deepEqual(f.entities.filter((e) => e.type === "text_link").map((e) => e.url), ["https://x.ru/a_(b)", "https://y.ru/c", "https://z.ru/d_(e)"]);
  assert.deepEqual(f.entities.filter((e) => e.type === "italic").map((e) => f.text.substr(e.offset, e.length)), ["важно"]);
});

test("telegram: после пакета — кнопки «следить» и «поделиться», файл календаря; watch: подписывает (решение автора 2026-10-27)", async () => {
  const { log, send } = sent();
  const shareId = "a".repeat(32);
  const pkg = { totalRub: 1000, breakdown: [{ component: "lodging", title: "Дюжина", rub: 1000 }], shareId, watchable: true, calendar: [{ title: "Заселение" }] };
  const docs = [];
  const deps = {
    send,
    post: async () => ({ ok: true, status: 200, body: { reply: "Готово", package: pkg } }),
    publicUrl: "https://odinzapros.example/",
    ics: async (id) => (assert.equal(id, shareId), { bytes: new ArrayBuffer(4) }),
    sendDocument: async (...a) => (docs.push(a), { ok: true }),
  };
  await handleMessage({ chat: { id: 8, type: "private" }, from: { id: 5 }, text: "в Казань" }, deps);
  assert.equal(log.length, 3, "текст, пакет и сообщение с кнопками");
  assert.deepEqual(log[1].extra.reply_markup, { remove_keyboard: true }, "reply-клавиатура — на последнем сообщении текста");
  assert.equal(log[2].text, "Что дальше с этим пакетом?");
  assert.deepEqual(log[2].extra.reply_markup.inline_keyboard, [[
    { text: "🔔 Следить за ценой", callback_data: `watch:${shareId}` },
    { text: "🔗 Поделиться", url: `https://odinzapros.example/p/${shareId}` },
  ]]);
  assert.equal(docs.length, 1);
  assert.deepEqual([docs[0][0], docs[0][2], docs[0][3]], [8, "poezdka.ics", "В календарь: дорога и заселение"]);

  // Вопрос с вариантами при пакете: варианты остаются кнопками на последнем сообщении текста.
  log.length = 0;
  deps.post = async () => ({ ok: true, status: 200, body: { reply: "x", question: { text: "Берём?", options: ["Да", "Нет"] }, package: { ...pkg, calendar: [] } } });
  await handleMessage({ chat: { id: 8, type: "private" }, from: { id: 5 }, text: "ещё" }, deps);
  assert.deepEqual(log.at(-2).extra.reply_markup.keyboard, [[{ text: "Да" }], [{ text: "Нет" }]]);
  assert.ok(log.at(-1).extra.reply_markup.inline_keyboard);
  assert.equal(docs.length, 1, "пустой календарь — без файла");

  // Без watchable, без https-адреса и с битым shareId — сообщения с кнопками нет; сбой календаря — в журнал, не в ответ.
  log.length = 0;
  const journal = [];
  Object.assign(deps, { publicUrl: "http://localhost:3000", log: (s) => journal.push(s), ics: async () => ({ problem: "HTTP 404" }) });
  deps.post = async () => ({ ok: true, status: 200, body: { reply: "x", package: { ...pkg, watchable: false } } });
  await handleMessage({ chat: { id: 8, type: "private" }, from: { id: 5 }, text: "ещё" }, deps);
  assert.ok(log.every((m) => m.text !== "Что дальше с этим пакетом?"));
  assert.match(journal[0], /календарь не скачан — HTTP 404/);
  log.length = 0;
  deps.post = async () => ({ ok: true, status: 200, body: { reply: "x", package: { ...pkg, shareId: "../evil" } } });
  await handleMessage({ chat: { id: 8, type: "private" }, from: { id: 5 }, text: "ещё" }, deps);
  assert.ok(log.every((m) => m.text !== "Что дальше с этим пакетом?"));
  assert.equal(journal.length, 1, "битый shareId — и календарь не качаем");

  // Нажатие «Следить за ценой» — POST /watch с userId как у /message, ответ в чат.
  const watched = [];
  const cbDeps = { send, userId: (id) => userIdOf("токен", id), watch: async (...a) => (watched.push(a), { ok: true, totalRub: 17977 }) };
  const cb = { id: "c9", data: `watch:${shareId}`, from: { id: 5 }, message: { chat: { id: 8, type: "private" } } };
  await handleCallback(cb, cbDeps);
  assert.deepEqual(watched, [[userIdOf("токен", 5), 8, shareId]]);
  assert.equal(log.at(-1).text, "Слежу за ценой: раз в сутки проверю пакет и напишу, если он подешевеет. Сейчас — 17 977 ₽.");
  cbDeps.watch = async () => ({ ok: false, error: { code: "not_watchable", message: "За этим пакетом следить нельзя." } });
  await handleCallback(cb, cbDeps);
  assert.equal(log.at(-1).text, "За этим пакетом следить нельзя.");
  cbDeps.watch = async () => ({ ok: false, error: {} });
  await handleCallback(cb, cbDeps);
  assert.equal(log.at(-1).text, "Не получилось подписаться, попробуйте позже");
});
