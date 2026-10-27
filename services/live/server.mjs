// Живой сервис: все источники, которым нужны ключи или чтение страниц (Playwright), отдельным процессом.
// Решение автора 2026-10-26: агент по умолчанию работает на демо-базе Сочи, а живые источники включаются
// DATA_MODE=live в .env агента и запуском этого сервиса — под ответственность того, кто его запускает.
// Протокол: POST /<имя источника>, тело — массив аргументов в JSON, ответ — результат в JSON (ошибка — данными).
import { createServer } from "node:http";
import * as live from "./live.mjs";

// Только то, что агент вызывает как источник; служебные функции live.mjs наружу не торчат.
export const SOURCE_NAMES = [
  "findCity", "airportCoordinates", "liveFlights", "liveRoundTrips", "liveSchedule", "liveScheduleAbroad", "liveLodging",
  "liveTaxi", "cheapDestinations", "nearestForeignCities", "liveChinaTrains", "liveEuropeTrains", "visaFor", "partnerLinks", "airportCitiesNear",
];
const MAX_BODY = 64 * 1024;

export async function call(name, args) {
  if (!SOURCE_NAMES.includes(name)) return { status: 404, body: { problem: `нет источника ${name}` } };
  if (!Array.isArray(args)) return { status: 400, body: { problem: "тело — массив аргументов" } };
  try {
    return { status: 200, body: (await live[name](...args)) ?? null };
  } catch (e) {
    return { status: 200, body: { problem: `${name}: ${String(e.message).split("\n")[0]}`, say: "Живой источник сбоит — повтори чуть позже." } };
  }
}

if (import.meta.main) {
  const port = Number(process.env.LIVE_PORT) || 3100;
  createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > MAX_BODY) req.destroy();
    });
    req.on("end", async () => {
      let args;
      try {
        args = JSON.parse(raw || "[]");
      } catch {
        args = null;
      }
      const health = req.method === "GET" && req.url === "/health";
      const { status, body } = health ? { status: 200, body: { status: "ok" } } : req.method === "POST" ? await call(req.url.slice(1), args) : { status: 405, body: { problem: "только POST" } };
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
    });
    // Входа у сервиса нет — по умолчанию только локальный адрес; в Docker LIVE_HOST=0.0.0.0, порт наружу не пробрасывается.
  }).listen(port, process.env.LIVE_HOST || "127.0.0.1", () => console.log(`живой сервис слушает ${process.env.LIVE_HOST || "127.0.0.1"}:${port}`));
}
