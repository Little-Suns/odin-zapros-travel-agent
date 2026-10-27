// Вход по логину и паролю (решение автора 2026-10-26: аккаунты разделяют память, разговоры и заказы; чат — только после
// входа). Пароль — scrypt из node:crypto с солью, токен входа — случайный, в базе только его sha256: украденная база не
// даёт войти. Telegram-бот входит не паролем, а ключом, производным от своего токена (оба процесса читают один .env).
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const LOGIN = /^[a-zA-Z0-9_.-]{3,32}$/;
const MIN_PASSWORD = 8;
const TOKEN_TTL_MS = 30 * 24 * 3_600_000; // месяц — как кука
const scryptAsync = promisify(scrypt);
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** Логин допустимого вида — сервер проверяет им до счётчиков неудач, чтобы длинные строки не копились в памяти. */
export const validLogin = (login) => typeof login === "string" && LOGIN.test(login);

/** Ключ бота для сервера: без токена Telegram в .env входа для бота нет. */
export const botKey = (telegramToken) => (telegramToken ? sha256(`o-din-zapros-bot:${telegramToken}`) : null);

export function makeAuth(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, login TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS logins (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
  `);
  const insertUser = db.prepare("INSERT INTO users (id, login, salt, hash, created_at) VALUES (?, ?, ?, ?, ?)");
  const userByLogin = db.prepare("SELECT id, login, salt, hash FROM users WHERE login = ?");
  const userById = db.prepare("SELECT id, login FROM users WHERE id = ?");
  const insertLogin = db.prepare("INSERT INTO logins (token_hash, user_id, expires_at) VALUES (?, ?, ?)");
  const loginByHash = db.prepare("SELECT user_id, expires_at FROM logins WHERE token_hash = ?");
  const deleteLogin = db.prepare("DELETE FROM logins WHERE token_hash = ?");
  const deleteExpired = db.prepare("DELETE FROM logins WHERE expires_at < ?");

  // Асинхронно: scryptSync держал цикл событий ~50 мс на попытку — перебор входа клал весь сервер, включая чат.
  const hashOf = async (password, salt) => (await scryptAsync(password, salt, 32)).toString("hex");
  const issue = (userId) => {
    const token = randomBytes(32).toString("hex");
    insertLogin.run(sha256(token), userId, Date.now() + TOKEN_TTL_MS);
    return token;
  };

  return {
    /** Ошибка — данными: { error: { code, message } }; успех — { user, token }. */
    async register(login, password) {
      if (!validLogin(login)) return { error: { code: "invalid_request", message: "логин — 3–32 латинские буквы, цифры, точка, дефис или подчёркивание" } };
      if (typeof password !== "string" || password.length < MIN_PASSWORD || password.length > 200) return { error: { code: "invalid_request", message: `пароль — от ${MIN_PASSWORD} символов` } };
      const salt = randomBytes(16).toString("hex");
      const hash = await hashOf(password, salt);
      // Проверка и запись — после await, без паузы между ними: две регистрации одного логина не столкнутся на UNIQUE.
      if (userByLogin.get(login.toLowerCase())) return { error: { code: "login_taken", message: "такой логин уже занят" } };
      const user = { id: `u:${randomUUID()}`, login: login.toLowerCase() };
      insertUser.run(user.id, user.login, salt, hash, Date.now());
      return { user, token: issue(user.id) };
    },
    async login(login, password) {
      // Логин не того вида существовать не может — отказ сразу, без scrypt: ответ тот же, узнать по нему нечего.
      if (!validLogin(login) || typeof password !== "string" || password.length > 200) return { error: { code: "bad_credentials", message: "неверный логин или пароль" } };
      const row = userByLogin.get(login.toLowerCase());
      // Сравнение за постоянное время и одна причина на «нет логина» и «не тот пароль» — не подсказываем, какие логины есть.
      const expected = Buffer.from(row?.hash ?? "0".repeat(64), "hex");
      const given = Buffer.from(await hashOf(password, row?.salt ?? "нет"), "hex");
      if (!row || !timingSafeEqual(expected, given)) return { error: { code: "bad_credentials", message: "неверный логин или пароль" } };
      return { user: { id: row.id, login: row.login }, token: issue(row.id) };
    },
    userByToken(token) {
      if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
      const row = loginByHash.get(sha256(token));
      if (!row || row.expires_at < Date.now()) return null;
      return userById.get(row.user_id) ?? null;
    },
    logout: (token) => typeof token === "string" && deleteLogin.run(sha256(token)),
    cleanup: () => deleteExpired.run(Date.now()),
  };
}
