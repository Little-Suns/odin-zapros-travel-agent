// node src/ics.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { calendarOf, icsText } from "./ics.mjs";

test("календарь: дорога по времени в UTC, жильё днями, такси без дат не идёт, название экранировано и перенесено", () => {
  const events = calendarOf([
    { title: "Поезд 102С Москва — Сочи", departAt: "2026-11-21T08:15:00+03:00", arriveAt: "2026-11-22T06:40:00+03:00" },
    { component: "lodging", title: "Отель «Море; горы, ночь»\nBEGIN:VEVENT очень длинное название, чтобы строка перенеслась", priceCovers: { checkIn: "2026-11-22", checkOut: "2026-11-25" } },
    { component: "local_transport", title: "Такси" },
  ]);
  assert.equal(events.length, 2);
  const ics = icsText(events, "abc");
  assert.match(ics, /DTSTART:20261121T051500Z\r\n/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261122\r\nDTEND;VALUE=DATE:20261125/);
  const unfolded = ics.replace(/\r\n /g, "");
  assert.match(unfolded, /Море\\; горы\\, ночь»\\nBEGIN/, "спецсимволы и перевод строки экранированы — новое событие не подсунуть");
  assert.equal(ics.match(/^BEGIN:VEVENT/gm).length, 2);
  for (const line of ics.split("\r\n")) assert.ok(Buffer.byteLength(line) <= 75, `строка длиннее 75 октетов: ${line}`);
});
