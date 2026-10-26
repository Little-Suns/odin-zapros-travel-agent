// Сборка демо-базы Большого Сочи (решение автора 2026-10-26): агент по умолчанию работает на ней, без ключей и без
// чтения страниц. Запуск — один раз, нужны ключи живого сервиса и установленный Chrome (тариф такси):
//   node --env-file=.env demo/collect.mjs
// Что настоящее: города, рейсы и поезда с ценами кэша Aviasales и Tutu на неделю сбора, тариф Яндекс Такси,
// отели и пляжи из OpenStreetMap. Что моделирует код (src/demo.mjs): цены и условия отелей, перенос недели на любую дату.
import { writeFileSync } from "node:fs";
import { airportCoordinates, findCity, liveFlights, liveSchedule, taxiTariffFromPage } from "../services/live/live.mjs";

const OUT = new URL("./sochi.json", import.meta.url);
// Откуда чаще всего едут в Сочи: прямые рейсы или поезда. Краснодар и Ростов — без аэропорта, только земля.
const ORIGINS = ["Москва", "Санкт-Петербург", "Казань", "Екатеринбург", "Новосибирск", "Нижний Новгород", "Самара", "Краснодар", "Ростов-на-Дону"];
const SOCHI = "Сочи";
// Неделя сбора — с понедельника; любой день демо берёт из дня недели с тем же номером.
const WEEK_START = process.argv[2] ?? "2026-11-16";
const BBOX = "43.38,39.05,44.15,40.40"; // от Псоу до Магри и Красной Поляны
const DISTRICTS = ["Сочи", "Адлер", "Хоста", "Лазаревское", "Красная Поляна", "Сириус", "Дагомыс", "Лоо", "Мацеста", "Эсто-Садок", "Кудепста"];
const OVERPASS = "https://overpass-api.de/api/interpreter";
const KEEP_FLIGHTS = 8;

const day = (n) => new Date(Date.parse(WEEK_START) + n * 86_400_000).toISOString().slice(0, 10);
const strip = ({ id, checkedAt, live, foundVia, ...o }) => o;

async function overpass(q) {
  // Без этих заголовков Overpass отвечает 406; User-Agent — только латиницей.
  const headers = { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "odin-zapros/0.1 (travel planning agent)" };
  const r = await fetch(OVERPASS, { method: "POST", headers, body: `data=${encodeURIComponent(`[out:json][timeout:120];${q}`)}`, signal: AbortSignal.timeout(180_000) });
  if (!r.ok) throw new Error(`Overpass HTTP ${r.status}`);
  return (await r.json()).elements;
}

function metres([lon1, lat1], [lon2, lat2]) {
  const rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return Math.round(12_742_000 * Math.asin(Math.sqrt(a)));
}

async function pool(tasks, n = 6) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < tasks.length) { const k = i++; out[k] = await tasks[k](); } }));
  return out;
}

const cities = {};
for (const name of [SOCHI, ...ORIGINS]) {
  const c = await findCity(name);
  if (c.problem) throw new Error(`${name}: ${c.problem}`);
  cities[name] = c;
}

const flights = {};
const schedule = {};
const tasks = [];
for (const origin of ORIGINS) {
  for (const [from, to] of [[origin, SOCHI], [SOCHI, origin]]) {
    const key = `${from}|${to}`;
    flights[key] = {};
    schedule[key] = {};
    for (let n = 0; n < 7; n += 1) {
      const date = day(n);
      const wd = new Date(date).getUTCDay();
      tasks.push(async () => {
        const f = await liveFlights({ from, to, date });
        flights[key][wd] = { date, offers: (f.offers ?? []).sort((a, b) => a.price.amount - b.price.amount).slice(0, KEEP_FLIGHTS).map(strip) };
        const s = await liveSchedule({ from, to, date });
        schedule[key][wd] = { date, offers: (s.offers ?? []).map(strip) };
        console.log(`${key} ${date}: рейсов ${flights[key][wd].offers.length}, расписание ${schedule[key][wd].offers.length}${f.problem ? ` (${f.problem})` : ""}${s.problem ? ` (${s.problem})` : ""}`);
      });
    }
  }
}
await pool(tasks);

const airportCodes = new Set(["AER"]);
for (const byDay of Object.values(flights)) for (const { offers } of Object.values(byDay)) for (const o of offers) airportCodes.add(o.departureAirport).add(o.arrivalAirport);
const airports = {};
for (const code of airportCodes) if (code) airports[code] = await airportCoordinates(code);

const taxi = await taxiTariffFromPage(SOCHI);
if (taxi.problem) throw new Error(`тариф такси: ${taxi.problem}`);

const RANK = ["city", "town", "suburb", "village", "quarter", "hamlet"];
const places = (await overpass(`node["place"]["name"~"^(${DISTRICTS.join("|")})$"](${BBOX});out;`))
  .filter((p) => DISTRICTS.includes(p.tags.name))
  // У одного названия бывает несколько точек (Сочи — город и посёлок рядом): берём самую «крупную».
  .sort((a, b) => RANK.indexOf(a.tags.place) - RANK.indexOf(b.tags.place))
  .reduce((acc, p) => ((acc[p.tags.name] ??= [p.lon, p.lat]), acc), {});

const beaches = (await overpass(`nwr["natural"="beach"](${BBOX});out center;`)).map((b) => [b.lon ?? b.center.lon, b.lat ?? b.center.lat]);
const hotels = (await overpass(`nwr["tourism"~"^(hotel|guest_house|hostel|motel|apartment|chalet)$"]["name"](${BBOX});out center tags;`))
  .map((h) => {
    const point = [h.lon ?? h.center?.lon, h.lat ?? h.center?.lat];
    const t = h.tags;
    const stars = Number.parseInt(t.stars, 10);
    return {
      osm: `${h.type}/${h.id}`,
      name: t.name,
      kind: t.tourism,
      stars: stars >= 1 && stars <= 5 ? stars : null,
      address: [t["addr:street"], t["addr:housenumber"]].filter(Boolean).join(", ") || null,
      website: t.website ?? t["contact:website"] ?? null,
      pool: t.swimming_pool === "yes" ? true : null,
      point,
      beachM: beaches.length ? Math.min(...beaches.map((b) => metres(point, b))) : null,
    };
  })
  .filter((h) => h.name && h.point.every(Number.isFinite));

writeFileSync(
  OUT,
  JSON.stringify({
    builtAt: new Date().toISOString().slice(0, 10),
    week: [day(0), day(6)],
    sources: {
      transport: "кэш поисков Aviasales (Travelpayouts), Яндекс Расписания, цены поездов Tutu",
      taxi: taxi.url,
      hotels: "OpenStreetMap (© участники OpenStreetMap, ODbL)",
    },
    cities, airports, places, flights, schedule,
    taxi: taxi.tariff,
    hotels,
  }),
);
console.log(`готово: отелей ${hotels.length}, пляжей ${beaches.length}, районов ${Object.keys(places).length}, аэропортов ${Object.keys(airports).length}`);
