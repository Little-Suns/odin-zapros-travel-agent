// Telegram-бот (веха 12, решение автора 2026-10-26: делает то же, что сайт): адаптер к контракту docs/backend-contract.md.
// Отдельный процесс — забирает сообщения длинным опросом и шлёт их в POST /message работающего сервера; логику агента не
// знает и не меняет. Текст — из reply, варианты ответа — кнопками, пакет — отдельным сообщением со ссылками.
// Отправляем без parse_mode: названия из источников попадают в текст и не должны превращаться в разметку.
//
//   node --env-file=.env src/server.mjs      — сервер агента
//   node --env-file=.env src/telegram.mjs    — бот; адрес сервера — AGENT_URL, по умолчанию http://localhost:3000
import { createHash } from "node:crypto";
import { botKey } from "./auth.mjs";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TG = "https://api.telegram.org/bot";
const LIMIT = 4096; // предел длины сообщения Telegram
const COMPONENTS = { transport_out: "Дорога туда", transport_back: "Дорога обратно", lodging: "Жильё", local_transport: "Местный транспорт", day_plan: "План" };
const rub = (n) => `${Math.round(n).toLocaleString("ru-RU")} ₽`;

export const START_TEXT =
  "Опишите поездку одним сообщением — откуда, куда или «к морю», когда, на сколько и кто едет. Соберу дорогу, жильё и доезд " +
  "с ценами и ссылками на источники. Например: «Из Москвы в Казань 21 ноября на 2 ночи вдвоём». Новый разговор — /new.";

/**
 * userId для памяти между разговорами — хэш от токена бота и id пользователя: входа нет, и голый id Telegram позволил бы
 * любому открыть или стереть чужой профиль через POST /message (ревью 2026-10-26).
 */
export const userIdOf = (token, telegramUserId) => `tg-${createHash("sha256").update(`${token}:${telegramUserId}`).digest("hex").slice(0, 32)}`;

// Как в веб-карточке: у кэша билетов — дата обновления без часов (решение автора 2026-09-14), у остального — время проверки.
export function stampText(checkedAt) {
  if (!checkedAt) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(checkedAt)) return `кэш обновлён ${checkedAt.slice(8, 10)}.${checkedAt.slice(5, 7)}`;
  const t = new Date(checkedAt);
  if (Number.isNaN(t.getTime())) return "";
  const msk = t.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  return `проверено ${msk} МСК`;
}

/** Карточка пакета текстом: части, суммы, время проверки и ссылки, справочные пункты вне суммы — как карточка веб-чата. */
export function packageText(pkg) {
  const line = (b, price) => {
    const stamp = stampText(b.checkedAt);
    return `${COMPONENTS[b.component] ?? b.component}: ${b.title} — ${price}${stamp ? ` (${stamp})` : ""}${b.sourceUrl ? `\nПроверить сейчас: ${b.sourceUrl}` : ""}`;
  };
  const parts = (pkg?.breakdown ?? []).map((b) => line(b, rub(b.rub)));
  const reference = (pkg?.reference ?? []).map((b) => line(b, typeof b.rub === "number" ? `${rub(b.rub)}, вне суммы` : "вне суммы"));
  if (parts.length + reference.length === 0) return "";
  return [`Пакет поездки`, ...parts, `Итого: ${rub(pkg.totalRub)}`, ...(reference.length ? ["Справочно:", ...reference] : [])].join("\n\n");
}

/** Текст — по абзацам на сообщения не длиннее предела Telegram; абзац длиннее предела режется. */
export function chunks(text, limit = LIMIT) {
  const out = [];
  for (const part of String(text ?? "").split("\n\n")) {
    const last = out.at(-1);
    if (last !== undefined && last.length + 2 + part.length <= limit) out[out.length - 1] = `${last}\n\n${part}`;
    else for (let i = 0; i < Math.max(part.length, 1); i += limit) out.push(part.slice(i, i + limit));
  }
  return out.filter(Boolean);
}

/**
 * Одно входящее сообщение → ответы бота. post(sessionId, text, userId) — POST /message, send(chatId, text, extra) — отправка,
 * session(chatId, fresh) — текущий разговор чата (fresh — начать новый), userId(telegramUserId) — ключ памяти.
 * Ошибки сервера — сетевой сбой, а не «про поездку» (контракт → «Что обязан знать канал»).
 */
export async function handleMessage(msg, { post, send, session = (id) => `tg:${id}`, userId = () => undefined }) {
  const chatId = msg?.chat?.id;
  const text = typeof msg?.text === "string" ? msg.text.trim() : "";
  if (!chatId) return;
  if (!text) return send(chatId, "Я понимаю только текст — опишите поездку словами.", {});
  if (text === "/start" || text === "/help") return send(chatId, START_TEXT, {});
  // Чат в Telegram один на всю жизнь — новый разговор (и предложение прошлых условий) начинается по /new.
  if (text === "/new") {
    session(chatId, true);
    return send(chatId, "Начинаем новый разговор. Опишите поездку.", { reply_markup: { remove_keyboard: true } });
  }
  // Только личный чат: аккаунт — пользователь Telegram, а в группе разговор общий, и чужие условия и заказы увидели бы
  // все (ревью 2026-10-26).
  if (msg.chat.type !== "private" || msg.from?.id === undefined) return send(chatId, "Я работаю только в личных сообщениях — напишите мне напрямую.", {});
  const r = await post(session(chatId), text, userId(msg.from.id));
  if (r.status === 409) return send(chatId, "Ещё собираю ответ на прошлое сообщение — подождите немного.", {});
  if (!r.ok) return send(chatId, "Не получилось связаться с агентом. Попробуйте ещё раз чуть позже.", {});
  const { reply, question, package: pkg } = r.body;
  // Вопрос с вариантами: текст — question.text (в reply те же варианты пронумерованы для каналов без кнопок), варианты — кнопками.
  const options = question?.options?.length ? question.options : null;
  const messages = [...chunks(options ? question.text : reply), ...chunks(packageText(pkg))];
  const keyboard = options
    ? { reply_markup: { keyboard: options.map((o) => [{ text: o }]), one_time_keyboard: true, resize_keyboard: true } }
    : { reply_markup: { remove_keyboard: true } };
  for (const [i, m] of messages.entries()) await send(chatId, m, i === messages.length - 1 ? keyboard : {});
}

async function telegram(token, method, body) {
  try {
    const res = await fetch(`${TG}${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    return await res.json();
  } catch (e) {
    return { ok: false, description: e.message };
  }
}

async function main() {
  const token = process.env.TELEGRAM_API_KEY;
  if (!token) {
    console.error("Нет TELEGRAM_API_KEY в .env — бот не запущен.");
    process.exit(1);
  }
  const agent = process.env.AGENT_URL ?? "http://localhost:3000";
  // Telegram отвечает ok: false и на 429 — ждём retry_after и повторяем; не вышло — в журнал, а не молча (ревью 2026-10-26).
  const send = async (chatId, text, extra) => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const r = await telegram(token, "sendMessage", { chat_id: chatId, text, disable_web_page_preview: true, ...extra });
      if (r.ok) return r;
      if (attempt === 3 || !r.parameters?.retry_after) {
        console.error(`чат ${chatId}: сообщение не доставлено — ${r.description}`);
        return r;
      }
      await new Promise((ok) => setTimeout(ok, r.parameters.retry_after * 1000));
    }
  };
  const post = async (sessionId, text, userId) => {
    try {
      // Ход агента бывает долгим — живой поиск и несколько обращений к модели; контракт советует несколько минут.
      const res = await fetch(`${agent}/message`, {
        method: "POST",
        // Сервер пускает бота по ключу от его токена: аккаунт — хэш пользователя Telegram (docs/backend-contract.md → «Вход»).
        headers: { "Content-Type": "application/json", "X-Bot-Key": botKey(token) },
        body: JSON.stringify({ sessionId, text, userId }),
        signal: AbortSignal.timeout(10 * 60_000),
      });
      return { ok: res.ok, status: res.status, body: res.ok ? await res.json() : null };
    } catch {
      return { ok: false, status: 0, body: null };
    }
  };
  // Разговор чата: после /new — новый sessionId. Хранится в data/ — иначе после перезапуска бота «новый» разговор
  // вернулся бы к старой истории, которую сервер держит сутки (ревью 2026-10-26).
  const file = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "telegram-sessions.json");
  let saved = {};
  try {
    saved = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // нет файла или битый — все чаты в разговоре по умолчанию
  }
  const sessions = new Map(Object.entries(saved));
  const session = (chatId, fresh = false) => {
    if (fresh) {
      sessions.set(String(chatId), `tg:${chatId}:${Date.now()}`);
      // Сутки — как хранит историю сервер: старше разговор уже стёрт, и сопоставление ни к чему.
      // ponytail: срок — от /new, а не от последнего сообщения; разговор длиннее суток начнётся заново.
      for (const [k, v] of sessions) if (Date.now() - Number(v.split(":")[2]) > 24 * 3_600_000) sessions.delete(k);
      try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(sessions)));
        renameSync(`${file}.tmp`, file); // целиком или никак: оборванная запись не стирает прежние разговоры
      } catch (e) {
        console.error(`разговоры чатов не сохранены: ${e.message}`);
      }
    }
    return sessions.get(String(chatId)) ?? `tg:${chatId}`;
  };
  // Сообщения одного чата — по очереди (сервер всё равно не начнёт второй ход, пока идёт первый), разных чатов — параллельно.
  const queues = new Map();
  const enqueue = (msg, done) => {
    const id = msg.chat?.id;
    const typing = () => telegram(token, "sendChatAction", { chat_id: id, action: "typing" });
    const run = (queues.get(id) ?? Promise.resolve()).then(async () => {
      typing();
      const timer = setInterval(typing, 4_000); // «печатает…» гаснет через 5 с — обновляем, пока идёт ход
      try {
        await handleMessage(msg, { post, send, session, userId: (id) => userIdOf(token, id) });
      } catch (e) {
        console.error(`чат ${id}: ${e.message}`);
      } finally {
        clearInterval(timer);
        done();
      }
    });
    queues.set(id, run);
  };
  console.log(`бот слушает Telegram, агент — ${agent}`);
  // Сообщение подтверждаем Telegram только после ответа на него: упадёт бот посреди долгого хода — Telegram пришлёт его снова
  // (ревью 2026-10-26). Пока ответ не готов, getUpdates возвращает его же без ожидания — пропускаем уже взятые и ждём.
  // ponytail: пока висит один долгий ход, Telegram отдаёт не больше 100 сообщений с него — при сотне новых за ход остальные
  // чаты ждут; для защиты хватит, иначе — хранить незавершённые на диске и подтверждать всё сразу.
  let offset = 0;
  let next = 0;
  const pending = new Set();
  for (;;) {
    const r = await telegram(token, "getUpdates", { offset, timeout: 30, allowed_updates: ["message"] });
    if (!r.ok) {
      console.error(`getUpdates: ${r.description}`);
      await new Promise((ok) => setTimeout(ok, 3_000));
      continue;
    }
    const fresh = r.result.filter((u) => u.update_id >= next);
    for (const u of fresh) {
      next = u.update_id + 1;
      pending.add(u.update_id);
      const done = () => pending.delete(u.update_id);
      if (u.message) enqueue(u.message, done);
      else done();
    }
    offset = pending.size > 0 ? Math.min(...pending) : next;
    if (fresh.length === 0 && r.result.length > 0) await new Promise((ok) => setTimeout(ok, 2_000));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
