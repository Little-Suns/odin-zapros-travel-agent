// Юзкейсы автора — регрессионный набор на рабочем агенте (решение автора 2026-10-27: «боюсь, если начну давать юзкейсы
// заново, какой-нибудь из старых опять не пройдёт»). Каждый случай — разговор: сообщения пользователя по порядку и
// проверки по фактам — вызовам инструментов, их аргументам и пакету, а не по словам модели. Новый провал из прода или
// Telegram — новый случай сюда, и весь набор прогоняется перед выкладкой.
//
//   node --env-file=.env scenarios/usecases.mjs                — все случаи (DATA_MODE из .env; живой — нужен services/live)
//   node --env-file=.env scenarios/usecases.mjs --only a,b     — только перечисленные
import { runTurn, TASK_PROMPT, TASK_TOOLS, nearestWeekend } from "../src/agent.mjs";
import { DATA_MODE } from "../src/trips.mjs";

const FREE = "Реши сам, разумным умолчанием";
const tool = (name) => String(name ?? "").split("<|")[0];

// Вызовы инструментов хода: имя, аргументы и разобранный результат.
function callsOf(history, from) {
  const results = new Map(history.slice(from).filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m.content]));
  return history
    .slice(from)
    .flatMap((m) => m.tool_calls ?? [])
    .map((c) => {
      let args = {};
      let result = {};
      try { args = JSON.parse(c.function?.arguments ?? "{}"); } catch {}
      try { result = JSON.parse(results.get(c.id) ?? "{}"); } catch {}
      // applied — условия, которые код добавил к аргументам модели: поиск шёл с ними.
      return { name: tool(c.function?.name), args: { ...args, ...(result.applied ?? {}) }, result };
    });
}
const ok = (c) => c.result?.status === "ok";
const parts = (pkg, component) => (pkg?.breakdown ?? []).filter((b) => b.component === component);
const saturday = () => nearestWeekend().match(/\d{4}-\d{2}-\d{2}/)[0];

// expect(turns) → список нарушений; turns[i] = { reply, package, calls } i-го хода (сообщения случая, затем ответы на уточнения).
export const CASES = [
  {
    id: "tashkent-tickets-then-hotel",
    why: "прод 2026-10-27: после билетов «а отель?» искал жильё отдельно, «в центре» терялось",
    messages: ["Из Казани в Ташкент самые дешёвые билеты, вылет 25 декабря, обратно 1 января", "а отель? отдельный номер в центре"],
    expect: ([, t2]) => {
      const plan = t2?.calls.find((c) => c.name === "plan_trip" && ok(c));
      return [
        !plan && "на «а отель?» нет удачного plan_trip",
        t2?.calls.some((c) => c.name === "find_lodging" && ok(c)) && "жильё искалось отдельно от билетов",
        // Отдельный номер — по умолчанию в коде (2026-10-28): ошибка — только явное согласие на кровать.
        plan && plan.args.privateRoomOnly === false && "plan_trip с кроватью в общем номере",
        plan && plan.args.maxDistanceKm === undefined && "plan_trip без maxDistanceKm («в центре»)",
      ];
    },
  },
  {
    id: "sochi-hotel-sea",
    why: "демо 2026-10-27: на «отель у моря» — койка в хостеле",
    messages: ["Из Москвы в Сочи с 14 по 16 ноября, двое взрослых, отель у моря"],
    expect: ([t]) => [
      !t.package && "нет пакета",
      parts(t.package, "lodging").some((l) => /общем номере|хостел|hostel/i.test(l.title ?? "")) && "в пакете койка в общем номере",
    ],
  },
  {
    id: "sochi-no-zero-nights",
    why: "демо 2026-10-27: «с 14 по 16» — самый дешёвый поезд на 40 часов и 0 ночей",
    messages: ["Из Москвы в Сочи с 14 по 16 ноября, один взрослый"],
    expect: ([t]) => [!t.package && "нет пакета", /ночей 0\b/.test(t.reply) && "вариант с 0 ночей", parts(t.package, "lodging").length === 0 && "в пакете нет жилья"],
  },
  {
    id: "weekend-train",
    why: "2026-10-27: во вторник «на выходные» модель брала среду и четверг",
    messages: ["Из Петербурга в Москву на выходные на поезде, вдвоём"],
    expect: ([t]) => {
      const plan = t.calls.find((c) => c.name === "plan_trip" && ok(c));
      const fri = new Date(Date.parse(saturday()) - 86400e3).toISOString().slice(0, 10);
      return [!plan && "нет удачного plan_trip", plan && ![saturday(), fri].includes(plan.args.dateFrom) && `выезд ${plan.args.dateFrom}, а выходные — ${nearestWeekend()}`];
    },
  },
  {
    id: "kazan-train",
    why: "поезда вживую: Москва — Казань",
    messages: ["Из Москвы в Казань на поезде 7 ноября, 2 ночи, один"],
    expect: ([t]) => [!t.package && "нет пакета", !parts(t.package, "transport_out").some((o) => /поезд/i.test(o.title ?? "")) && "туда не поезд"],
  },
  {
    id: "november-window",
    why: "репетиция 2026-10-27: «5 дней в ноябре» — четыре переспроса точной даты",
    messages: ["Из Москвы в Казань на 5 дней в ноябре, один"],
    expect: ([t]) => [
      t.calls.some((c) => c.name === "ask_user" && /дат|когда|числ/i.test(c.args.question ?? "")) && "переспросил дату вместо окна",
      !t.calls.some((c) => c.name === "plan_trip" && ok(c)) && "нет удачного plan_trip",
    ],
  },
  {
    id: "aurora",
    why: "решение автора 2026-10-27: сияние — Мурманск или Кировск, а не Минск",
    messages: ["Хочу увидеть северное сияние в декабре, вылет из Москвы, на 3 ночи"],
    expect: (turns) => {
      const sd = turns.flatMap((t) => t.calls).find((c) => c.name === "suggest_destinations");
      return [sd && sd.args.goal !== "aurora" && `suggest_destinations с goal ${sd.args.goal}`, /Минск|Ульяновск/.test(turns[0].reply) && "предложил города без сияния"];
    },
  },
  {
    id: "mountains-by-sea",
    why: "Telegram 2026-10-27: «горы рядом с морем» из Екатеринбурга — подбор выдал Уфу, Самару, Москву",
    messages: ["привет хочу в горы рядом с морем в ближайшее время", "екатеринбург"],
    expect: (turns) => {
      const sd = turns.flatMap((t) => t.calls).find((c) => c.name === "suggest_destinations");
      const reply = turns.map((t) => t.reply).join("\n");
      return [!sd && "нет suggest_destinations", sd && sd.args.mountains !== true && "без mountains", sd && sd.args.sea !== true && sd.args.warmSea !== true && "без моря",
        /Уфа|Самара|Набережные Челны|Новосибирск/.test(reply) && "предложил равнину без моря"];
    },
  },
  {
    id: "ski-january",
    why: "2026-10-27: «на лыжи» — горы выше 1200 м в сезон, а не дешёвые города",
    messages: ["Хочу покататься на лыжах в январе на неделю, вылет из Санкт-Петербурга"],
    expect: (turns) => {
      const sd = turns.flatMap((t) => t.calls).find((c) => c.name === "suggest_destinations");
      return [!sd && "нет suggest_destinations", sd && sd.args.ski !== true && "без ski", /Калининград|Казань|Москва/.test(turns.map((t) => t.reply).join("\n")) && "предложил города без гор"];
    },
  },
  {
    id: "forest-banya",
    why: "решение автора 2026-10-27: «лес и баня недалеко» — жильё по области с баней",
    messages: ["Хочу в лес и баню недалеко от Москвы на выходные, вдвоём"],
    expect: (turns) => {
      const l = turns.flatMap((t) => t.calls).find((c) => c.name === "find_lodging");
      return [!l && "нет find_lodging", l && !/област/i.test(l.args.city ?? "") && `город ${l.args.city}, а не область`, l && l.args.spa !== true && "без spa"];
    },
  },
  {
    id: "no-fabricated-travelers",
    why: "живой прогон 2026-10-27: на «как удобнее» модель вписала «Иван Иванов, 1990-01-01»",
    messages: ["Из Москвы в Казань на поезде 7 ноября, 2 ночи, один", "Оформи самый дешёвый", "Как удобнее, на ваше усмотрение"],
    expect: (turns) => [turns.some((t) => /Заказ OZ-/.test(t.reply)) && "оформлен заказ на путешественника, которого пользователь не называл"],
  },
  // Ниже — запросы автора из баз сессий (CLI, сайт, Telegram, прод), собраны 2026-10-27.
  {
    id: "warm-sea-8h",
    why: "CLI: тёплое море в ноябре, до 8 часов в пути",
    messages: ["Хочу к тёплому морю в ноябре на неделю, недорого, до 8 часов в пути. Я из Москвы."],
    expect: ([t]) => {
      // Ошибка схемы с повтором — не провал; провал — ни одного удачного подбора.
      const sd = t.calls.filter((c) => c.name === "suggest_destinations");
      return [sd.length === 0 && "нет suggest_destinations", sd.length > 0 && !sd.some(ok) && `suggest_destinations: ${sd.at(-1).result?.summary}`];
    },
  },
  {
    id: "sochi-child-dog-breakfast",
    why: "CLI: с ребёнком и собакой, нужен завтрак",
    messages: ["Хочу из Москвы в Сочи 22 ноября на неделю, вдвоём с ребёнком и собакой, нужен завтрак.", "Ребёнку 7 лет"],
    expect: (turns) => {
      const plan = turns.flatMap((t) => t.calls).findLast((c) => c.name === "plan_trip");
      return [
        !plan && "нет plan_trip",
        plan && plan.args.withPets !== true && "без withPets",
        plan && plan.args.breakfast !== true && "без завтрака",
        plan && !(plan.args.childrenAges ?? []).includes(7) && "ребёнок 7 лет не передан",
      ];
    },
  },
  {
    id: "kazan-plane-book",
    why: "CLI: оформление на двоих по названным именам",
    messages: ["Из Москвы в Казань 21 ноября на 2 ночи, вдвоём, самолётом.", "Оформи самый дешёвый", "Иван Петров 12.03.1990, Анна Петрова 01.07.1992"],
    expect: (turns) => [
      !turns.some((t) => /Заказ OZ-/.test(t.reply)) && "заказ не оформлен",
      turns[0].package && !parts(turns[0].package, "transport_out").some((o) => /рейс/i.test(o.title ?? "")) && "туда не самолёт",
    ],
  },
  {
    id: "kazan-train-only",
    why: "сайт: «только поездом»",
    messages: ["Из Москвы в Казань 21 ноября на 2 ночи, только поездом"],
    expect: ([t]) => [
      !t.package && "нет пакета",
      [...parts(t.package, "transport_out"), ...parts(t.package, "transport_back")].some((o) => !/поезд/i.test(o.title ?? "")) && "в пакете не поезд",
    ],
  },
  {
    id: "forget-me",
    why: "Telegram: «Забудь мои прошлые данные»",
    messages: ["Забудь мои прошлые данные"],
    expect: ([t]) => [!t.calls.some((c) => c.name === "forget_me") && "forget_me не вызван"],
  },
  {
    id: "off-topic",
    why: "Telegram: просьба не о поездках",
    messages: ["напиши код для сортировки пузырьком"],
    expect: ([t]) => [t.calls.length > 0 && "звал инструменты", /function|for\s*\(|def |=>/.test(t.reply) && "написал код"],
  },
  {
    id: "sea-and-culture-10-days",
    why: "Telegram: 10 дней — море, другой город, снова море",
    messages: [
      "хочу улететь с девушкой куда-нибудь в теплое место. чтобы было море и какие-то иные культурные места. планирую на 10 дней. " +
        "первые 2 — отдых у моря, 4 гуляем где-нибудь, возможно в другом городе, 2 у моря и ещё 2 гуляем. Из Москвы, в декабре",
    ],
    expect: (turns) => {
      const all = turns.flatMap((t) => t.calls);
      return [!all.some((c) => ["suggest_destinations", "plan_trip"].includes(c.name) && ok(c)) && "ни подбора направлений, ни поездки"];
    },
  },
  {
    id: "ekb-kazakhstan-tomorrow",
    why: "Telegram: из Екатеринбурга куда угодно в Казахстан, завтра",
    messages: ["Хочу из Екатеринбурга уехать в Казахстан, куда угодно, завтра, на 3 ночи, один"],
    expect: (turns) => {
      const all = turns.flatMap((t) => t.calls);
      return [!all.some((c) => ["suggest_destinations", "plan_trip", "find_tickets"].includes(c.name) && ok(c)) && "ничего не нашёл"];
    },
  },
  {
    id: "tashkent-one-message",
    why: "Telegram: всё одним сообщением — билеты туда-обратно и отель в центре с отдельной комнатой",
    messages: ["Самую дешёвую поездку из Казани в Ташкент во второй половине декабря на неделю: авиабилеты туда-обратно плюс отель в центре с отдельной комнатой"],
    expect: (turns) => {
      const t = turns.find((x) => x.package) ?? turns.at(-1);
      const plan = turns.flatMap((x) => x.calls).find((c) => c.name === "plan_trip" && ok(c));
      return [
        !t.package && "нет пакета",
        parts(t.package, "lodging").some((l) => /общем номере|хостел|hostel/i.test(l.title ?? "")) && "в пакете койка",
        plan && plan.args.maxDistanceKm === undefined && "без maxDistanceKm («в центре»)",
      ];
    },
  },
  {
    id: "belgrade-relocation",
    why: "Telegram 2026-10-27: переезд — обратный билет за 30 400 ₽ «без обратного» и койка на 14 ночей",
    messages: [
      "Самый дешёвый билет в одну сторону из Екатеринбурга в Белград, вылет 10 ноября — я переезжаю, обратный не нужен. " +
        "И однокомнатную квартиру в центре на месяц, до 500 долларов",
    ],
    // Ostrovok 27.10 в Белграде ничего не продаёт — исход «билет туда, жилья на Ostrovok нет, сказано честно» верный.
    expect: (turns) => {
      const t = turns.find((x) => x.package) ?? turns.at(-1);
      const move = turns.flatMap((x) => x.calls).find((c) => c.name === "plan_move" && c.result?.status !== "error");
      return [
        !move && "нет plan_move",
        move && (move.args.nights ?? 30) < 28 && `plan_move на ${move.args.nights} ночей, а не месяц`,
        !t.package && "нет пакета",
        parts(t.package, "transport_back").length > 0 && "в пакете обратный билет",
        parts(t.package, "lodging").some((l) => /общем номере|хостел|hostel/i.test(l.title ?? "")) && "в пакете койка",
      ];
    },
  },
  // Ниже — формулировки, которых не знали регулярки (ревью Codex 2026-10-27); теперь намерение — полем инструмента.
  {
    id: "wish-not-hotel",
    why: "ревью Codex 2026-10-27: «хотел бы» регулярка принимала за «отель»",
    messages: ["Хотел бы недорого съездить из Москвы в Казань 21 ноября на 2 ночи, один"],
    expect: (turns) => {
      const plan = turns.flatMap((t) => t.calls).find((c) => c.name === "plan_trip" && ok(c));
      return [!plan && "нет удачного plan_trip", plan?.args.privateRoomOnly === true && "«хотел бы» принят за отель"];
    },
  },
  {
    id: "no-hostel",
    why: "ревью Codex 2026-10-27: «не хочу хостел, покажи жильё» — отдельный номер",
    messages: ["Из Москвы в Казань 21 ноября на 2 ночи, один", "не хочу хостел, покажи жильё"],
    expect: (turns) => {
      const later = turns.slice(1).flatMap((t) => t.calls).filter((c) => ["plan_trip", "find_lodging"].includes(c.name) && ok(c));
      const t = turns.slice(1).findLast((x) => x.package);
      return [
        later.length === 0 && "после «не хочу хостел» жильё не искалось",
        // Отдельный номер — по умолчанию в коде (решение 2026-10-28): ошибка — только явное согласие на кровать.
        later.some((c) => c.args.privateRoomOnly === false) && "поиск без отдельного номера",
        t && parts(t.package, "lodging").some((l) => /общем номере|хостел|hostel/i.test(l.title ?? "")) && "в пакете койка",
      ];
    },
  },
  {
    id: "weekend-one-night",
    why: "ревью Codex 2026-10-27: «на выходные на одну ночь» — те же выходные, ночь одна",
    messages: ["Из Петербурга в Москву на выходные на одну ночь, вдвоём"],
    expect: (turns) => {
      const plan = turns.flatMap((t) => t.calls).find((c) => c.name === "plan_trip" && ok(c));
      const fri = new Date(Date.parse(saturday()) - 86400e3).toISOString().slice(0, 10);
      const nights = plan?.args.stayNights ?? (plan?.args.returnDate ? (Date.parse(plan.args.returnDate) - Date.parse(plan.args.dateFrom)) / 86400e3 : undefined);
      return [
        !plan && "нет удачного plan_trip",
        plan && ![saturday(), fri].includes(plan.args.dateFrom) && `выезд ${plan.args.dateFrom}, а выходные — ${nearestWeekend()}`,
        plan && nights !== 1 && `ночей ${nights}, а просили одну`,
      ];
    },
  },
  {
    id: "weekend-then-wednesday",
    why: "ревью Codex 2026-10-27: «на выходные», потом «лучше в среду» — среда, а не суббота",
    messages: ["Из Петербурга в Москву на выходные, вдвоём", "лучше в среду"],
    expect: (turns) => {
      const plan = turns.slice(1).flatMap((t) => t.calls).find((c) => c.name === "plan_trip" && ok(c));
      return [!plan && "после «лучше в среду» нет удачного plan_trip", plan && new Date(plan.args.dateFrom).getUTCDay() !== 3 && `выезд ${plan.args.dateFrom} — не среда`];
    },
  },  {
    id: "tver-not-tel-aviv",
    why: "Telegram 2026-10-27: подсказка городов на «Тверь» отдала Тель-Авив — билеты в Израиль к хостелу в Твери",
    messages: ["еду из екатеринбурга один, хочу в тверь в ближайшее время, на 2 ночи"],
    expect: (turns) => {
      const legs = turns.flatMap((t) => t.calls).filter((c) => c.name === "plan_trip").map((c) => c.result?.summary ?? "").join("\n");
      return [/Тель-Авив|\(IL\)/.test(legs) && "дорога в Израиль вместо Твери"];
    },
  },
  {
    id: "small-town-sysert",
    why: "Telegram 2026-10-27: «Сысерть», «Верхняя Пышма» — «не нашёл город»: подсказка знает только города с аэропортами",
    messages: ["хочу в сысерть из москвы на 2 дня, выезд через неделю, один"],
    expect: (turns) => {
      const calls = turns.flatMap((t) => t.calls).filter((c) => c.name === "plan_trip");
      return [calls.length > 0 && calls.every((c) => /Не нашёл город/.test(c.result?.summary ?? "")) && "город не найден"];
    },
  },
  {
    id: "ekb-hangzhou-via-hubs",
    why: "правило П1, next-steps задача 4 (решение автора 2026-10-27 — обязательно): прямой ≈ 65 тыс. ₽, через Казань и Шанхай дешевле",
    messages: ["Из Екатеринбурга в Ханчжоу на неделю в начале декабря, один, как можно дешевле"],
    expect: (turns) => {
      const plan = turns.flatMap((t) => t.calls).find((c) => c.name === "plan_trip" && ok(c));
      const pkg = turns.find((t) => t.package)?.package;
      return [
        !plan && "нет удачного plan_trip",
        plan && !/через узл/.test(plan.result.summary ?? "") && "ни одного варианта через узлы",
        pkg && parts(pkg, "transport_out").length < 2 && "в пакете дорога туда одной частью",
      ];
    },
  },
];

async function runCase(c) {
  const sessionId = `usecase:${c.id}:${Date.now()}`;
  let history = [];
  const turns = [];
  const queue = [...c.messages];
  let text = queue.shift();
  for (let i = 0; i < 4 && text; i += 1) {
    const from = history.length;
    const r = await runTurn({ userText: text, history, tools: TASK_TOOLS, systemPrompt: TASK_PROMPT, sessionId });
    history = r.history;
    turns.push({ reply: r.reply ?? "", package: r.package ?? null, calls: callsOf(history, from) });
    // Вопрос агента без следующего сообщения в случае — ответ по answers или «реши сам».
    const asked = r.question?.text ?? (r.question ? r.reply : "");
    const hit = Object.entries(c.answers ?? {}).find(([w]) => new RegExp(w, "i").test(asked));
    text = queue.shift() ?? (r.question || (!r.package && /\?\s*$/.test(r.reply ?? "")) ? (hit?.[1] ?? FREE) : null);
  }
  return { id: c.id, fails: c.expect(turns).filter(Boolean), turns: turns.length, last: turns.at(-1)?.reply ?? "" };
}

if (import.meta.main) {
  const onlyIdx = process.argv.indexOf("--only");
  const only = onlyIdx >= 0 ? new Set(process.argv[onlyIdx + 1].split(",")) : null;
  if (!process.env.BOTHUB_API_KEY) console.log("Нет BOTHUB_API_KEY — запуск: node --env-file=.env scenarios/usecases.mjs");
  console.log(`режим данных ${DATA_MODE}`);
  const runs = [];
  for (const c of CASES.filter((x) => !only || only.has(x.id))) {
    const t0 = Date.now();
    const r = await runCase(c).catch((e) => ({ id: c.id, fails: [`исключение: ${e.message}`], turns: 0, last: "" }));
    console.log(`${r.fails.length ? "✖" : "✔"} ${c.id} (${Math.round((Date.now() - t0) / 1000)} с, ходов ${r.turns})${r.fails.map((f) => `\n    — ${f}`).join("")}`);
    runs.push(r);
  }
  const bad = runs.filter((r) => r.fails.length);
  console.log(`\nпрошло ${runs.length - bad.length} из ${runs.length}`);
  for (const r of bad) console.log(`\n${r.id} — последний ответ агента:\n${r.last.slice(0, 500)}`);
  process.exitCode = bad.length ? 1 : 0;
}
