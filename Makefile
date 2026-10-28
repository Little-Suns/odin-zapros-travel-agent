# Короткие команды поверх docker compose. Нужны только Docker и .env (cp .env.example .env).
.PHONY: up down logs seed

up:
	docker compose up --build -d
	@echo "открыть http://localhost:8080"

down:
	docker compose down

logs:
	docker compose logs -f

# Демо-база demo/sochi.json уже в репозитории — для запуска seed не нужен.
# Пересобрать её из живых источников: нужны ключи живого режима в .env; сборщик работает в образе live (там Chrome).
# От своего пользователя — иначе node (UID 1000) не запишет demo/sochi.json на Linux с другим владельцем; HOME — для Chrome.
seed:
	docker compose run --rm --build --user "$$(id -u):$$(id -g)" -e HOME=/tmp -v ./demo:/app/demo live node demo/collect.mjs

