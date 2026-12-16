# Security model

## Authentication

* Email + password (argon2id hashing, lockout after 5 failed attempts for 15 minutes, audit of failures).
* Short-lived JWT access tokens (`ACCESS_TOKEN_TTL`, default 15 minutes) sent as a Bearer header; rotating refresh tokens stored hashed in `sessions` and delivered as an `httpOnly`, `SameSite=Lax` cookie scoped to `/api/auth`. Sessions can be listed and revoked by the user and are revoked on password change/reset and account disable.
* Password reset by single-use, time-limited token sent by email; the API never reveals whether an address exists.
* API keys (`X-API-Key`) for integrations with explicit permission lists, optional customer scope and expiry; stored hashed.
* Designed for stronger authentication later: `users.auth_provider`/`external_id` and `mfa_enabled` exist; an OIDC/SAML provider plugs into `modules/auth` without changing the authorization model.

## Authorization

Permissions → roles → scoped assignments (see `docs/ARCHITECTURE.md` §3). Checks happen in route `preHandler`s (coarse) and in services (`ctx.require`, `ctx.requireCustomer`, fine-grained). Customer portal users only hold `portal:*` (and `ai:*`) permissions and cannot be granted MSP permissions. A staff decision on an approval step addressed to someone else is never silent: the API refuses it unless the body says `onBehalf: true` (with a note while `enforcement.approve_on_behalf_note_required` is on), and the decision is audited as `approval.approved` or `approval.rejected` with `onBehalfOf` naming the addressee, so the trail shows who decided for whom.

Shared reference data is fenced for customer principals as well: `GET /config/lookups` answers a customer user with the portal subset only (`PORTAL_LOOKUP_OPTION_TYPES` in `packages/shared/src/constants.ts`: statuses, priorities, impacts, urgencies, closure codes and asset categories, labels only; settings under `platform.*` and `portal.*`; no teams, services, SLA policies, calendars or configuration item schemas), and the portal forms read what they need from `GET /portal/options` and `GET /portal/classification`, which are computed for the caller's organisation (covered services, its sites, the scope-annotated classification) and never list another customer's data. `POST /portal/tickets` refuses a service the organisation's contracts do not cover and a classification outside the served list (422), and applies the `portal.issue_form.*` required-field rules server-side, so a scripted client meets the same refusal as the form. The same holds for every `enforcement.*` rule (docs/OPERATIONS.md, *Enforcement*): the API refuses with 422 and `details.rule` / `details.missing` whatever path raises the ticket, the lookups carry the `enforcement.*` settings to staff only, and `PUT /config/settings` validates each key against the registry. `POST /customers/:id/contacts` accepts `tickets:create` for a customer the caller can see (creation only; editing and deleting a contact stay `customers:manage`), so a Service Desk Engineer taking a call from a new caller can record the requester the rule asks for; the write is audited like any other. A caller without `customers:manage` adds a plain contact only: a body carrying `isPrimary`, `isEscalation`, `escalationLevel` or `isActive: false` is refused with 403, so the desk cannot demote the customer's primary contact or place someone in the escalation chain that `tickets/escalation.ts` and the notifications read.

## Tenant isolation

PostgreSQL row-level security with `FORCE ROW LEVEL SECURITY` on every customer-owned table; policies evaluated from per-transaction settings that default to "no customers" (fail closed). The runtime role is `NOSUPERUSER NOBYPASSRLS`. See `drizzle/sql/platform.sql`.

Attachments are stored under a customer-partitioned key and every download re-checks the owning entity's visibility. Search, dashboards, reports and the AI assistant run under the same context.

## AI safety

The assistant can only call registered tools, each of which invokes the service layer with the caller's `Ctx`. Tool inputs are validated with zod; tool outputs are the same DTOs the UI receives, scrubbed of values under secret-looking keys, fenced to the customer user's organisation and with people-written text wrapped as data the model must not take instructions from. Actions require `ai:act` and run only after the person confirms a preview bound to the action's id (tiers: low-risk internal writes may auto-apply under an administrator's autonomy setting; outbound, configuration and destructive actions always confirm); the confirmation locks the conversation row so it runs exactly once, and every side effect carries the action and conversation ids in its audit metadata. Each turn is audited as `ai.chat` and each tool call as `ai.tool` with an input fingerprint, never the input; fences are audited as `ai.tenant_fence` and `ai.answer_fence`. People, roles, permissions and keys are read-only through the assistant; `security.*`, `smtp.*` and secret-named settings are never read or written. Per-person rate limits, a daily token budget, a reply deadline and administrator kill switches bound the exposure; conversations are deleted after the retention period. Prompts include only data the user may see and never credentials; provider credentials never leave the server. See docs/AI-ASSISTANT.md.

## Transport and headers

Run behind TLS. `@fastify/helmet` sets a strict Content-Security-Policy in production (self-only scripts, no inline scripts), `frame-ancestors 'none'`, and standard hardening headers. CORS is disabled in production (same origin). Rate limiting applies to all `/api` routes with stricter limits on login and password reset.

## Secrets

`JWT_SECRET` and `ENCRYPTION_KEY` must be strong random values (`openssl rand -hex 32`). Secrets stored in configuration (SNMP communities, SMTP passwords) are encrypted with AES-256-GCM using `ENCRYPTION_KEY` and masked in API responses.

## Audit

`audit_log` records user, timestamp, action, entity, old/new values, source (ui/api/ai/integration/system), IP, user agent and request ID for every mutation including configuration and permission changes. Partitioned monthly, retained per `audit.retention_months`, exportable as CSV, viewable by `admin:audit`.

## Uploads

Size limit (`MAX_UPLOAD_MB`), extension deny-list for executables, content type recorded, SHA-256 computed. Files are never served from a path under user control.

## Dependencies

Node.js 22 LTS, maintained libraries only; run `npm audit` as part of the release process. The runtime image runs as the unprivileged `node` user with `tini` as PID 1.
