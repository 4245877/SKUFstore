# SKUFstore

Публичная витрина SKUFnya: Next.js 15.5.29, React 19, TypeScript.
Production — статический экспорт GitHub Pages, API — отдельный
`4245877/SKUFnya` по `https://api.skufnya.com`.
Описание актуально на 13.12.2026. Серверный checkout —
`/home/hpelitdesk/apps/SKUFstore`.

## Архитектура и структура

| Каталог | Назначение |
| --- | --- |
| `apps/storefront/src/app` | Маршруты Next, `(uk)` без префикса, `(en)/en`, sitemap/robots |
| `apps/storefront/src/views` | Общие страницы каталога, карточки, корзины, checkout, auth и профиля |
| `apps/storefront/src/components` | Header/Footer, доступность каталога, аналитика и общие UI-блоки |
| `apps/storefront/src/i18n` | UI-словари UK/EN, локализованные ссылки и правила редакционных переводов; DE не опубликован |
| `apps/storefront/src/lib` | API, согласованный snapshot сборки, SEO/Merchant, хранение выбора/черновика и серверные котировки |
| `apps/storefront/test` | Постоянные unit-, export- и browser-регрессии, синтетические fixtures |
| `apps/storefront/scripts` | Finalize export, XML validator, catalog/Merchant freshness и отчёты |
| `.github/workflows/deploy-storefront.yml` | Публикация Pages при push в `main` и по ручному запуску из `main` |
| `docs` | Действующие пояснения, тестирование и датированная история |

При сборке bulk export, контрольные листинги и цвета проверяются на
согласованность, затем страницы товаров, sitemap, SEO и Merchant читают
единый build snapshot. Ошибка/изменение API прерывают экспорт; подтверждённый
пустой каталог допускается. В браузере каталог/quote зависят от API;
build snapshot не является полноценным offline-каталогом.

`demo-store.ts` используется действующими корзиной и подтверждением заказа.
Он сохраняется как рабочий код. Избранное ведёт только `favorites.ts`: у гостя
оно хранится в браузере, у вошедшего покупателя — в API. Состояние входа —
`account-session.ts`. Заказы и финальные цены определяет API;
локальный cart/draft не является подтверждённым заказом. POST заказа не
повторяется автоматически; idempotency key помогает безопасному повтору.

Что можно заказать, решает API. Витрина повторяет два его правила, чтобы
объяснить отказ до отправки: телефон и контактные данные — `checkout-rules.ts`,
не больше 100 одинаковых фигурок в заказе — `MAX_LINE_QUANTITY` в `cart-lines.ts`.
Меняйте их в обоих репозиториях:
[контракт заказа](https://github.com/4245877/SKUFnya/blob/main/docs/PROJECT_GUIDE.md)
(закрытый репозиторий).

UK/EN меняют представление, а не UAH, идентичность вариации или правила
доставки. Публикуется только одобренный полный EN-перевод; source fallback
не меняет slug/SKU. Для Новой почты checkout использует
`/api/nova-poshta/warehouses`, для Укрпочты возможен ручной ввод.
Manufacturing/private attributes исключаются из публичного artifact.

## Разработка

Нужны Node.js 22 и pnpm 10.6.3. Из корня checkout:

```bash
corepack enable
pnpm install --frozen-lockfile
NEXT_PUBLIC_API_URL=http://127.0.0.1:3001 NEXT_PUBLIC_MEDIA_URL=http://127.0.0.1:3001 pnpm dev
```

Локальный API запускается отдельно из SKUFnya, с собственными тестовыми
данными и CORS для `http://localhost:3000`. Dev server слушает loopback:3000.
Реальные `.env.local` не коммитятся. Публичные env встраиваются в JS,
секреты туда передавать нельзя.

| Переменная | Назначение |
| --- | --- |
| `NEXT_PUBLIC_API_URL` | URL API для браузера и Pages-сборки |
| `NEXT_PUBLIC_MEDIA_URL` | Публичный media origin; иначе используется API URL |
| `API_INTERNAL_URL` | Необязательный server-side API URL для standalone; браузеру не передаётся |
| `DEPLOY_TARGET=pages` | `output: export`, результат `apps/storefront/out` |
| `DEPLOY_TARGET=server` | Standalone-вариант по умолчанию; Dockerfile сохранён, в production сейчас не используется |
| `USE_BASE_PATH`, `NEXT_PUBLIC_BASE_PATH` | Необязательный Pages basePath для размещения под подкаталогом |
| `NEXT_TELEMETRY_DISABLED=1` | Отключение telemetry при проверках |

Next/font получает Google Fonts при обычной сборке. Для проверки без
production/API-сети используется отдельный синтетический профиль CI.
`SKUF_CATALOG_BUILD_ID` создаётся конфигурацией Next для каждого процесса
сборки; вручную переносить его между сборками не нужно.

## Команды и публикация

```bash
pnpm typecheck
pnpm test
pnpm lint
DEPLOY_TARGET=pages NEXT_PUBLIC_API_URL=https://api.skufnya.com pnpm build
```

Последняя команда читает живой API и создаёт локальный artifact; не публикует
его. Для тестовой сборки используйте [docs/TESTING.md](docs/TESTING.md).
`pnpm start` относится к server-режиму и не обслуживает статический Pages export.

Workflow запускается при push в `main` или вручную через Actions →
Deploy Storefront to GitHub Pages → Run workflow → `main`. Перед публикацией
проверяются зависимости, lint, TypeScript, unit-тесты, полный экспорт живого
каталога, SEO, Merchant XML и изображения. После публикации сайт и Merchant-фид
сверяются с текущими данными API. Для обновления
статических страниц после изменений только в админке используйте ручной запуск.

При выпуске согласованного изменения API сначала разворачивается API, затем
витрина. Для отката Pages используйте revert изменений в `main` и повторную
проверку экспорта и совместимости API с действующими исправлениями безопасности.

### Старые адреса карточек

GitHub Pages не отдаёт HTTP 301, поэтому для карточек, сменивших slug,
финализация экспорта создаёт статические страницы мгновенного перехода в обеих
локалях: `meta refresh` с нулевой задержкой, `canonical` на новый адрес,
`noindex` и `location.replace` с сохранением query string и hash. В sitemap
такие страницы не попадают.

Список пар закрытый. Workflow получает его из
`https://api.skufnya.com/api/storefront-build/redirects` по OIDC-токену GitHub
Actions: API принимает только audience `https://api.skufnya.com`, репозиторий
`4245877/SKUFstore` и ветку `refs/heads/main`, поэтому секреты не нужны.
Ответ сохраняется в `RUNNER_TEMP` и передаётся через `CATALOG_REDIRECTS_FILE`.
Финализация сверяет отпечаток каталога из списка с фактически собранными
карточками и останавливает сборку при расхождении. Локальная сборка без
`CATALOG_REDIRECTS_FILE` страниц перехода не создаёт; для проверки передайте
файл из `catalog:clean --redirects` бэкенда.

Проверка экспорта сверяет каждую страницу перехода и просматривает все
опубликованные файлы, включая JS и CSS, на упоминания способа изготовления.
Файлы целиком сверяются по целым словам: в страницах есть случайные
идентификаторы. Значения публичной модели каждого товара проверяются полным
правилом API: оно находит и метку файла, слитую с кодом или названием, а SKU
и MPN проверяет ещё и по сегментам кода.
Для исходных адресов фотографий HTTP 301 отдаёт nginx API; правила создаёт
`catalog:clean --nginx-media` бэкенда.

Серверный backend и backup: [SKUFnya/RUNBOOK](https://github.com/4245877/SKUFnya/blob/main/ops/RUNBOOK.md)
(закрытый репозиторий).
Главная точка входа: [docs/README.md](docs/README.md).
