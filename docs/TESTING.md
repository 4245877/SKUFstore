# Проверки SKUFstore

Node.js 22, pnpm 10.6.3; Python 3 — для независимого XML validator.
Из корня репозитория:

```bash
pnpm typecheck
pnpm test
pnpm lint
```

`pnpm test` выполняет все `apps/storefront/test/*.test.ts` встроенным Node
runner с `--experimental-strip-types`. Тесты покрывают cart/checkout, цены,
локализацию, варианты, SEO/sitemap, Merchant, snapshot/freshness, доступность
каталога и безопасность клиента и зависимостей. Для их запуска нужен Node 22.

## Сборка и export guards

Для ограниченного изолированного offline-профиля из соседнего SKUFnya:

```bash
python3 ops/ci/local-ci.py --frontend --ref HEAD --run
```

Команда выполняется из корня SKUFnya, выбирает HEAD SKUFstore. Проверяет
закоммиченный код, синтетический каталог и mocked Google Fonts; artifact
не предназначен для публикации. Подробности и ресурсные ограничения:
[локальный CI](https://github.com/4245877/SKUFnya/blob/main/ops/ci/README.md) (закрытый репозиторий SKUFnya).

Обычная Pages-сборка требует доступности API и Google Fonts:

```bash
DEPLOY_TARGET=pages NEXT_PUBLIC_API_URL=https://api.skufnya.com pnpm build
cd apps/storefront
node --experimental-strip-types test/verify-stage1-export.mjs
python3 scripts/validate-merchant-export.py out
```

`--check-images` дополнительно обращается к внешним изображениям; для offline
fixture-export его не добавляют. `finalize-export.mjs` вызывается `build`
автоматически. Проверяются UK/EN маршруты, SEO, согласованность каталога и XML;
пустой официальный каталог и урезанный/несогласованный snapshot различаются.
Страницы перехода со старых адресов карточек появляются только при
`CATALOG_REDIRECTS_FILE`. Проверка экспорта сверяет каждую из них и ищет
упоминания способа изготовления во всех опубликованных HTML, TXT, XML, JSON,
webmanifest, JS и CSS.

## Browser и синтетические интеграционные сценарии

Browser scripts используют Playwright; нужен установленный Chromium и его
системные библиотеки. Наличие npm-пакета playwright само не устанавливает браузер.
`test/build-stage2b-fixture.mjs` создаёт отдельный temp checkout, fake API,
Pages export, XML/freshness проверки и запускает `browser-stage2b.mjs`:

```bash
cd apps/storefront
node --experimental-strip-types test/build-stage2b-fixture.mjs
MERCHANT_FIXTURE_EMPTY=1 node --experimental-strip-types test/build-stage2b-fixture.mjs
```

Эта расширенная проверка также получает шрифты, если не настроены тестовые
ответы `NEXT_FONT_GOOGLE_MOCKED_RESPONSES`. Настоящие env/production uploads
в fixture checkout не копируются.

Checkout со сборкой занимает около 300 МБ в `TMPDIR`. Скрипт удаляет его после
успеха, ошибки, Ctrl+C и SIGTERM; вручную его нужно убирать только после SIGKILL
или отключения питания. На сервере `/tmp` находится в оперативной памяти:
укажите в `TMPDIR` каталог на диске.

- `STAGE2B_FIXTURE_OUTPUT=/path/report.json` сохраняет отчёт. После ошибки в нём
  её текст, запросы сборки к fake API и результат браузера; то же выводится
  в stderr.
- `STAGE2B_FIXTURE_KEEP=1` оставляет checkout и печатает его путь последней
  строкой: для разбора сборки и для `browser-catalog-availability.mjs`. Потом
  удалите каталог вручную.

Остальные browser scripts проверяют обычный экспорт реального каталога
(команда сборки выше) и сами подменяют ответы API. Им нужен локальный сервер,
который отвечает как Pages; он есть в harness, порт задаёт `FULLSTACK_SITE_PORT`:

```bash
cd apps/storefront
FULLSTACK_SITE_PORT=54332 node --input-type=module -e "
  import { startSite } from './test/fullstack-harness.mjs';
  await startSite(process.cwd() + '/out');"
```

Это browser-stage1/stage2, browser-catalog-hydration, browser-price-display,
browser-product-purchase и browser-remaining-improvements; browser-merchant
поднимает сервер сам. Адрес (`SMOKE_BASE`), снимок каталога сборки
(`SMOKE_SNAPSHOT`), отчёт (`SMOKE_OUTPUT`), locale и пути экспорта задаются
в каждом script; у product-purchase и remaining-improvements `SMOKE_OUTPUT` —
каталог. Указывайте только локальный адрес, не магазин.
Fixtures с внутренними manufacturing-полями нужны для проверки их исключения
из публичных HTML/RSC/JS и не являются утечкой настоящих данных.

`catalog-freshness.mjs` и `merchant-freshness.mjs` выполняют read-only сверку
живого API с опубликованным сайтом. Workflow публикации запускает аудит
зависимостей, lint, TypeScript, unit-тесты и export guards до деплоя,
затем проверяет freshness. Browser scripts запускаются отдельно.

## Полный стенд: `browser-fullstack.mjs`

81 сценарий покупателя проходит на статическом экспорте и настоящем API
с PostgreSQL и Redis: избранное, вход и выход, цвета, корзина, оформление, обрывы сети.
Имитируются сеть между ними и вход через Google, справочники доставки отключены.
API с одноразовыми базами запускает соседний SKUFnya:
[docs/TESTING.md](https://github.com/4245877/SKUFnya/blob/main/docs/TESTING.md)
(закрытый репозиторий). Когда он вывел `STAND READY`:

```bash
cd apps/storefront
node --experimental-strip-types test/browser-fullstack.mjs
```

Скрипт сам собирает витрину в этом checkout (`.next`, `out`); готовый экспорт
передаёт `FULLSTACK_EXPORT_ROOT`. Он годится, только если собран с API
`http://localhost:54381`. Выбор сценариев, отчёт и снимки описаны в начале
скрипта. Полный набор без сборки занимает около пяти минут.

Четыре сценария `upgrade-*` проверяют переход покупателя с `879461b`, последнего
релиза до стабилизации, и обратно. Без `FULLSTACK_PREVIOUS_EXPORT_ROOT` они не
регистрируются, и набор сообщает 77 сценариев. Для экспорта более нового релиза,
например `643ba08`, `upgrade-account` не подходит: избранное вошедшего покупателя
уже хранил API. Экспорт прежнего релиза собирается при работающем API:

```bash
git worktree add --detach /path/skufstore-879461b 879461b
cp apps/storefront/test/fullstack-harness.mjs /path/skufstore-879461b/apps/storefront/test/
cd /path/skufstore-879461b && pnpm install --frozen-lockfile && cd apps/storefront
node --input-type=module -e "
  import { buildExport, startProxy } from './test/fullstack-harness.mjs';
  const proxy = await startProxy();
  try { await buildExport(); } finally { await proxy.close(); }"
# FULLSTACK_PREVIOUS_EXPORT_ROOT=/path/skufstore-879461b/apps/storefront/out
```
