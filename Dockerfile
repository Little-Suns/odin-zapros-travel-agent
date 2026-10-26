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
COPY scenarios ./scenarios
# Сессии SQLite и состояние бота — в томе data, он должен принадлежать пользователю node.
RUN mkdir data && chown node:node data
USER node
EXPOSE 8080
CMD ["node", "src/server.mjs"]

FROM node:24.3.0-bookworm-slim AS live
# Playwright запускает канал chrome — сам браузер не качает (решение автора 2026-10-26).
# ponytail: стабильный Chrome без закреплённой версии — Google не держит старые .deb; закрепить, если сборка поплывёт.
ADD https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb /tmp/chrome.deb
RUN apt-get update \
  && apt-get install -y --no-install-recommends /tmp/chrome.deb \
  && rm -rf /var/lib/apt/lists/* /tmp/chrome.deb
ENV NODE_ENV=production LIVE_HOST=0.0.0.0 LIVE_PORT=3100
WORKDIR /app
COPY src/sources.mjs ./src/sources.mjs
COPY services/live/live.mjs services/live/server.mjs ./services/live/
COPY --from=live-deps /app/services/live/node_modules ./services/live/node_modules
USER node
EXPOSE 3100
CMD ["node", "services/live/server.mjs"]
