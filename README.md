# Subzy Activation Site

Исходный код сайта активации [activate.subzy.store](https://activate.subzy.store/) и справочника [tutorial.subzy.store](https://tutorial.subzy.store/). Интерфейс написан на React и TypeScript, сервер API работает на Express.

## Локальный запуск

Требуется Node.js 22.15 или новее.

```bash
npm ci
cp .env.example .env
npm run dev
```

Vite запускается на порту 5173, API — на 3001. Для запуска собранного сайта используйте `npm run build` и `npm start`. Справочник также доступен по пути `/tutorial/`.

Скопируйте только нужные настройки из `.env.example` и заполните реквизиты поставщиков в локальном `.env`. В Docker реквизиты передаются через серверный `deploy/app.env`. Для ChatGPT Partner используются `PARTNER_API_ORIGIN`, `PARTNER_API_KEY` и `PARTNER_API_SECRET`. Административные инструменты требуют отдельного `PARTNER_ADMIN_TOKEN`.

## Проверки

```bash
npm run check
npx playwright install chromium
npm run test:e2e
```

Тесты используют синтетические данные и подменённые ответы поставщиков.

## Развёртывание

На Ubuntu Server 24.04 запустите `sudo bash deploy.sh`. Интерактивный мастер настраивает Docker Compose, Caddy, HTTPS и переменные поставщиков. Перед обновлением существующей установки сохраните конфигурацию и том приложения.

Команда `bash scripts/make-installer.sh` создаёт переносимый установщик в каталоге `artifacts/`. Для проверки сценариев установки используйте `bash scripts/test-deploy.sh`.
