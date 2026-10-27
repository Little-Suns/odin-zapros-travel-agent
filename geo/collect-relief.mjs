// Рельеф вокруг городов с аэропортом — для подбора «в горы» и «на лыжи» (2026-10-27). Горы не меняются, поэтому
// считаем один раз и кладём в репозиторий: на ходу подбор не зависит от сервиса высот. Сервисы точек (Open-Meteo,
// open-elevation, opentopodata) 27.10 не отвечали или резали частоту — поэтому карта высот целиком, локально:
// ETOPO1 (NOAA, сетка 1′ ≈ 1,8 км, весь мир), бинарник grid-registered int16:
//   https://www.ngdc.noaa.gov/mgg/global/relief/ETOPO1/data/ice_surface/grid_registered/binary/etopo1_ice_g_i2.zip
// Распаковать куда угодно вне репозитория (466 МБ) и запустить, ключи не нужны, ~1 мин:
//   node geo/collect-relief.mjs /путь/etopo1_ice_g_i2.bin
// В файл — высота центра и самые высокие клетки в радиусе 50 и 100 км с расстояниями до них: одного радиуса 100 км мало —
// Стамбул (1793 м в 99 км) и Дубай (1341 м в 99 км) выходили «горными». Сетка сглаживает вершины
// (Монблан, Эльбрус — ниже настоящих), поэтому в ответе «горы до N м», а не «высшая точка».
import { readFileSync, writeFileSync } from "node:fs";

const OUT = new URL("./relief.json", import.meta.url);
const CITIES_URL = "https://api.travelpayouts.com/data/ru/cities.json";
const RADIUS_KM = 100;
const NEAR_KM = 50;
// ETOPO1 grid-registered: 10801 строк с 90° с. ш. на юг, 21601 столбец с −180° на восток, шаг 1′, int16 little-endian.
const ROWS = 10801;
const COLS = 21601;
const PER_DEGREE = 60;

const dem = readFileSync(process.argv[2] ?? "");
if (dem.length !== ROWS * COLS * 2) throw new Error(`ожидался ETOPO1 ${ROWS}×${COLS} int16, а файл ${dem.length} байт`);
const cell = (row, col) => dem.readInt16LE((row * COLS + col) * 2);
const rowOf = (lat) => Math.round((90 - lat) * PER_DEGREE);
const colOf = (lon) => ((Math.round((lon + 180) * PER_DEGREE) % (COLS - 1)) + (COLS - 1)) % (COLS - 1);
const R = 6371;
const km = (a, b) => {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

const cities = (await (await fetch(CITIES_URL)).json()).filter(
  (c) => c.has_flightable_airport === true && typeof c.coordinates?.lat === "number" && typeof c.coordinates?.lon === "number",
);
const out = {};
for (const c of cities) {
  const at = c.coordinates;
  const center = cell(rowOf(at.lat), colOf(at.lon));
  const dLat = RADIUS_KM / 111.2;
  const dLon = RADIUS_KM / (111.2 * Math.max(Math.cos((at.lat * Math.PI) / 180), 0.05));
  let top = { h: center, km: 0 };
  let near = { h: center, km: 0 };
  for (let r = Math.max(0, rowOf(at.lat + dLat)); r <= Math.min(ROWS - 1, rowOf(at.lat - dLat)); r += 1) {
    const lat = 90 - r / PER_DEGREE;
    for (let lon = at.lon - dLon; lon <= at.lon + dLon; lon += 1 / PER_DEGREE) {
      const h = cell(r, colOf(lon));
      if (h <= near.h) continue;
      const d = km(at, { lat, lon });
      if (d <= NEAR_KM) near = { h, km: Math.round(d) };
      if (h > top.h && d <= RADIUS_KM) top = { h, km: Math.round(d) };
    }
  }
  out[c.code] = [center, near.h, near.km, top.h, top.km];
}
writeFileSync(
  OUT,
  JSON.stringify({
    source: "ETOPO1 (NOAA, сетка 1′), города с аэропортом — справочник Travelpayouts",
    collectedAt: new Date().toISOString().slice(0, 10),
    fields: ["высота центра, м", `самая высокая клетка в радиусе ${NEAR_KM} км, м`, "км до неё", `то же в радиусе ${RADIUS_KM} км, м`, "км до неё"],
    cities: out,
  }),
);
console.log(`готово: ${Object.keys(out).length} городов → geo/relief.json`);
