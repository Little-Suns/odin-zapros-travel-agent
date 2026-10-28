// Горнолыжные курорты — для подбора «на лыжи» и «в горы» (2026-10-28). По рельефу у аэропорта Шерегеш и Домбай не видны:
// до них 150–200 км от Новокузнецка и Минвод. Готового открытого списка с российскими курортами нет — Wikidata знает 1776
// курортов, но ни Шерегеша, ни Домбая, ни Розы Хутор; зоны курортов в OpenStreetMap — 74 на всю Россию (проверено 28.10).
// Поэтому список ручной (решение 2026-10-28), а всё остальное — из источников при сборке:
//   подъёмники — OpenStreetMap (Overpass), в радиусе LIFT_RADIUS_M от точки курорта; без подъёмников курорт не попадает в файл;
//   аэропорты-узлы — ближайшие города с аэропортом из справочника Travelpayouts;
//   доезд от узла — маршрут OSRM по дорогам;
//   высота гор у курорта — карта высот ETOPO1, как в geo/collect-relief.mjs: «в горы» — не Хвалынск и не Красное Озеро.
// Запуск, ключи не нужны, ~10 мин (OSRM — по запросу в секунду):  node geo/collect-resorts.mjs /путь/etopo1_ice_g_i2.bin
import { readFileSync, writeFileSync } from "node:fs";

const OUT = new URL("./resorts.json", import.meta.url);
const CITIES_URL = "https://api.travelpayouts.com/data/ru/cities.json";
// 28.10 overpass-api.de и kumi на запрос по радиусу не отвечали минутами; зеркало VK отвечает — оно первым.
const OVERPASS_URLS = ["https://maps.mail.ru/osm/tools/overpass/api/interpreter", "https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
const OSRM = "https://router.project-osrm.org/route/v1/driving";
const HEADERS = { "User-Agent": "odin-zapros/0.1 (travel planning agent)" };
const LIFT_RADIUS_M = 6000;
// Узлы — три самых быстрых по дороге из шести ближайших аэропортов в HUB_KM по прямой: ближайший по прямой бывает за хребтом
// (у Домбая — Сочи, 590 км по дороге, а Минводы — 200), и у ближайшего может не быть рейсов в кэше билетов.
const HUB_KM = 350;
const CANDIDATES = 6;
const HUBS = 3;
const LIFTS = "chair_lift|gondola|cable_car|mixed_lift|drag_lift|t-bar|j-bar|platter|rope_tow";

// [название, страна, широта, долгота, другие названия]. Точка — нижняя станция или центр курорта; проверяется подъёмниками.
// Название — как его ищет Ostrovok (проверено 28.10: «Шерегеш», «Домбай», «Эльбрус», «Горки Город» находит, «Эльбрус (Азау)» — нет):
// по нему агент потом ищет жильё.
const RESORTS = [
  // Россия
  ["Шерегеш", "RU", 52.925, 87.985],
  ["Роза Хутор", "RU", 43.672, 40.297],
  ["Горки Город", "RU", 43.684, 40.265, ["курорт Красная Поляна"]],
  ["Газпром Поляна", "RU", 43.688, 40.315, ["Газпром Лаура", "Альпика"]],
  ["Домбай", "RU", 43.290, 41.625],
  ["Архыз", "RU", 43.530, 41.170, ["Романтик"]],
  ["Эльбрус", "RU", 43.265, 42.480, ["Азау", "Приэльбрусье", "Терскол"]],
  ["Чегет", "RU", 43.245, 42.510],
  ["Ведучи", "RU", 42.685, 45.585],
  ["Цей", "RU", 42.790, 43.910],
  ["Мамисон", "RU", 42.700, 43.790],
  ["Хибины", "RU", 67.650, 33.660, ["Большой Вудъявр"]],
  ["Абзаково", "RU", 53.815, 58.615],
  ["Банное", "RU", 53.585, 58.620, ["Металлург-Магнитогорск"]],
  ["Завьялиха", "RU", 54.774, 58.525],
  ["Солнечная долина", "RU", 55.090, 60.170],
  ["Гора Белая", "RU", 57.660, 59.701],
  ["Губаха", "RU", 58.860, 57.580],
  ["Белокуриха", "RU", 51.990, 84.990],
  ["Манжерок", "RU", 51.830, 85.790],
  ["Ергаки", "RU", 52.825, 93.399],
  ["Бобровый лог", "RU", 55.975, 92.790],
  ["Соболиная", "RU", 51.500, 104.130],
  ["Горный воздух", "RU", 46.970, 142.770],
  ["Игора", "RU", 60.515, 30.210],
  ["Хвалынск", "RU", 52.480, 48.060],
  ["Красное Озеро", "RU", 60.536, 29.745],
  // Кавказ и Средняя Азия
  ["Гудаури", "GE", 42.475, 44.480],
  ["Бакуриани", "GE", 41.750, 43.530],
  ["Тетнулди", "GE", 43.020, 42.810],
  ["Годердзи", "GE", 41.635, 42.500],
  ["Цахкадзор", "AM", 40.530, 44.700],
  ["Шахдаг", "AZ", 41.320, 48.120],
  ["Туфандаг", "AZ", 41.030, 47.860],
  ["Шымбулак", "KZ", 43.130, 77.080, ["Чимбулак"]],
  ["Ак-Булак", "KZ", 43.267, 77.371],
  ["Амирсой", "UZ", 41.490, 70.100],
  ["Чимган", "UZ", 41.550, 70.020, ["Бельдерсай"]],
  ["Каракол", "KG", 42.440, 78.440],
  ["Сафед-Дара", "TJ", 38.854, 69.003],
  // Европа
  ["Шамони", "FR", 45.925, 6.870],
  ["Куршевель", "FR", 45.415, 6.635],
  ["Валь-д'Изер", "FR", 45.450, 6.980],
  ["Валь-Торанс", "FR", 45.300, 6.580],
  ["Альп-д'Юэз", "FR", 45.090, 6.070],
  ["Церматт", "CH", 46.020, 7.750],
  ["Вербье", "CH", 46.100, 7.230],
  ["Санкт-Мориц", "CH", 46.500, 9.840],
  ["Давос", "CH", 46.800, 9.840],
  ["Санкт-Антон", "AT", 47.130, 10.270, ["Сент-Антон"]],
  ["Ишгль", "AT", 47.010, 10.290],
  ["Майрхофен", "AT", 47.170, 11.860, ["Циллерталь"]],
  ["Кицбюэль", "AT", 47.450, 12.390],
  ["Зёльден", "AT", 46.970, 11.010],
  ["Червиния", "IT", 45.935, 7.630],
  ["Кортина-д'Ампеццо", "IT", 46.540, 12.140],
  ["Валь-Гардена", "IT", 46.555, 11.760, ["Сельва"]],
  ["Ливиньо", "IT", 46.540, 10.130],
  ["Гармиш-Партенкирхен", "DE", 47.490, 11.100],
  ["Грандвалира", "AD", 42.540, 1.730, ["Пас-де-ла-Каса"]],
  ["Сьерра-Невада", "ES", 37.095, -3.395],
  ["Банско", "BG", 41.830, 23.480],
  ["Боровец", "BG", 42.270, 23.600],
  ["Пампорово", "BG", 41.650, 24.700],
  ["Ясна", "SK", 48.960, 19.580],
  ["Закопане", "PL", 49.290, 19.950],
  ["Яхорина", "BA", 43.740, 18.570],
  ["Копаоник", "RS", 43.285, 20.820],
  ["Колашин", "ME", 42.850, 19.580],
  ["Попова Шапка", "MK", 42.010, 20.880],
  ["Оре", "SE", 63.400, 13.080],
  ["Леви", "FI", 67.800, 24.810],
  ["Рука", "FI", 66.170, 29.150],
  // Турция и Ближний Восток
  ["Паландёкен", "TR", 39.860, 41.270],
  ["Улудаг", "TR", 40.100, 29.120],
  ["Эрджиес", "TR", 38.550, 35.500],
  ["Сарыкамыш", "TR", 40.330, 42.570],
  ["Мзаар Фарая", "LB", 34.010, 35.850, ["Фарая"]],
  ["Дизин", "IR", 36.060, 51.400],
  ["Укаймеден", "MA", 31.200, -7.860],
  // Азия
  ["Нисеко", "JP", 42.860, 140.690],
  ["Хакуба", "JP", 36.700, 137.850],
  ["Ёнпхён", "KR", 37.640, 128.680],
  ["Ябули", "CN", 44.780, 128.460],
  ["Ваньлун", "CN", 40.960, 115.400, ["Чунли"]],
  ["Гульмарг", "IN", 34.050, 74.380],
  // Америка, Новая Зеландия, Австралия — сезон июнь–сентябрь на юге
  ["Уистлер", "CA", 50.110, -122.950, ["Вистлер"]],
  ["Вейл", "US", 39.640, -106.370],
  ["Аспен", "US", 39.190, -106.820],
  ["Парк-Сити", "US", 40.650, -111.510],
  ["Портильо", "CL", -32.840, -70.130],
  ["Валье-Невадо", "CL", -33.355, -70.250],
  ["Серро-Катедраль", "AR", -41.170, -71.440],
  ["Коронет-Пик", "NZ", -45.000, 168.730],
  ["Тредбо", "AU", -36.500, 148.310],
];

const R = 6371;
const km = (a, b) => {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
// Самая высокая клетка ETOPO1 в TOP_KM от точки курорта (сетка 1′, grid-registered, int16 LE — см. geo/collect-relief.mjs).
const TOP_KM = 8;
const ROWS = 10801;
const COLS = 21601;
const dem = readFileSync(process.argv[2] ?? "");
if (dem.length !== ROWS * COLS * 2) throw new Error(`ожидался ETOPO1 ${ROWS}×${COLS} int16, а файл ${dem.length} байт`);
function topNear({ lat, lon }) {
  const dLat = TOP_KM / 111.2;
  const dLon = TOP_KM / (111.2 * Math.max(Math.cos((lat * Math.PI) / 180), 0.05));
  let top = -Infinity;
  for (let r = Math.round((90 - lat - dLat) * 60); r <= Math.round((90 - lat + dLat) * 60); r += 1) {
    for (let c = Math.round((lon - dLon + 180) * 60); c <= Math.round((lon + dLon + 180) * 60); c += 1) {
      top = Math.max(top, dem.readInt16LE((r * COLS + (((c % (COLS - 1)) + COLS - 1) % (COLS - 1))) * 2));
    }
  }
  return top;
}
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Подъёмники пачкой курортов в одном запросе: по `out count` на курорт, ответы — в том же порядке. Квадрат, а не радиус:
// поиск по радиусу с регулярным выражением публичный Overpass не тянет (минуты на одну точку 28.10).
const box = (lat, lon) => {
  const dLat = LIFT_RADIUS_M / 111_200;
  const dLon = dLat / Math.max(Math.cos((lat * Math.PI) / 180), 0.05);
  return [lat - dLat, lon - dLon, lat + dLat, lon + dLon].map((x) => x.toFixed(4)).join(",");
};
async function liftCounts(list) {
  const out = [];
  for (let i = 0; i < list.length; i += 25) out.push(...(await liftBatch(list.slice(i, i + 25))));
  return out;
}
async function liftBatch(list) {
  const q = `[out:json][timeout:240];${list.map(([, , lat, lon]) => `way["aerialway"~"^(${LIFTS})$"](${box(lat, lon)});out count;`).join("")}`;
  for (const url of OVERPASS_URLS) {
    try {
      const res = await fetch(url, { method: "POST", headers: { ...HEADERS, "Content-Type": "application/x-www-form-urlencoded" }, body: `data=${encodeURIComponent(q)}`, signal: AbortSignal.timeout(260_000) });
      if (!res.ok) continue;
      const counts = (await res.json()).elements.map((e) => Number(e.tags?.ways ?? 0));
      if (counts.length === list.length) return counts;
    } catch {}
  }
  throw new Error("Overpass не ответил ни с одного хоста — подъёмники не проверить");
}

async function road(from, to) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(`${OSRM}/${from.lon},${from.lat};${to.lon},${to.lat}?overview=false`, { headers: HEADERS, signal: AbortSignal.timeout(20_000) });
      if (res.ok) {
        const r = (await res.json()).routes?.[0];
        return r ? { km: Math.round(r.distance / 1000), minutes: Math.round(r.duration / 60) } : null;
      }
    } catch {}
    await pause(2000);
  }
  return null;
}

// Только латинские коды IATA: «БИХ», «ШУШ» в справочнике есть, но в кэше билетов их не бывает.
const airports = (await (await fetch(CITIES_URL)).json()).filter((c) => c.has_flightable_airport === true && /^[A-Z]{3}$/.test(c.code) && typeof c.coordinates?.lat === "number");
const lifts = await liftCounts(RESORTS);
const resorts = [];
const missing = [];
for (const [i, [name, country, lat, lon, aka = []]] of RESORTS.entries()) {
  if (lifts[i] === 0) {
    missing.push(name);
    continue;
  }
  const at = { lat, lon };
  const near = airports
    .map((c) => ({ code: c.code, city: c.name, countryCode: c.country_code, at: c.coordinates, km: km(at, c.coordinates) }))
    .filter((c) => c.km <= HUB_KM)
    .sort((a, b) => a.km - b.km)
    .slice(0, CANDIDATES);
  const hubs = [];
  for (const h of near) {
    const r = await road(h.at, at);
    await pause(1000);
    // Дороги нет (остров, горный хребет без перевала) — это не узел для курорта.
    if (r) hubs.push({ code: h.code, city: h.city, countryCode: h.countryCode, roadKm: r.km, roadMin: r.minutes });
  }
  hubs.sort((a, b) => a.roadMin - b.roadMin).splice(HUBS);
  if (hubs.length === 0) missing.push(`${name} (нет аэропорта с дорогой в ${HUB_KM} км)`);
  else resorts.push({ name, aka, countryCode: country, coordinates: at, lifts: lifts[i], topM: topNear(at), hubs });
  console.log(`${name}: подъёмников ${lifts[i]}, узлы ${hubs.map((h) => `${h.city} ${h.roadKm} км`).join(", ") || "—"}`);
}
writeFileSync(
  OUT,
  JSON.stringify(
    {
      source: "список — вручную; подъёмники — OpenStreetMap (Overpass); узлы — справочник Travelpayouts; доезд — OSRM; высота — ETOPO1",
      collectedAt: new Date().toISOString().slice(0, 10),
      resorts,
    },
    null,
    1,
  ),
);
console.log(`готово: ${resorts.length} курортов → geo/resorts.json${missing.length ? `; не вошли: ${missing.join(", ")}` : ""}`);
