# Progression — MSP Service Management Platform

Enterprise ITSM, helpdesk, asset management and CMDB platform for Managed Services Providers running mission-critical customer environments. ITIL 4 aligned, multi-customer by design, deployable on-premise with one command.

**Capabilities**: customers & sites · contracts, entitlements (AMC) & scope · service catalog organised by service line and offering group · a service request catalog of 498 activities loaded from the owner's request master (each with its team, approval, fulfilment class and form, browsed by service area and sub in the portal, searched as you type by staff, edited like any other default) · service levels (four shipped SLA policies, Gold 24x7, Silver 24x7, Gold 9x5 and Standard 9x5 as the default, with targets per priority in business or calendar minutes, request fulfilment classes F1 to F4 that set the resolution clock, mapped to contracts and editable like everything else) · SLA management with business calendars · incidents, service requests, problems, changes · thirteen default teams (service desk, NOC, SOC, network, firewall, server and virtualisation, storage and backup, database, cloud, Microsoft 365, SAP Basis, managed file transfer, data centre and field) with seeded assignment rules per service area and a service-desk fallback, all editable · NOC and SOC operating models · asset register · Configuration (CMDB) module: overview, configuration items with saved views and bulk actions, business services with live health, a layered service map, CI classes, and network discovery (sources → runs → findings → apply) · PRTG / FortiSIEM event ingestion · field service & preventive maintenance · knowledge base · customer portal · scheduled reports · role-specific dashboards (management, NOC, SOC, AMC / field service, engineer, customer) · ServiceNow-style navigator (applications → modules, filter box) and record forms (header, field form, related lists, activity stream) · role-scoped navigation (each role sees its own area; administrators see everything) · teams directory · global search · full audit trail · Grady, the chat assistant available on every page, answering only from data the user may see, classifying new tickets on the loaded tree in two steps and flagging a catalog's `Other` for review · guided customer onboarding (six steps from the profile to go-live, a setup strip on every record that is being set up, the portal read-only and tickets flagged until the customer is live) · enforcement of the record the desk needs (a classification, impact and urgency, a requester, a description, a security severity on security tickets; a reason on every hold, a comment on every cancel and reopen, a note on every rejection) applied the same way by the forms, the API and the assistant, every rule a setting an administrator can relax.

## Quick start

```bash
cp .env.example .env     # optional: set passwords, SMTP, AI provider
docker compose up -d
```

Open http://localhost:8080 and sign in with `admin@msp.local` / `Admin@12345` (change these in `.env` before the first start for production). The first start creates the schema, seeds the operating defaults (the incident, request and change classification trees loaded from the catalog masters: 25 service areas, 242 categories and 1,470 incident types and change activities; the option lists, roles, thirteen teams with 38 assignment rules, three calendars, four SLA policies, three approval workflows, the 498-item service request catalog plus nine workplace requests, and 107 standard-change candidate templates loaded inactive beside the four shipped ones; all editable in Administration, see `docs/CATALOG-DEFAULTS.md`) and, when `SEED_DEMO_DATA=true` (default), a realistic sample MSP with customers, contracts, assets, CIs and tickets. The defaults load with `SEED_DEMO_DATA=false` too.

Everything is downloaded and built inside Docker: no local Node.js, database or build tooling is required.

Every rule the platform holds people to is a setting under Administration → Settings → *Enforcement*, required by default on a fresh database and relaxable for the installation; an installation upgraded from an earlier release receives the new rules relaxed and keeps its lifecycle values until an administrator clicks *Use the shipped defaults* (see `docs/OPERATIONS.md`, *Enforcement*).

### Demo accounts

When the demo dataset is loaded (`SEED_DEMO_DATA=true`), these accounts exist in addition to the administrator. Password for all demo users: `Demo@12345`.

| Role | Account |
| --- | --- |
| Service manager | `ananya.krishnan@msp.local` |
| Account manager | `vikram.mehta@msp.local` |
| NOC manager / NOC engineer | `rajesh.kumar@msp.local` / `priya.sharma@msp.local` |
| Network lead / Firewall lead | `arvind.menon@msp.local` / `kavya.raghavan@msp.local` |
| Storage & backup lead / Database lead / Collaboration (Microsoft 365) lead | `tarun.bhatt@msp.local` / `nandini.chandrasekhar@msp.local` / `joseph.mathew@msp.local` |
| SOC manager / SOC analyst | `sneha.iyer@msp.local` / `fatima.siddiqui@msp.local` |
| Service desk | `meera.pillai@msp.local` |
| Field engineer (scoped to assigned customers) | `suresh.reddy@msp.local` |
| CMDB / contract administrators | `daniel.fernandes@msp.local` / `lakshmi.narayanan@msp.local` |
| Management / auditor | `sarah.thompson@msp.local` / `nikhil.bose@msp.local` |
| Customer portal administrator (ABC Manufacturing) | `manish.agarwal@abc-manufacturing.example` |
| Customer portal user (Meridian Bank) | `imran.shaikh@meridianbank.example` |

The dataset contains 10 customers, 22 contracts with entitlements and scope, ~290 configuration items with relationships, ~450 tickets with 120 days of SLA history routed to the thirteen default teams (the requests on the loaded catalog with their forms, teams and approvals; the 33 non-destructive Low-risk standard-change candidates activated as the demo CAB's decision, with six standard changes raised from the templates) (23 staff: every team has a lead, every team that carries tickets a lead and two engineers), on-call rotas and escalation policies for the shift teams, field visits, maintenance programs, knowledge articles and monitoring/SIEM events. Set `SEED_DEMO_DATA=false` for a clean production start.

* API documentation: http://localhost:8080/api/docs
* Health: http://localhost:8080/api/health
* Local email sink (dev profile): `docker compose --profile dev up -d` then http://localhost:8025

## Services

| Service | Role |
| --- | --- |
| `app` | API + web UI (stateless; scale with replicas behind a load balancer) |
| `worker` | SLA monitoring, notifications, scheduled reports, discovery, maintenance jobs |
| `postgres` | PostgreSQL 16, system of record, row-level security per customer |
| `redis` | Job queues and rate limiting |

## Documentation

* [Architecture and design decisions](docs/ARCHITECTURE.md)
* [Operations: backup, HA, upgrades, monitoring](docs/OPERATIONS.md)
* [Security model](docs/SECURITY.md)
* [Development guide](docs/DEVELOPMENT.md)

## Technology

TypeScript · Node.js 22 · Fastify · PostgreSQL 16 · Redis · BullMQ · Drizzle ORM · React 19 · Vite · Tailwind CSS. See the architecture document for the reasoning behind each choice.
