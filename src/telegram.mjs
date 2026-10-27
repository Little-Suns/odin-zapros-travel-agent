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

// Подписи шагов — как в ходе работы веб-чата.
const TOOL_LABELS = {
  plan_trip: "Сборка поездки", find_tickets: "Поиск дороги", find_lodging: "Поиск жилья", suggest_destinations: "Подбор направлений",
  book_trip: "Оформление", manage_order: "Заказ", ask_user: "Уточняющий вопрос", forget_me: "Память",
};
const MARK = { ok: "✓", warning: "⚠️", error: "✕" };
/** Строка хода работы из события /stream; служебное «Ход N: обращаюсь к модели» не показываем. */
export function stepOf(event) {
  if (event?.type === "tool") return `${MARK[event.status] ?? "•"} ${TOOL_LABELS[event.name] ?? event.name}`;
  if (event?.type === "progress" && typeof event.message === "string" && !/^Ход \d+/.test(event.message)) return `• ${event.message}`;
  return null;
}
/**
 * Сообщение о ходе работы (просьба автора 2026-10-26: в Telegram видно, что делает бот, а в конце ход сворачивается).
 * Пока идёт — последние шаги; в конце — «Ход работы» и шаги в раскрывающейся цитате (expandable_blockquote, Bot API 7.4).
 * Смещения сущностей — в UTF-16, как длина строки JS. Шагов нет — null: сообщение удаляется.
 */
export function statusText(steps, done) {
  if (!done) return { text: ["⏳ Работаю над запросом…", ...steps.slice(-6)].join("\n") };
  if (steps.length === 0) return null;
  const head = `Ход работы — шагов: ${steps.length}`;
  const body = steps.join("\n");
  return { text: `${head}\n${body}`, entities: [{ type: "expandable_blockquote", offset: head.length + 1, length: body.length }] };
}

// Меню inline-кнопками вместо слэш-команд (просьба автора 2026-10-26); style — цвет кнопки, Bot API 9.4.
const EXAMPLES = [
  "Хочу к тёплому морю в декабре на неделю, вылет из Москвы",
  "Из Москвы в Казань на выходные вдвоём",
  "Командировка в Новосибирск на три ночи из Москвы, гостиница с завтраком",
];
export const MENU = {
  inline_keyboard: [
    [{ text: "🧳 Новая поездка", callback_data: "new", style: "primary" }],
    [{ text: "🌴 К морю в декабре", callback_data: "ex:0" }, { text: "🏛 Выходные в Казани", callback_data: "ex:1" }],
    [{ text: "💼 Командировка", callback_data: "ex:2" }],
    [{ text: "🧹 Забыть мои данные", callback_data: "forget", style: "danger" }],
  ],
};

export const START_TEXT =
  "Опишите поездку одним сообщением — откуда, куда или «к морю», когда, на сколько и кто едет. Соберу дорогу, жильё и доезд " +
  "с ценами и ссылками на источники. Например: «Из Москвы в Казань 21 ноября на 2 ночи вдвоём». Или выберите ниже.";

/**
 * userId для памяти между разговорами — хэш от токена бота и id пользователя: входа нет, и голый id Telegram позволил бы
 * любому открыть или стереть чужой профиль через POST /message (ревью 2026-10-26).
 */
export const userIdOf = (token, telegramUserId) => `tg-${createHash("sha256").update(`${token}:${telegramUserId}`).digest("hex").slice(0, 32)}`;

// Как в веб-карточке: у кэша билетов — дата обновления без часов (решение автора 2026-10-25), у остального — время проверки.
export function stampText(checkedAt, demo = false) {
  if (!checkedAt) return "";
  if (demo && /^\d{4}-\d{2}-\d{2}/.test(checkedAt)) return `демо-данные от ${checkedAt.slice(8, 10)}.${checkedAt.slice(5, 7)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(checkedAt)) return `кэш обновлён ${checkedAt.slice(8, 10)}.${checkedAt.slice(5, 7)}`;
  const t = new Date(checkedAt);
  if (Number.isNaN(t.getTime())) return "";
  const msk = t.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  return `проверено ${msk} МСК`;
}

/** Карточка пакета текстом: части, суммы, время проверки и ссылки, справочные пункты вне суммы — как карточка веб-чата. */
export function packageText(pkg) {
  const line = (b, price) => {
    const stamp = stampText(b.checkedAt, b.demo);
    // Название из источника — без знаков разметки: карточка идёт через formatted, и чужое «[текст](адрес)» стало бы ссылкой.
    const title = String(b.title ?? "").replace(/[[\]*`|#]/g, "");
    const link = b.sourceUrl ? `\n[проверить сейчас](${b.sourceUrl})` : "";
    return `**${COMPONENTS[b.component] ?? b.component}** — ${price}\n${title}${stamp ? `\n*${stamp}*` : ""}${link}`;
  };
  const parts = (pkg?.breakdown ?? []).map((b) => line(b, rub(b.rub)));
  const reference = (pkg?.reference ?? []).map((b) => line(b, typeof b.rub === "number" ? `${rub(b.rub)}, вне суммы` : "вне суммы"));
  if (parts.length + reference.length === 0) return "";
  return [`🧳 **Пакет поездки**`, ...parts, `💰 **Итого: ${rub(pkg.totalRub)}**`, ...(reference.length ? ["**Справочно:**", ...reference] : [])].join("\n\n");
}

/**
 * Разметка ответа модели — сущностями Telegram, а не parse_mode (просьба автора 2026-10-26: **жирный** приходил звёздочками).
 * Сущности не ломаются от «<», «_» и прочего в названиях из источников, как сломался бы HTML или MarkdownV2.
 * Смещения — в UTF-16, как индексы строки JS.
 */
export function formatted(text) {
  // Полотно читать тяжело (отзыв автора 2026-10-26): таблиц в Telegram нет — строки ячеек через «·», разделитель таблицы
  // выбрасываем; пункты списка — «•». Как renderMarkdown веб-чата.
  text = String(text ?? "")
    .split("\n")
    .filter((l) => !/^\s*\|[\s|:-]+\|\s*$/.test(l))
    .map((l) => (/^\s*\|.*\|\s*$/.test(l) ? l.split("|").map((c) => c.trim()).filter(Boolean).join(" · ") : l.replace(/^(\s*)[-*]\s+/, "$1• ")))
    .join("\n");
  let out = "";
  const entities = [];
  const re = /\*\*([^*\n]+)\*\*|`([^`\n]+)`|^#{1,6}\s+(.+)$|\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)|(https?:\/\/[^\s<>"]+)|(?<![*\p{L}\d])\*(?![\s*])([^*\n]+?)(?<!\s)\*(?![*\p{L}\d])/gmu;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    out += text.slice(last, m.index);
    last = re.lastIndex;
    let inner;
    let entity;
    if (m[4] !== undefined) [inner, entity] = [m[4].replace(/\*\*/g, ""), { type: "text_link", url: m[5] }];
    else if (m[6] !== undefined) {
      // Адрес источника — короткой ссылкой «проверить», как в веб-чате: полный адрес Aviasales — три строки мусора.
      // Хвостовая пунктуация — не часть адреса; «)» — только непарная: у адреса бывают свои скобки (ревью Codex).
      let url = m[6];
      for (;;) {
        const cut = url.replace(/[.,;:!?]+$/, "");
        const unpaired = cut.endsWith(")") && cut.split("(").length < cut.split(")").length;
        if (cut === url && !unpaired) break;
        url = unpaired ? cut.slice(0, -1) : cut;
      }
      last -= m[6].length - url.length; // отрезанное — обычным текстом
      [inner, entity] = ["проверить", { type: "text_link", url }];
    } else if (m[7] !== undefined) [inner, entity] = [m[7], { type: "italic" }];
    else [inner, entity] = [m[3] !== undefined ? m[3].replace(/\*\*/g, "") : m[1] ?? m[2], { type: m[2] !== undefined ? "code" : "bold" }]; // внутри `кода` звёздочки — буквально
    entities.push({ ...entity, offset: out.length, length: inner.length });
    out += inner;
  }
  return { text: out + text.slice(last), entities };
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
export async function handleMessage(msg, deps) {
  const { post, send, session = (id) => `tg:${id}`, userId = () => undefined, track, transcribe } = deps;
  const chatId = msg?.chat?.id;
  let text = typeof msg?.text === "string" ? msg.text.trim() : "";
  if (!chatId) return;
  // Голосовое (просьба автора 2026-10-26) — в текст и дальше как обычное сообщение; распознанное показываем, чтобы ошибку
  // распознавания было видно сразу. Только в личном чате: в группе бот не работает, а распознавание платное.
  if (!text && msg.voice && transcribe && msg.chat.type === "private") {
    if (msg.voice.duration > VOICE_MAX_S) return send(chatId, `Голосовое длиннее ${VOICE_MAX_S / 60} минут — скажите короче или напишите текстом.`, {});
    const heard = await transcribe(msg.voice.file_id);
    if (!heard.text) return send(chatId, `Не разобрал голосовое: ${heard.problem}. Попробуйте ещё раз или напишите текстом.`, {});
    text = heard.text;
    for (const part of chunks(`🎙 ${text}`)) await send(chatId, part, {});
  }
  if (!text) return send(chatId, "Я понимаю текст и голосовые — опишите поездку словами.", {});
  if (text === "/start" || text === "/help" || text === "/menu") return send(chatId, START_TEXT, { reply_markup: MENU });
  // Чат в Telegram один на всю жизнь — новый разговор (и предложение прошлых условий) начинается по /new.
  if (text === "/new") {
    session(chatId, true);
    return send(chatId, "Начинаем новый разговор. Опишите поездку.", { reply_markup: { remove_keyboard: true } });
  }
  // Только личный чат: аккаунт — пользователь Telegram, а в группе разговор общий, и чужие условия и заказы увидели бы
  // все (ревью 2026-10-26).
  if (msg.chat.type !== "private" || msg.from?.id === undefined) return send(chatId, "Я работаю только в личных сообщениях — напишите мне напрямую.", {});
  const sid = session(chatId);
  const uid = userId(msg.from.id);
  // Ход работы — по /stream, открытому до POST: у потока нет буфера (контракт), иначе первые шаги потеряются.
  const live = track?.(chatId, sid, uid);
  await live?.connected;
  const r = await post(sid, text, uid);
  // Статус сворачивается параллельно с ответом: зависшая правка Telegram не должна задерживать сам ответ.
  // В фоне: ни ответ, ни подтверждение сообщения Telegram от неё не зависят — перезапуск не повторит отвеченный ход.
  live?.finish().catch(() => {});
  if (r.status === 409) return send(chatId, "Ещё собираю ответ на прошлое сообщение — подождите немного.", {});
  if (!r.ok) return send(chatId, "Не получилось связаться с агентом. Попробуйте ещё раз чуть позже.", {});
  const { reply, question, package: pkg } = r.body;
  // Вопрос с вариантами: текст — question.text (в reply те же варианты пронумерованы для каналов без кнопок), варианты — кнопками.
  const options = question?.options?.length ? question.options : null;
  // Режем до разметки: ** не переходят через абзац, а смещения сущностей считаются уже внутри своего сообщения.
  const messages = [...chunks(options ? question.text : reply).map(formatted), ...chunks(packageText(pkg)).map(formatted)];
  const keyboard = options
    ? { reply_markup: { keyboard: options.map((o) => [{ text: o }]), one_time_keyboard: true, resize_keyboard: true } }
    : { reply_markup: { remove_keyboard: true } };
  // Reply-клавиатура — на последнем сообщении текста: у сообщения один reply_markup, и inline-кнопки ниже её не заменят —
  // reply-клавиатура живёт до следующей remove_keyboard, а не до следующего сообщения.
  for (const [i, m] of messages.entries()) {
    await send(chatId, m.text, { ...(m.entities.length ? { entities: m.entities } : {}), ...(i === messages.length - 1 ? keyboard : {}) });
  }
  await packageExtras(chatId, pkg, deps);
}

const SHARE_ID = /^[0-9a-f]{32}$/;

/**
 * После пакета (решение автора 2026-10-27): кнопки «следить за ценой» и «поделиться» и файл календаря.
 * Сбой файла — в журнал: ответ пользователь уже получил, и календарь его не ломает.
 */
async function packageExtras(chatId, pkg, { send, publicUrl, ics, sendDocument, log = console.error }) {
  const shareId = pkg?.shareId;
  if (typeof shareId !== "string" || !SHARE_ID.test(shareId)) return;
  const base = typeof publicUrl === "string" && publicUrl.startsWith("https://") ? publicUrl.replace(/\/+$/, "") : null;
  const buttons = [
    ...(pkg.watchable === true ? [{ text: "🔔 Следить за ценой", callback_data: `watch:${shareId}` }] : []),
    ...(base ? [{ text: "🔗 Поделиться", url: `${base}/p/${shareId}` }] : []),
  ];
  if (buttons.length) await send(chatId, "Что дальше с этим пакетом?", { reply_markup: { inline_keyboard: [buttons] } });
  if (!Array.isArray(pkg.calendar) || pkg.calendar.length === 0 || !ics || !sendDocument) return;
  try {
    const file = await ics(shareId);
    if (!file.bytes) return log(`чат ${chatId}: календарь не скачан — ${file.problem}`);
    const r = await sendDocument(chatId, file.bytes, "poezdka.ics", "В календарь: дорога и заселение");
    if (!r?.ok) log(`чат ${chatId}: календарь не отправлен — ${r?.description}`);
  } catch (e) {
    log(`чат ${chatId}: календарь не отправлен — ${e.message}`);
  }
}

/** Нажатие inline-кнопки — как сообщение пользователя: новый разговор, пример запроса, «забудь» или слежение за ценой пакета. */
export async function handleCallback(cb, deps) {
  await deps.answer?.(cb.id);
  const chat = cb.message?.chat;
  if (!chat) return;
  const as = (text) => handleMessage({ chat, from: cb.from, text }, deps);
  if (cb.data === "new") return as("/new");
  if (cb.data === "forget") return as("Забудь мои прошлые данные");
  const shareId = cb.data?.match(/^watch:([0-9a-f]{32})$/)?.[1];
  if (shareId) {
    // Подписка — на аккаунт пользователя Telegram, как память: в группе разговор общий (см. handleMessage).
    if (chat.type !== "private" || cb.from?.id === undefined || !deps.watch) return deps.send(chat.id, "Следить за ценой можно только в личных сообщениях.", {});
    const r = await deps.watch((deps.userId ?? (() => undefined))(cb.from.id), chat.id, shareId);
    if (r?.ok) return deps.send(chat.id, `Слежу за ценой: раз в сутки проверю пакет и напишу, если он подешевеет.${typeof r.totalRub === "number" ? ` Сейчас — ${rub(r.totalRub)}.` : ""}${typeof r.note === "string" ? ` ${r.note.slice(0, 300)}` : ""}`, {});
    const reason = typeof r?.error?.message === "string" && r.error.message.trim() ? r.error.message.trim().slice(0, 500) : "Не получилось подписаться, попробуйте позже";
    return deps.send(chat.id, reason, {});
  }
  const example = EXAMPLES[Number(cb.data?.match(/^ex:(\d)$/)?.[1])];
  if (example) {
    await deps.send(chat.id, `→ ${example}`, {});
    return as(example);
  }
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

const VOICE_MAX_S = 180; // ponytail: описание поездки укладывается в минуту; длиннее — скорее ошибка, а распознавание платное

/** Голосовое в текст: файл из Telegram → whisper-1 на том же шлюзе bothub и том же ключе. Сбой — причиной, а не исключением. */
export async function transcribe(token, fileId, { fetchImpl = fetch, apiKey = process.env.BOTHUB_API_KEY } = {}) {
  if (!apiKey) return { problem: "нет ключа модели" };
  try {
    const file = await (await fetchImpl(`${TG}${token}/getFile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file_id: fileId }),
      signal: AbortSignal.timeout(30_000),
    })).json();
    if (!file.ok) return { problem: "Telegram не отдал файл" };
    const audio = await fetchImpl(`https://api.telegram.org/file/bot${token}/${file.result.file_path}`, { signal: AbortSignal.timeout(30_000) });
    if (!audio.ok) return { problem: "Telegram не отдал файл" };
    const form = new FormData();
    form.append("model", "whisper-1");
    form.append("language", "ru");
    form.append("file", new Blob([await audio.arrayBuffer()], { type: "audio/ogg" }), "voice.oga");
    const res = await fetchImpl("https://openai.bothub.chat/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    const body = await res.json().catch(() => ({}));
    const text = typeof body.text === "string" ? body.text.trim() : "";
    return res.ok && text ? { text } : { problem: res.ok ? "в записи не слышно слов" : `шлюз распознавания ответил HTTP ${res.status}` };
  } catch (e) {
    return { problem: `сбой сети (${e.message})` };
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
      const r = await telegram(token, "sendMessage", { chat_id: chatId, text, link_preview_options: { is_disabled: true }, ...extra });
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
  // Ход работы в чате: сообщение-статус обновляется по событиям /stream (не чаще раза в 1,5 с — лимиты Telegram),
  // текст ответа модели идёт черновиком sendMessageDraft (Bot API 9.3, всем ботам с 9.5), в конце статус сворачивается.
  const track = (chatId, sid, uid) => {
    const steps = [];
    let msgId = null;
    let lastEdit = 0;
    let draft = "";
    let lastDraft = 0;
    const draftId = 1 + Math.floor(Math.random() * 2 ** 30);
    const created = telegram(token, "sendMessage", { chat_id: chatId, text: statusText([], false).text }).then((r) => (msgId = r.result?.message_id ?? null));
    // Правки — цепочкой, и после finish() ни одна не применяется: иначе запоздавшая «Работаю…» затёрла бы свёрнутый итог.
    let finished = false;
    let edits = Promise.resolve();
    const refresh = () => {
      if (finished || Date.now() - lastEdit < 1_500) return;
      lastEdit = Date.now();
      edits = edits.then(async () => {
        await created;
        if (msgId && !finished) await telegram(token, "editMessageText", { chat_id: chatId, message_id: msgId, text: statusText(steps, false).text });
      });
    };
    let doneResolve;
    const gotDone = new Promise((ok) => (doneResolve = ok));
    const controller = new AbortController();
    let connectedResolve;
    const connected = new Promise((ok) => (connectedResolve = ok));
    (async () => {
      try {
        const res = await fetch(`${agent}/stream?sessionId=${encodeURIComponent(sid)}&userId=${encodeURIComponent(uid)}`, {
          headers: { "X-Bot-Key": botKey(token) },
          signal: controller.signal,
        });
        connectedResolve();
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          buf += decoder.decode(value, { stream: true });
          let cut;
          while ((cut = buf.indexOf("\n\n")) >= 0) {
            const line = buf.slice(0, cut).split("\n").find((l) => l.startsWith("data:"));
            buf = buf.slice(cut + 2);
            if (!line) continue;
            let event;
            try {
              event = JSON.parse(line.slice(5));
            } catch {
              continue;
            }
            // done своего хода — последнее, что нам нужно: события в потоке идут по порядку, дальше — уже следующий ход.
            if (event.type === "done") {
              doneResolve();
              controller.abort();
              return;
            }
            if (event.type === "delta" && typeof event.text === "string") {
              draft += event.text;
              if (Date.now() - lastDraft > 800 && draft.length <= 4096) {
                lastDraft = Date.now();
                telegram(token, "sendMessageDraft", { chat_id: chatId, draft_id: draftId, ...formatted(draft) });
              }
              continue;
            }
            const step = stepOf(event);
            if (step && steps.at(-1) !== step) {
              steps.push(step);
              refresh();
            }
          }
        }
      } catch {
        connectedResolve(); // поток не открылся — ход идёт и без живого статуса
      }
    })();
    return {
      connected: Promise.race([connected, new Promise((ok) => setTimeout(ok, 3_000))]),
      async finish() {
        // POST вернулся раньше, чем поток дочитан: ждём done хода (не дольше 1,5 с), чтобы итог не потерял шаги.
        await Promise.race([gotDone, new Promise((ok) => setTimeout(ok, 1_500))]);
        finished = true;
        controller.abort();
        await edits;
        await created;
        if (!msgId) return;
        const st = statusText(steps, true);
        const r = st
          ? await telegram(token, "editMessageText", { chat_id: chatId, message_id: msgId, text: st.text, entities: st.entities })
          : await telegram(token, "deleteMessage", { chat_id: chatId, message_id: msgId });
        // Не свернулось — в журнал: иначе «где-то цитата, где-то нет» не объяснить (отзыв автора 2026-10-26).
        if (!r.ok) console.error(`чат ${chatId}: ход работы не свернулся — ${r.description}`);
      },
    };
  };
  // Файл календаря пакета — с сервера без входа; сбой — причиной, а не исключением.
  const ics = async (shareId) => {
    try {
      const res = await fetch(`${agent}/p/${shareId}.ics`, { signal: AbortSignal.timeout(30_000) });
      return res.ok ? { bytes: await res.arrayBuffer() } : { problem: `сервер ответил HTTP ${res.status}` };
    } catch (e) {
      return { problem: `сбой сети (${e.message})` };
    }
  };
  // Документ — multipart, как аудио в transcribe(): JSON-телом файл не передать.
  const sendDocument = async (chatId, bytes, name, caption) => {
    try {
      const form = new FormData();
      form.append("chat_id", String(chatId));
      form.append("caption", caption);
      form.append("document", new Blob([bytes], { type: "text/calendar" }), name);
      const res = await fetch(`${TG}${token}/sendDocument`, { method: "POST", body: form, signal: AbortSignal.timeout(60_000) });
      return await res.json();
    } catch (e) {
      return { ok: false, description: e.message };
    }
  };
  // Подписка на цену пакета: тот же ключ бота, что у /message; ошибка сервера — его error, сеть — общей причиной.
  const watch = async (userId, chatId, shareId) => {
    try {
      const res = await fetch(`${agent}/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bot-Key": botKey(token) },
        body: JSON.stringify({ userId, chatId, shareId }),
        signal: AbortSignal.timeout(60_000),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok && body.ok) return { ok: true, totalRub: body.totalRub, note: body.note };
      console.error(`чат ${chatId}: подписка на цену не оформлена — HTTP ${res.status} ${body.error?.code ?? ""}`);
      return { ok: false, error: body.error ?? {} };
    } catch (e) {
      console.error(`чат ${chatId}: подписка на цену не оформлена — ${e.message}`);
      return { ok: false, error: {} };
    }
  };
  // Публичный адрес сайта для «Поделиться»; без него (или не https) кнопки нет — Telegram не примет ссылку на localhost.
  const publicUrl = process.env.PUBLIC_URL;
  const deps = {
    post, send, session, userId: (id) => userIdOf(token, id), track, transcribe: (fileId) => transcribe(token, fileId),
    answer: (id) => telegram(token, "answerCallbackQuery", { callback_query_id: id }), ics, sendDocument, watch, publicUrl,
  };
  await telegram(token, "setMyCommands", {
    commands: [
      { command: "menu", description: "Меню: новая поездка, примеры, забыть данные" },
      { command: "new", description: "Новая поездка" },
    ],
  });
  // Сообщения одного чата — по очереди (сервер всё равно не начнёт второй ход, пока идёт первый), разных чатов — параллельно.
  const queues = new Map();
  const enqueue = (msg, done, handle = () => handleMessage(msg, deps)) => {
    const id = msg.chat?.id;
    const typing = () => telegram(token, "sendChatAction", { chat_id: id, action: "typing" });
    const run = (queues.get(id) ?? Promise.resolve()).then(async () => {
      typing();
      const timer = setInterval(typing, 4_000); // «печатает…» гаснет через 5 с — обновляем, пока идёт ход
      try {
        await handle();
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
    const r = await telegram(token, "getUpdates", { offset, timeout: 30, allowed_updates: ["message", "callback_query"] });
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
      else if (u.callback_query?.message) enqueue(u.callback_query.message, done, () => handleCallback(u.callback_query, deps));
      else done();
    }
    offset = pending.size > 0 ? Math.min(...pending) : next;
    if (fresh.length === 0 && r.result.length > 0) await new Promise((ok) => setTimeout(ok, 2_000));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
