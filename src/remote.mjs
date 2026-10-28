// Живой режим (DATA_MODE=live): источники — вызовы отдельного сервиса services/live по HTTP.
// Сервис не запущен или упал — ответ данными с причиной, агент не падает и не выдумывает.
export const REMOTE_NAMES = [
  "findCity", "airportCoordinates", "liveFlights", "liveRoundTrips", "liveSchedule", "liveScheduleAbroad", "liveLodging",
  "liveTaxi", "cheapDestinations", "nearestForeignCities", "liveChinaTrains", "liveEuropeTrains", "visaFor", "partnerLinks", "airportCitiesNear",
];
// У этих источников «нет ответа» — null, а не объект с причиной: так их читают вызывающие.
const NULL_ON_FAIL = new Set(["airportCoordinates", "visaFor"]);
// Выдача жилья через Playwright досчитывается до 30 с, с повтором — до минуты с лишним.
const TIMEOUT_MS = 150_000;

export function remoteSources(base = "http://127.0.0.1:3100", { fetchImpl = fetch } = {}) {
  const fail = (name, problem) =>
    NULL_ON_FAIL.has(name) ? null : { problem, say: "Живые источники сейчас недоступны — повтори позже или переключи DATA_MODE=demo.", sourceDown: true };
  return Object.fromEntries(
    REMOTE_NAMES.map((name) => [
      name,
      async (...args) => {
        try {
          const r = await fetchImpl(`${base}/${name}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(args),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
          if (!r.ok) return fail(name, `живой сервис: HTTP ${r.status} на ${name}`);
          return await r.json();
        } catch (e) {
          return fail(name, `живой сервис ${base} недоступен: ${e.message}`);
        }
      },
    ]),
  );
}
