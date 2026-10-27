// Пакет поездки в календарь (решение автора 2026-10-27: файл .ics в вебе и Telegram). Формат — RFC 5545, без зависимостей.
// События берутся из предложений пакета: дорога — по времени отправления и прибытия, жильё — днями заезда и выезда.

/** События поездки из предложений пакета; предложение без дат (такси, план) в календарь не идёт. */
export function calendarOf(offers) {
  const events = [];
  for (const o of offers) {
    if (typeof o?.departAt === "string" && typeof o?.arriveAt === "string") {
      events.push({ title: String(o.title ?? "Дорога"), start: o.departAt, end: o.arriveAt });
    } else if (o?.component === "lodging" && /^\d{4}-\d{2}-\d{2}$/.test(o.priceCovers?.checkIn ?? "") && /^\d{4}-\d{2}-\d{2}$/.test(o.priceCovers?.checkOut ?? "")) {
      events.push({ title: `Жильё: ${o.title ?? ""}`.trim(), start: o.priceCovers.checkIn, end: o.priceCovers.checkOut, allDay: true });
    }
  }
  return events;
}

// Текст из источника: спецсимволы ICS экранируются, переводы строк — в «\n», чтобы название не стало новым полем файла.
const esc = (s) => String(s).replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\r?\n|\r/g, "\\n");
// Время с поясом — в UTC («Z»): так его поймёт любой календарь. Без пояса — «плавающее», как написано в источнике.
const stamp = (iso) => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return `;VALUE=DATE:${iso.replace(/-/g, "")}`;
  const t = Date.parse(iso);
  if (/(Z|[+-]\d{2}:\d{2})$/.test(iso) && !Number.isNaN(t)) return `:${new Date(t).toISOString().replace(/[-:]|\.\d{3}/g, "")}`;
  return `:${iso.slice(0, 19).replace(/[-:]/g, "")}`;
};
// Строки длиннее 75 октетов переносятся (RFC 5545, 3.1); режем по символам, чтобы не разорвать кириллицу посередине.
const fold = (line) => {
  const out = [];
  let cur = "";
  for (const ch of line) {
    if (Buffer.byteLength(cur + ch) > 75) {
      out.push(cur);
      cur = " ";
    }
    cur += ch;
  }
  return [...out, cur].join("\r\n");
};

/** Файл календаря; uid — общий корень для событий одного пакета (повторный импорт обновит, а не задвоит). */
export function icsText(events, uid) {
  const now = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//O!din zapros//RU", "CALSCALE:GREGORIAN"];
  events.forEach((e, i) => {
    lines.push("BEGIN:VEVENT", `UID:${uid}-${i}@odin-zapros`, `DTSTAMP:${now}`, `DTSTART${stamp(e.start)}`, `DTEND${stamp(e.end)}`, `SUMMARY:${esc(e.title)}`, "END:VEVENT");
  });
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}
