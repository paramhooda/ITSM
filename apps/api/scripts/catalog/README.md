# Catalog defaults generator

The owner's three catalog masters are the source of the platform's default classification trees, request catalog and standard-change candidates. This folder turns the workbooks into the data files the seed loads, so the UAT team can reproduce every loaded row from the files they were given.

```
masters/incident_catalog.xlsx          30_All_Catalog_Values  (ID, Service Area, Catalog, Incident Type, ...)
masters/service_request_catalog.xlsx   05_Catalog_Master      (Activity ID, Main/Sub/Child Category, Activity, Approval Required, Fulfillment Class, Assignment Group, ...)
masters/change_activity_master.xlsx    05_Activity_Master     (Change ID, Main/Sub/Child Category, Change Activity, risk and approval attributes, ...)
```

The third file was uploaded as a "problem activity master"; it is the change activity master (see `docs/CATALOG-DEFAULTS.md`, first paragraph).

## Running it

```bash
cd apps/api
node scripts/catalog/generate-defaults.mjs            # reads scripts/catalog/masters
node scripts/catalog/generate-defaults.mjs /some/dir  # or any folder holding the three workbooks (names must contain incident_catalog, service_request_catalog, activity_master)
node scripts/catalog/write-report.mjs                 # re-render docs/CATALOG-DEFAULTS.md from the existing report.json
```

It writes `src/seed/catalog/data/{incident-tree,activity-tree,change-activities,request-items,report}.json` and `docs/CATALOG-DEFAULTS.md`, then prints the counts. The output is deterministic (stable order, two-space JSON, no timestamps): a re-run on the same workbooks is a no-op diff, and each data file's `_source` block carries the file name, sheet, header row, row count and SHA-256 of the workbook it came from.

The script asserts what the plan relies on (row counts, 24 roots with the expected keys, 233 distinct category keys of at most 64 characters, 1,467 leaf keys, the N5 spelling counts, the Q10 inactive set, the N13 enum values, CAB = high risk, 498 request items with unique keys, every assignment group in `teams-map.json`, the N16 portal-hidden count, every form kind well formed and applied to at least one item, the Q13 anomaly ids against the master's flags) and exits non-zero without writing anything when a workbook changed in a way the rules do not cover.

## Files

| File | What it holds |
|---|---|
| `generate-defaults.mjs` | header detection (the header is the row whose first cell is `ID`, `Activity ID` or `Original S.No`), blank-row skipping, the tree build, the assertions, the data files and the report |
| `rules.mjs` | the normalisation rules N1 to N18 as data and small pure functions: conjunction, governance plural, UK spelling with expected counts, slug keys, synonym roots, domain per root, the Q10 inactive set, the change attribute enums, the excluded columns |
| `forms.mjs` | the N17 generic request forms: nine form kinds (account creation, permission change, password reset, account disablement, review or report deliverable, capacity assessment, user creation, access grant or revocation, restore) with their fields, and the activity-name rules that pick one; the kinds' fields travel in `request-items.json` under `forms` |
| `write-report.mjs` | renders `docs/CATALOG-DEFAULTS.md` from `report.json` |
| `sla-defaults-doc.mjs`, `teams-doc.mjs` | documentation mirrors of the SLA policy and fulfilment class seeds (`seed/catalog/sla.ts`, `seed/options.ts`) and of the teams, the assignment-group map and the routing rules (`seed/options.ts`, `seed/catalog/routing.ts`), rendered by `write-report.mjs` and pinned to the code by `test/sla-defaults.test.ts` and `test/teams-defaults.test.ts` |
| `masters/` | the three workbooks as uploaded |

## How the data is shaped

Every tree row is `{ key, label, parent?, domain, appliesTo, sortOrder, inactive?, metadata }`:

- roots (`ticket_service_area`): key = slug of the label; `metadata.source` is `incident`, `activity` or `both`; `metadata.sourceNames` lists the master names merged into the root (N18);
- categories (`ticket_category`): key = `<root>__<slug>` (`network__firewall_incident`, `backup_recovery__backup_jobs`); `metadata.sourceLevel` is `catalog` (incident master) or `sub` (activity masters), with `requestSub` / `changeSub` flags;
- leaves (`ticket_subcategory`): key = the master id (`inc_0001`, `chg_0001`); incident types carry `metadata.sourceId` and `metadata.other`; change activities carry the normalised attributes (`facet`, `standardCandidate`, `risk`, `downtime`, `independentTester`, `customerApproval`, `securityApproval`, `commercialDependency`, `processRoute`).

Every request item (`request-items.json` `items`) is `{ key, name, description, sub, team, approval, class, portalVisible, formKind, sortOrder, metadata }`: key = the master id (`n_0001`, `m3_0333`), description = the `Main › Sub › Child` path, `sub` the activity sub's category key, `team` the team key its assignment group folds onto (`teams-map.json`), `approval` the master's Yes/No, `class` the fulfilment class key (`f1` to `f4`), `portalVisible` false for the N16 internal items, `formKind` one of the `forms` keys or null (the required *Details* field then), `metadata` with `sourceId`, `child`, `assignmentGroup`, `fulfilmentClass` and the rule flags (`portalHiddenBy`, `formBy`).

`appliesTo` slices the trees per ticket type: incident roots and catalogs `['incident','problem']`, activity-only roots `['request','change']`, roots present in both masters `[]` (every type), request-only subs `['request']`, change-only subs `['change']`, shared subs `['request','change']`, change activities `['change']`.

The seed (`src/seed/catalog/`) inserts every row if missing by `(type, key)` and never updates an existing one, so the generator can be re-run and re-seeded on an installation without touching an administrator's edits; a new row in the masters appears, a changed label does not (change it in Option lists, or ship a stamped upgrade).
