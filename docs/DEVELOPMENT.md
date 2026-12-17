# Development guide

## Running locally

```bash
npm install
# PostgreSQL 16 and Redis 7 available locally (or: docker compose up postgres redis)
cp .env.example .env            # adjust DATABASE_URL etc.
npm run db:migrate              # schema + RLS + partitions
npm run db:seed                 # defaults, admin user, optional demo data (SEED_DEMO_DATA=true)
npm run dev                     # API :8080, web :5173 (proxying /api), worker
```

Useful: `npm run typecheck`, `npm test` (API unit/integration tests, needs a database), `npm run test:web` (the web's Vitest suite over pure modules such as `components/tickets/detail/nextAction.ts`, where the record's next-action table is pinned, `components/tickets/creationRules.ts`, `components/record/attention.ts`, plus `src/enforcement-marks.test.ts`, which walks the sources for the enforcement marks; no DOM, no database; part of `npm run verify`; one file with `npx vitest run src/…/nextAction.test.ts` from `apps/web`), `npm run db:generate` (new drizzle migration after editing `src/db/schema/*`).

## Seed data

`apps/api/src/seed/` holds the defaults every installation gets (`defaults.ts` wires the order; `options.ts` the platform option lists; `catalog/` the catalog masters) and `seed/demo/` the demonstration dataset loaded once with `SEED_DEMO_DATA=true`. Rules: a default row is inserted by key when missing and never updated (an administrator's edit survives); a change to a shipped default is a stamped upgrade (`seed/catalog/stamps.ts`: `once(tx, name, fn)` records it in `seed_stamps`); deleted keyed rows are tombstoned (`seed/catalog/tombstones.ts`) and insert-if-missing skips them; nothing legacy is inserted on a fresh database (the old classification keys live in `packages/shared/src/legacy.ts` for the upgrade stamps, the remap command and the tests). `npm run db:remap-legacy -w apps/api` (`src/remap-legacy.ts` → `seed/catalog/remap.ts`; bundled by `build.mjs` as `dist/remap-legacy.js` and run in the container as `docker compose run --rm app remap-legacy`) is the opt-in move of historical classification onto the new tree on an upgraded installation: dry run by default, `-- --apply` commits with one audit row per changed record; `test/remap-legacy.test.ts` covers it.

The classification trees are data files, not code: `apps/api/src/seed/catalog/data/incident-tree.json`, `activity-tree.json`, `change-activities.json`, `request-items.json` (the 498 request items with the generic forms of `scripts/catalog/forms.mjs`) and `report.json` (counts, normalisations, duplicates kept, platform-added rows; the tests and the seed log quote it). They are generated from the owner's three workbooks under `apps/api/scripts/catalog/masters/` by

```bash
cd apps/api && node scripts/catalog/generate-defaults.mjs            # reads scripts/catalog/masters/*.xlsx, applies rules.mjs (N1–N18), rewrites data/ and docs/CATALOG-DEFAULTS.md
cd apps/api && node scripts/catalog/write-report.mjs                 # re-renders docs/CATALOG-DEFAULTS.md from data/report.json only (the questions' wording and the prose live in the renderer)
```

The output is deterministic (a re-run on the same workbooks is a no-op diff), every count the plan relies on is asserted by the generator, and `test/catalog-defaults.test.ts` checks a seeded database against `report.json`. Never edit the data files or the generated document by hand: change `rules.mjs` or the workbook and regenerate. The demo (`seed/demo/`) resolves classification by label path (`refs.classification(['Network', 'Firewall Incident', 'Firewall Down'])`), policies and workflows by name or key and catalog items by name through `requestItem('Create M365 User')` (narrowed by the path when the name repeats), so it never carries an opaque `inc_0199` or `m3_0309`; a path that names nothing, or only an inactive copy, fails the load with `default seed missing classification "…"`.

## Backend module pattern (`apps/api/src/modules/<name>`)

```
routes.ts    Fastify routes: zod schemas, permission preHandlers, thin handlers
service.ts   Business logic. Functions take `ctx: Ctx` first.
schemas.ts   (optional) shared zod schemas / DTO shapes
```

Rules:

* Register routes with `app.auth(...permissions)` as `preHandler` and wrap handlers in `h(async (ctx, req, reply) => ...)` from `@/core/context`. `h` opens a tenant-scoped transaction (RLS enforced) and commits/rolls back around the handler.
* Services never import the pool directly; they use `ctx.tx` (Drizzle) so every query runs under the request's tenant context. Background jobs use `withSystem(tx => ...)` and must filter by customer explicitly.
* Check access with `ctx.requireCustomer(customerId)` for any customer-owned entity and `ctx.require('perm', customerId)` for actions. Customer users hold `portal:*` permissions only; portal endpoints live in `modules/portal`.
* Every mutation writes an audit entry via `ctx.audit({ entityType, entityId, action, customerId, changes })`. Use `diffChanges(before, patch)` for updates.
* Side effects that leave the system (email, in-app notifications) go through `queueNotification(ctx.tx, ...)` so they are transactional.
* Lists accept `page`, `pageSize`, `sort`, `order`, `q` (see `core/pagination.ts`, `core/query.ts`) and return `{ items, total, page, pageSize }`.
* Numbers: `nextTicketNumber(tx, type)` in `modules/tickets/numbers.ts`; never generate identifiers in the client.
* Errors: throw `NotFoundError`, `ForbiddenError`, `ValidationError`, `ConflictError` from `@/core/errors`.
* Configurable lists come from `config_options` (`type` + `key`). Look up by key only in seeds/tests; at runtime use IDs from the request or `optionsByIds`.

## Frontend pattern (`apps/web/src/pages/<module>`)

* Data fetching with TanStack Query and the `api` client (`get/post/put/patch/del`). Query keys start with the module name (`['tickets', id]`) and mutations invalidate them.
* Use the UI kit in `components/ui` (Button, Input, Select, Field, Badge, Card, DataTable, Pagination, Dialog, Drawer, Tabs, KeyValue, StatTile, EmptyState...) and `useLookups()` for option lists/teams/services; `useListState()` keeps filters in the URL.
* Permissions: `useAuthStore(s => s.can)('tickets:resolve')`. Hide what the user cannot do; the API enforces anyway.
* Keep screens dense and quick: one list page with filters + a detail page with a right-hand context panel is the standard layout. Avoid wizards and nested dialogs.
* Adding a page: the route in `routes.tsx` (or `AdminPage.tsx`), its `APP_PAGES` entry in `packages/shared/src/appmap.ts`, the navigator child under its application in `layouts/nav.ts` (sections are fixed; add an application only with an `APPLICATIONS` entry), the matching strip entry in `layouts/modules.ts` (or the administration rail group in `components/admin/AdminLayout.tsx`); `navigation.test.ts` and `ai-appmap.test.ts` fail until all four agree.

## Brand assets

`apps/web/public/mark.svg` is the single vector source of the favicon set. After editing it, regenerate the rasters with `node apps/web/scripts/make-icons.mjs` (needs Playwright's Chromium: `npx playwright install chromium`, or set `PLAYWRIGHT_MODULE` to an installed copy and `PLAYWRIGHT_CHROMIUM` to a Chromium binary; Playwright is deliberately not a dependency of the repository). The script writes `favicon-16.png`, `favicon-32.png`, `favicon.ico`, `apple-touch-icon.png`, `icon-192.png` and `icon-512.png` next to the SVG; `favicon.svg` is a copy of `mark.svg`. `apps/api/test/branding.test.ts` checks the files, their sizes and the links in `index.html`, so run it after regenerating.

## Enforcement rules

Every business rule the platform holds people to is one `enforcement.*` setting in the registry `packages/shared/src/enforcement.ts` (`ENFORCEMENT_RULES`: kind, default, relaxed value, values, the ticket types it reads, group, the commit that turns it on, label, description, the refusal template, the fields, the API and UI points, the exemptions). Required by default, relaxable per installation, never per customer; `ENFORCEMENT_SHIPPED_THROUGH` is the last commit whose rules the build enforces, and the seed, the reset and the guard read it, so a rule of a later commit is listed with its words before any code enforces it. Adding a rule is adding a registry entry, then a check on the API point and a mark on the UI point.

* **API.** `loadEnforcement(tx)` (`modules/config/enforcement.ts`) reads the rows once per request; a service refuses with `refuseMissing(key, fields, vars)` (a `ValidationError` 422 whose message is the rule's template filled and whose `details` carry `{ rule, missing, fields }`), or `refuseCreation(missing, vars)` for every failing creation rule at once. The pure twins live in shared: `ticketCreationMissing(enf, draft, ctx)` (the five creation rules with the exemptions: a customer user, `raisedBy: 'pm'`, an integration, a catalog item) and, from commit 4, `stateMissing`. `validateEnforcementSetting` refuses a wrong kind on `PUT /config/settings` and in the assistant's `update_setting`; `seedEnforcementSettings` seeds the shipped keys at their default on a fresh database and relaxed on a populated one; `POST /config/settings/reset { group: 'enforcement', keys? }` restores the shipped values.
* **Customer onboarding (commit 7).** Migration `0027_customer_onboarding.sql` adds `customers.onboarding_completed_at timestamptz DEFAULT now()`, so every customer an upgraded installation already has is live and only customers created afterwards start as onboarding (`POST /customers` writes null under `onboarding: 'start'`). The eleven rules are the `customer_*` and `contract_*` keys; a fixture that creates customers or contracts without walking the setup relaxes them with `const restore = await relaxOnboardingRules()` in `beforeAll`, or stamps its customers live. The web's pure twin of the gate is `components/customers/onboarding.ts` (`goLiveBlocking`, `stepState`, `stripLine`, tested in `onboarding.test.ts`); `components/contracts/activation.ts` is the twin of `assertActivatable`.
* **Web.** `useEnforcement()` (`hooks/useLookups.ts`) parses the lookups' settings with the same `enforcementOf`. A field names its rule with `<Field rule="enforcement.…" required={…}>` (`FieldSpec.rule` in `FormDialog`): the mark follows the setting and the element carries `data-rule`; the submit is disabled with `<MissingLine items={…} />` computed from the same shared function (`components/tickets/creationRules.ts` for the ticket form). A bare `required` on a page that reads `useEnforcement` fails `lint:ui` (`required-without-rule`) unless the tag carries `/* ui-lint: schema-required */`. The Settings page draws the Enforcement group from the registry, so a new rule appears there with no page change once its row is seeded.
* **Tests.** `apps/api/test/enforcement-registry.test.ts` is the guard: registry invariants, the seeded rows (fresh and upgraded), one refusal/relaxed pair per shipped key from `test/_enforcement-pairs.ts` (a shipped key without a pair fails), the settings validation and reset, the lookups fence; keys of later commits sit in `describe.skip("reserved for commit N")`. `apps/web/src/enforcement-marks.test.ts` asserts every shipped key has a mark in the web and no mark names an unregistered key. `withSetting(key, value, fn)` runs one case under a value; a fixture-only file relaxes a family for its run with `const restore = await relaxCreationRules()` in `beforeAll` (also `relaxStateRules`, `relaxChangeRules`, `relaxConfigRules`, `relaxOnboardingRules`, `relaxAll`) and `await restore()` in `afterAll`. Shipping a commit of the batch means bumping `ENFORCEMENT_SHIPPED_THROUGH`, adding its pairs and its marks, and the gate running the full suite on a fresh database.

## Adding a configurable option list

1. Add the type to `OPTION_TYPES` in `packages/shared/src/constants.ts`; a type whose rows sit under another type's rows is chained in `OPTION_PARENT_TYPES` (`ticket_category` → `ticket_service_area` → optional through `OPTIONAL_PARENT_TYPES`; `ticket_subcategory` → `ticket_category`).
2. Seed defaults in `apps/api/src/seed/options.ts` (platform rows) or, for a large tree, as data under `seed/catalog/data/` loaded by `seedTree`.
3. Reference by `type` in forms via `useLookups().options('my_type')`. A type listed in `HEAVY_OPTION_TYPES` is left out of `/config/lookups`; its rows are read through `GET /config/options/children`, `/search` and `/:id` (`useOptionChildren`, `useOptionSearch`, `useOptionPath`, lazy `byId`) and chosen with `ClassificationPicker`, never a flat select.

## Adding an integration adapter

Implement `IntegrationAdapter` in `modules/integrations/adapters/<name>.ts` (parse payload → normalized event) and register it in `adapters/index.ts`. The pipeline (store → correlate → dedupe → optional ticket) is shared.
