# Два образа из одного файла (правила по технике хакатона: multi-stage, без root, linux/amd64):
#   app  — агент и веб-чат на 8080; зависимостей нет, только встроенные модули Node;
#   live — живой сервис services/live: Playwright и Google Chrome для страниц Ostrovok и Яндекс Расписаний.

FROM node:24.3.0-bookworm-slim AS live-deps
WORKDIR /app/services/live
COPY services/live/package.json services/live/package-lock.json ./
RUN npm ci --omit=dev

FROM node:24.3.0-bookworm-slim AS app
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY src ./src
COPY web ./web
COPY demo ./demo
COPY geo ./geo
COPY scenarios ./scenarios
# Сессии SQLite и состояние бота — в томе data, он должен принадлежать пользователю node.
RUN mkdir data && chown node:node data
USER node
EXPOSE 8080
CMD ["node", "src/server.mjs"]

FROM node:24.3.0-bookworm-slim AS live
# Playwright запускает канал chrome — сам браузер не качает (решение автора 2026-10-26).
# Версию не закрепляем — Google не держит старые пакеты, поэтому подлинность проверяем подписью:
# Chrome ставится из apt-репозитория Google, apt сверяет пакет с ключом, а сам ключ — с отпечатком.
# Отпечаток основного ключа (Active, Primary) — с https://www.google.com/linuxrepositories/, проверен 2026-10-27.
# Файл ключа должен содержать ровно один основной ключ с этим отпечатком, иначе сборка падает. Проверка — gpg --show-keys:
# gpg --import в slim-образе зовёт gpg-agent, которого нет, и выходит с кодом 2 (сборка на проде 2026-10-27).
# curl и gpg нужны лишь на время установки — удаляются в том же слое.
ARG CHROME_KEY_FPR=EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796
RUN set -eux; \
  apt-get update; \
  apt-get install -y --no-install-recommends ca-certificates curl gpg; \
  export GNUPGHOME="$(mktemp -d)"; \
  curl -fsSL https://dl.google.com/linux/linux_signing_key.pub -o /tmp/google.pub; \
  test "$(gpg --batch --show-keys --with-colons /tmp/google.pub | awk -F: '$1=="pub"{n++;p=1;next} $1=="fpr"&&p{f=$10;p=0} END{print n":"f}')" = "1:$CHROME_KEY_FPR"; \
  gpg --dearmor < /tmp/google.pub > /usr/share/keyrings/google-chrome.gpg; \
  echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
    > /etc/apt/sources.list.d/google-chrome.list; \
  apt-get update; \
  apt-get install -y --no-install-recommends google-chrome-stable; \
  apt-get purge -y --auto-remove curl gpg; \
  rm -rf /var/lib/apt/lists/* "$GNUPGHOME" /tmp/google.pub
ENV NODE_ENV=production LIVE_HOST=0.0.0.0 LIVE_PORT=3100
WORKDIR /app
COPY src/sources.mjs ./src/sources.mjs
COPY geo/resorts.json ./geo/resorts.json
COPY services/live/live.mjs services/live/server.mjs ./services/live/
COPY --from=live-deps /app/services/live/node_modules ./services/live/node_modules
USER node
EXPOSE 3100
CMD ["node", "services/live/server.mjs"]
