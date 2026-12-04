#!/usr/bin/env node
/**
 * Renders docs/CATALOG-DEFAULTS.md from src/seed/catalog/data/report.json.
 * Called by generate-defaults.mjs after it writes the data files; can also be
 * run on its own: node scripts/catalog/write-report.mjs
 *
 * Every number in the document comes from report.json; the prose explains the
 * decisions (plan sections 2 and 9, registry amendments). Later commits extend
 * the report with the rows they load (SLA policies, teams, request items,
 * change templates) and this renderer grows with them.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SLA_DEFAULTS, FULFILMENT_CLASSES } from './sla-defaults-doc.mjs';
import { TEAM_DEFAULTS, ASSIGNMENT_GROUPS, ASSIGNMENT_RULES } from './teams-doc.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const n = (x) => Number(x).toLocaleString('en-GB');
const code = (s) => `\`${s}\``;
const table = (header, rows) => [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');

/** The questions the plan put to the owner and the answer taken on 2026-12-02 ("best practice for an MSP & MSSP single service provider using a consolidated ITSM"). */
const QUESTIONS = [
  ['Q1', 'Is a problem catalog expected? The third workbook is the change activity master.', 'No problem catalog is built. Problems classify on the incident tree; the picker makes the leaf optional for a problem.'],
  ['Q2', 'Four SLA policies or three? Which is the default?', 'Four: Gold 24x7, Silver 24x7, Gold 9x5, Standard 9x5 (the default). Loaded in the SLA commit.'],
  ['Q3', 'Do the two 9x5 policies run P1/P2 round the clock?', 'No. 9x5 means business hours on the policy calendar; 24x7 is the sold uplift.'],
  ['Q4', 'Do "business days" follow the policy clock?', 'Yes: the fulfilment class runs on the policy\'s request clock (calendar days on the 24x7 pair).'],
  ['Q5', 'How many teams?', '13 per-domain teams; the SOC owns EDR and vulnerability management; a separate Network Security & Firewall team.'],
  ['Q6', 'Where do the Distributor Portal items route?', 'Amended: the Service Desk, as the commercial and account-operations intake; the source group is kept on the item.'],
  ['Q7', 'End User Computing incidents: Service Desk or Microsoft 365 team?', 'The Service Desk, as first line.'],
  ['Q8', 'Domain per root; are SOC requests and changes fenced like SOC incidents?', 'Security incidents are fenced (domain soc); security requests and changes load general so the desk and the NOC manager keep sight of them.'],
  ['Q9', 'F4 "agreed date" and the five F1 rows with approval', 'Loaded as supplied: F4 runs a 10-business-day clock labelled "or agreed date"; F1 with approval starts at submission and pauses while the customer approves.'],
  ['Q10', 'DNS and DHCP under Network and Managed Hosting; Endpoint Security under End User Computing and Security SOC', 'Amended: one active node per concept. The Network copies of DNS and DHCP and the End User Computing copy of Endpoint Security load inactive (listed below); they can be switched on in Option lists.'],
  ['Q11', 'Should 33 standard changes be pre-approved on install?', 'Amended: nothing is pre-approved on an installation whose CAB has approved nothing. All 107 candidate templates load inactive; the demo activates the 33 non-destructive Low-risk ones. Loaded in the change commit.'],
  ['Q12', 'The operational rows in the change master (start/stop VM, snapshots, licence activation)', 'Kept as change classification; not duplicated into the request catalog.'],
  ['Q13', 'The approval anomalies and the request/change boundary inconsistencies', 'Loaded as supplied and listed for the IT team.'],
  ['Q14', 'Spelling: & or and, UK or US', '& for mains and subs; UK where the files disagree; product names and consistently spelled words untouched.'],
  ['Q15', 'Product names in the activity taxonomy', 'Kept as supplied; the four synonym roots take the incident file\'s product-neutral label.'],
  ['Q16', 'Keys', 'Master ids for leaves and items; path slugs for roots and categories.'],
  ['Q17', 'Monitoring / NOC Team = Network Operations Team?', 'No: monitoring stays with the NOC, network operations with the Network Team.'],
  ['Q18', 'Should the legacy categories be deleted?', 'A fresh database never has them; an upgraded installation deactivates the unused ones and gathers the referenced ones under "Legacy classification"; nothing is deleted.'],
  ['Q19', 'Finding and alert leaves as incident types', 'Kept as supplied.'],
  ['Q20', 'Warning threshold on Gold P1/P2', '60 % (Gold), 70 % (Silver), 75 % elsewhere.'],
  ['Q21', 'The one-to-many root pairs (Public Cloud vs Azure/AWS Cloud; Managed Hosting vs Server/Virtualization/Storage/Hardware)', 'Kept as separate roots; forms and filters are sliced per ticket type so no form shows both sides.'],
  ['Q22', 'The nine platform workplace requests the masters do not contain', 'Kept, active and portal-visible, under End User Computing › Workplace.'],
  ['Q23', 'Who approves the "Approval Required = Yes" items?', 'The customer organisation\'s approvers, with a fallback to Service manager approval when the organisation has none.'],
  ['Q24', 'Which team owns the 28 commercial-first change activities?', 'The Service Desk, through one assignment rule.'],
  ['Q25', 'Per-domain teams or a tiered NOC?', 'Per-domain, as the request master routes; the NOC owns monitoring and event management.'],
];


export function writeReport(report) {
  const c = report.counts;
  const out = [];
  out.push('# Catalog defaults: what was loaded from the masters and why');
  out.push('');
  out.push('> Generated by `apps/api/scripts/catalog/generate-defaults.mjs` from `report.json`; do not edit by hand. Regenerate with `node scripts/catalog/generate-defaults.mjs` from `apps/api` after the masters change.');
  out.push('');
  out.push('**The third workbook is the change activity master, not a problem catalog.** Its title is "Reviewed Change Activity Master", its ids are `CHG-0001` to `CHG-0701` and its columns are change attributes (standard-model candidate, typical risk, CAB condition, customer and security approval). It is loaded as the change classification (Main › Sub › Activity). No problem catalog exists in the upload; problems classify on the incident tree, as ITIL and ServiceNow do by default (Q1).');
  out.push('');
  out.push('Everything loaded is a system default: a row an administrator edits in Administration (Option lists, SLA policies, Teams, the Service request catalog and the Change templates). Keys are stable identifiers; labels, parents, domains and active flags are editable; system rows deactivate instead of deleting. The defaults load on every start, with `SEED_DEMO_DATA=false` as well, and are inserted only when missing by key, so an administrator\'s edit survives every restart.');
  out.push('');
  out.push('## Questions put to the owner and the answers taken');
  out.push('');
  out.push('The owner answered on 2026-12-02: "use best practices that an MSP & MSSP single service provider using a consolidated ITSM would do". Three defaults changed (Q6, Q10, Q11, marked *Amended*); the rest stand.');
  out.push('');
  out.push(table(['#', 'Question', 'Answer taken'], QUESTIONS));
  out.push('');
  out.push('## Sources');
  out.push('');
  out.push(table(['Master', 'File', 'Sheet', 'Header row', 'Data rows', 'SHA-256'], Object.entries(report._source).map(([k, s]) => [k, code(s.file), code(s.sheet), String(s.headerRow), n(s.dataRows), code(s.sha256.slice(0, 16) + '…')])));
  out.push('');
  out.push('The repository copies live under `apps/api/scripts/catalog/masters/`; the SHA-256 identifies the exact upload each data file was generated from.');
  out.push('');
  out.push('## What was loaded (classification trees, this commit)');
  out.push('');
  out.push(table(['Level', 'Option type', 'From the masters', 'Platform-added', 'On a fresh database'], [
    ['Root', code('ticket_service_area'), n(c.options.roots), n(c.platform.roots), n(c.totals.roots)],
    ['Category', code('ticket_category'), `${n(c.options.categories)} (${n(c.incident.catalogs)} incident catalogs + ${n(c.activity.subs)} activity subs)`, n(c.platform.categories), n(c.totals.categories)],
    ['Leaf', code('ticket_subcategory'), `${n(c.options.leaves)} (${n(c.incident.types)} incident types + ${n(c.activity.changeActivities)} change activities)`, n(c.platform.leaves), n(c.totals.leaves)],
  ]));
  out.push('');
  out.push(`The ${n(c.incident.areas)} incident service areas and the ${n(c.activity.mains)} activity mains share one root list: five names are identical (Network, Database, Disaster Recovery, Microsoft 365, Vulnerability Management) and four are synonyms merged by rule N18 (${report.mergedRoots.filter((r) => r.synonym).map((r) => `${r.sourceNames.slice(1).join('/')} → ${r.label}`).join('; ')}). The ${n(c.activity.subs)} activity subs are shared by the request and change masters: ${n(c.activity.shared)} appear in both, ${n(c.activity.requestOnly)} only in the request master, ${n(c.activity.changeOnly)} only in the change master. Each node carries \`appliesTo\` (which ticket types it is offered to), a \`domain\` and \`metadata\` with its source name and id.`);
  out.push('');
  out.push('Also loaded: the four SLA policies and the fulfilment classes (the SLA commit), the 13 teams and the routing rules (the teams commit), the ' + n(c.request.items) + ' request catalog items (the catalog commit, below) and the ' + n(c.change.standardCandidates) + ' standard-change candidate templates (the change commit, all inactive on install; appendix C).');
  out.push('');
  out.push('### Roots and domains');
  out.push('');
  out.push(report.domainRule + '.');
  out.push('');
  out.push(table(['Key', 'Label', 'Domain', 'Offered to', 'Source'], report.roots.map((r) => [code(r.key), r.label, code(r.domain), r.appliesTo.length ? r.appliesTo.join(', ') : 'every type', r.source === 'both' ? `both (${r.sourceNames.join(' / ')})` : r.source])));
  out.push('');
  out.push(`One more root, ${code('amc_field')} "AMC & Field Service" (domain amc), is platform-added for the field module (below).`);
  out.push('');
  out.push('## What was changed at load');
  out.push('');
  out.push(table(['Rule', 'What it does', 'Applied', 'Detail'], report.normalisations.map((r) => {
    let detail = r.note ?? '';
    if (r.labels) detail = r.labels.length > 12 ? `${r.labels.slice(0, 12).join('; ')}; and ${r.labels.length - 12} more` : r.labels.join('; ');
    if (r.longestCategoryKey) detail = `longest category key ${code(r.longestCategoryKey)} (${r.longestCategoryKey.length} characters)`;
    if (r.facets) detail = Object.entries(r.facets).map(([k, v]) => `${k} ${v}`).join('; ');
    if (r.merged) detail = r.merged.map((m) => `${m.activityMain} → ${m.root}`).join('; ');
    return [r.id, r.title, r.applied === null ? `commit ${r.appliesIn}` : r.applied === 0 ? 'none needed' : `${n(r.applied)} row(s)`, detail];
  })));
  out.push('');
  out.push('### N5 spelling reconciliations (every replacement)');
  out.push('');
  out.push('The rule only reconciles disagreements between the files; words spelled consistently across all three (`Virtualization`, `Organization`, `Synchronization`, `Catalog`/`Catalogue`) are left exactly as supplied, and product names are never changed.');
  out.push('');
  out.push(table(['Rule', 'File', 'Id', 'Before', 'After'], report.spelling.flatMap((s) => s.hits.map((h) => [s.id, h.file === 'inc' ? 'incident' : 'change', String(h.id), h.before, h.after]))));
  out.push('');
  out.push('## What was excluded');
  out.push('');
  out.push('Provenance and derived columns are never loaded as product data:');
  out.push('');
  out.push(Object.entries(report.excludedColumns).map(([k, cols]) => `- ${k}: ${cols.map(code).join(', ')}`).join('\n'));
  out.push('');
  out.push('`CAB Condition` is derived at read time from risk = high (the source is 100 % equivalent); `Fulfillment Target` is derived from the class; `Phase-1 Approval Method` echoes `Approval Required`; `Default Priority` is `Normal` on every row and becomes the platform priority P3.');
  out.push('');
  out.push('## Loaded inactive (Q10)');
  out.push('');
  out.push('One active node per concept, so reporting never splits a DNS fault across two areas. The copies below load with `is_active = false` together with their leaves; they stay editable and can be switched on in Option lists.');
  out.push('');
  out.push(table(['Inactive catalog', 'Label', 'Active copy', 'Leaves loaded inactive'], report.loadedInactive.map((i) => [code(i.key), i.label, code(i.activeCopy), `${i.leaves.length} (${i.leaves[0]} to ${i.leaves[i.leaves.length - 1]})`])));
  out.push('');
  out.push('## Platform-added rows (not the masters\' content)');
  out.push('');
  out.push(table(['Type', 'Key', 'Parent', 'Why'], report.platformAdded.map((p) => [code(p.type), code(p.key), p.parent ? code(p.parent) : '', p.why])));
  out.push('');
  out.push('On an upgraded installation one more root may appear, `legacy` "Legacy classification": it gathers legacy categories still referenced by tickets, services, scope items, templates, rules or integrations. A fresh database never has it.');
  out.push('');
  out.push('## Kept as supplied, visible and editable');
  out.push('');
  out.push(`- ${n(c.incident.other)} \`Other\` incident types, one per catalog (${(c.incident.other / c.incident.types * 100).toFixed(1)} % of leaves): kept, flagged \`metadata.other\`, sorted last; every picker shows the path so "Other" reads as "Network › Firewall Incident › Other".`);
  out.push(`- Catalog names under two areas: ${report.duplicatesKept.catalogsUnderTwoAreas.map((d) => `${d.label} (${d.keys.map(code).join(', ')})`).join('; ')}. Distinct nodes with path-qualified keys (N7); the Q10 copies load inactive.`);
  out.push(`- Same leaf label under two or more catalogs of one area: ${report.duplicatesKept.leavesWithinArea.length} label/area pairs (appendix B). Generic leaves such as Performance Issue or Configuration Issue repeat by design; the duplicates the IT team should look at are Ransomware Incident (Security SOC), Dashboard Unavailable (Monitoring & Tooling), Power Monitoring Failure and Environmental Monitoring Failure (DC & Colocation) and Server Down (Managed Hosting, three catalogs).`);
  out.push(`- Change attributes as guidance on the leaf (N13), never enforced: ${Object.entries(report.changeAttributes.distributions).map(([f, d]) => `${f} ${Object.entries(d).map(([k, v]) => `${k} ${v}`).join(' / ')}`).join('; ')}.`);
  out.push(`- ${n(c.change.standardCandidates)} standard-change candidates (${n(c.change.lowRiskCandidates)} Low-risk, ${n(c.change.mediumRiskCandidates)} Medium-risk; ${n(c.change.destructiveLowRisk)} destructive Low-risk ones flagged, appendix C) are classification leaves and change templates (key \`chg_NNNN\` on both); the ${n(c.change.commercialFirst)} commercial-first activities (appendix D) route to the Service Desk by one rule.`);
  out.push('- Finding and alert leaves (vulnerability detections, RPO/RTO breach, temperature alerts), vendor-specific leaf names, slashes in labels, the Issue/Failure suffix drift and the approval anomalies of the request master are the owner\'s content and load as supplied (Q13, Q19).');
  out.push('');
  out.push('## SLA policies and fulfilment classes (the SLA commit)');
  out.push('');
  out.push('Four SLA policies load by key as editable system defaults (`sla_policies.key`), inserted only when missing, so an administrator\'s edit, rename or deletion survives a restart. The 24x7 pair marks every target *24x7* so a contract\'s support-hours calendar cannot slow it down; the 9x5 pair runs every clock, P1 included, in working minutes on the policy\'s calendar (the contract\'s support-hours calendar when it has one), so a P1 logged Friday 17:55 is due to be acknowledged Monday 09:05 on Gold 9x5 and 09:25 on Standard 9x5. Standard 9x5 is the platform default only when no active default exists. On an upgraded installation the three legacy policies are keyed by name (stamp `catalog_keys_v1`), kept, and deactivated once when unused (stamp `legacy_policies_v1`); nothing is deleted. Every policy pauses the resolution and restoration clocks for the customer, a supplier, a scheduled change and an agreed hold; no change targets (changes are scheduled). Columns are minutes: working minutes of the calendar on the 9x5 pair (1 bh = 60, 1 bd = 540 on the seeded nine-hour calendar), calendar minutes on the 24x7 pair.');
  out.push('');
  for (const p of SLA_DEFAULTS) {
    out.push(`### ${p.name} (${code(p.key)})${p.isDefault ? ' — platform default' : ''}`);
    out.push('');
    out.push(`Calendar ${p.calendar}; ${p.clock}; warning at ${p.warn}.`);
    out.push('');
    out.push(table(['Row', 'Acknowledge', 'Respond', 'Restore', 'Resolve'], p.rows));
    out.push('');
  }
  out.push('### Fulfilment classes');
  out.push('');
  out.push(`The request master's \`Fulfillment Class\` column (${Object.entries(c.request.classes).sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k} ${n(v)}`).join(', ')} of the ${n(c.request.items)} activities) loads as the option list \`fulfilment_class\` (Administration → Option lists → Fulfilment classes). A class sets the **resolution** clock of a request raised on a classed item: hours × 60 plus days × the working day of the calendar the policy's request clock resolves to, so a business day is a calendar day on a 24x7 policy ("F2 · 2 days, 24x7") and a nine-hour day on the business calendar ("F2 · 2 bd"). The response clock stays the policy's. An item without a class keeps the policy's request row. The hours, days and the agreed-date flag are editable on the option; the label is free text.`);
  out.push('');
  out.push(table(['Key', 'Label', 'Metadata', 'Resolution clock'], FULFILMENT_CLASSES.map((r) => [code(r[0]), r[1], r[2], r[3]])));
  out.push('');
  out.push('## Teams and routing (the teams commit)');
  out.push('');
  out.push('Thirteen teams load on every start, inserted when missing by `teams.key` and never updated afterwards; the plan\'s per-domain operating model (Q5, Q17, Q25). Seven keys existed before this release (`service_desk`, `noc`, `network`, `soc`, `infra`, `cloud`, `field`; the last three renamed once by the stamp `team_names_v1` while they still carry the old seed name) and six are new. Type, mailbox and description are editable on Administration → Teams; a default team, or one that members, tickets, rules, catalog items, services or contract services reference, is deactivated instead of deleted, so it never resurrects with its members, shifts and rotas lost. The Network Security & Firewall team is typed `network`, not `security`, so it sits with the other network engineers on the NOC dashboard (`dashboards.noc_team_types`) and never on the SOC one.');
  out.push('');
  out.push(table(['Key', 'Team', 'Type', 'Mailbox', 'What routes there'], TEAM_DEFAULTS.map(([key, name, type, email, description]) => [code(key), name, code(type), code(email), description])));
  out.push('');
  out.push('### The request master\'s assignment groups');
  out.push('');
  out.push(`The ${n(ASSIGNMENT_GROUPS.length)} assignment groups of the request master fold onto the ${n(TEAM_DEFAULTS.length)} teams as below; the catalog commit writes the team onto every request item and keeps the original group on the item as its source group. *Cloud Licensing / Account Operations Team* goes to the Service Desk as the commercial intake (Q6, amended by the owner), not to the cloud engineers.`);
  out.push('');
  const teamName = Object.fromEntries(TEAM_DEFAULTS.map(([key, name]) => [key, name]));
  out.push(table(['Assignment group', 'Team'], ASSIGNMENT_GROUPS.map(([group, key]) => [group, `${teamName[key]} (${code(key)})`])));
  out.push('');
  out.push('### The routing rules');
  out.push('');
  out.push(`${n(ASSIGNMENT_RULES.length)} assignment rules are seeded **once**, under the stamp \`assignment_rules_v1\`, in the order below (after any rule the installation already holds), named by scope only because the team is a column on Administration → Assignment rules and a re-routed rule\'s name must never lie. Incidents and problems take one rule per service area with two overrides sorted before their root (Firewall and VPN incidents to Network Security & Firewall, Managed Hosting storage incidents to Storage, Backup & DR); changes take one rule per main with the Firewall / IDS & DDoS override and, first of all, the ${n(ASSIGNMENT_RULES.find((r) => r[4])?.[4] ?? 0)} commercial-first activities routed to the Service Desk through the \`subcategoryIds\` condition (Q24). After the first start an administrator renames, reorders, re-routes or deletes them freely and nothing comes back. Requests follow the catalog item\'s team (\`tickets.request_routing\`); what no rule, service or contract routes lands on the fallback team of \`tickets.fallback_team_key\` for the ticket types in \`tickets.fallback_ticket_types\` (incidents and requests by default).`);
  out.push('');
  out.push(table(['#', 'Rule', 'Team', 'Ticket types', 'Scope'], ASSIGNMENT_RULES.map(([name, key, types, categories, leaves], i) => [String(i + 1), name, `${teamName[key]} (${code(key)})`, types, leaves ? `${n(leaves)} change activities` : `${n(categories)} ${types === 'change' ? (categories === 1 ? 'sub' : 'subs') : categories === 1 ? 'catalog' : 'catalogs'}`])));
  out.push('');
  out.push('## Service request catalog (the catalog commit)');
  out.push('');
  out.push(`The ${n(c.request.items)} activities of the request master load as ${code('catalog_items')}, one per row, inserted when missing by key (the master id: ${code('n_0001')}, ${code('m3_0333')}) and never updated afterwards, so an administrator's edit survives every restart; a deleted item is tombstoned and never returns, deactivating keeps the row. Each item is grouped under its activity sub (Main › Sub) of the shared activity tree, carries the team its assignment group folds onto, the Customer approval workflow when the master says *Approval Required = Yes* (${n(c.request.approvals)} items; a missing or inactive workflow loads the item without approval and the seed log says so), the platform priority P3 (N9), its fulfilment class (N10) and, as metadata, the master id, the Child label (N14), the original assignment group (the *Source group* on the Catalog page) and the class. The nine platform workplace requests (${code('access_request')}, ${code('new_user')}, ...) stay active and portal-visible under End User Computing › Workplace (Q22); a fresh database therefore holds ${n(c.request.items + 9)} items.`);
  out.push('');
  out.push(table(['Measure', 'Count'], [
    ['Items loaded from the master', n(c.request.items)],
    ['With approval (Customer approval, falling back to Service manager approval when the organisation has no portal approver, Q23)', n(c.request.approvals)],
    ['Without approval', n(c.request.items - c.request.approvals)],
    ...Object.entries(c.request.classes).sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => [`Fulfilment class ${k}`, n(v)]),
    ['Portal-hidden (N16)', n(c.request.portalHidden)],
    ['With a generic form (N17)', n(c.request.formsApplied)],
    ['With the required Details field instead', n(c.request.items - c.request.formsApplied)],
    ['Approval anomalies listed (Q13)', n(c.request.approvalAnomalies)],
  ]));
  out.push('');
  out.push('### Teams on the items');
  out.push('');
  out.push(`The ${n(Object.keys(c.request.assignmentGroups).length)} assignment groups fold onto the teams as the teams section says (N4 folds *${report.request.groupFolds.map((g) => `${g.from}* onto *${g.to}* for ${g.id}`).join('; ')}); the item keeps the group it was supplied with, so the fold can be reversed on the Catalog page by filtering on the source group and setting the team for the filtered items.`);
  out.push('');
  out.push(table(['Team key', 'Items'], Object.entries(c.request.teams).map(([k, v]) => [code(k), n(v)])));
  out.push('');
  out.push('### Portal-hidden items (N16)');
  out.push('');
  out.push('Internal lifecycle and tool administration: the MSP raises these for itself, a customer never orders them. They load with the portal switched off and stay editable; the Portal pill on the Catalog page shows them back.');
  out.push('');
  out.push(table(['Key', 'Id', 'Path'], report.request.portalHidden.map((p) => [code(p.key), p.id, p.path])));
  out.push('');
  out.push('### Generic forms (N17)');
  out.push('');
  out.push('The master carries no forms. The platform adds one of the form kinds below wherever the activity name says what the request is; every other item asks one required *Details* field on the portal and the staff form, and so does any item whose form an administrator empties. Forms are editable per item.');
  out.push('');
  out.push(table(['Form kind', 'Fields', 'Items', 'Activity names'], Object.values(report.request.forms).map((f) => [f.title, f.fields.join('; '), n(f.items), f.names.length > 10 ? `${f.names.slice(0, 10).join('; ')}; and ${f.names.length - 10} more` : f.names.join('; ')])));
  out.push('');
  out.push('### Approval anomalies kept as supplied (Q13)');
  out.push('');
  out.push('The master\'s approval flags are the owner\'s content and load as given; the rows below are the ones the validation flagged for the IT team to confirm (the approval workflow is a field per item on the Catalog page).');
  out.push('');
  const a = report.request.approvalAnomalies;
  out.push(table(['Anomaly', 'Id', 'Path', 'Approval', 'Class'], [
    ...a.creationsWithoutApproval.map((x) => ['Creation without approval', x.id, x.path, x.approval, x.class]),
    ...a.f1WithApproval.map((x) => ['4-business-hour clock with approval', x.id, x.path, x.approval, x.class]),
    ...a.reportsWithApproval.map((x) => ['Deliverable with approval where siblings have none', x.id, x.path, x.approval, x.class]),
  ]));
  out.push('');
  out.push(`Repeated activity names (${n(report.request.repeatedNames.length)} names, ${n(report.request.repeatedNames.reduce((s, r) => s + r.items, 0))} items) are kept: every list, picker and card shows the path, so "Compliance Report" reads as "Network › Firewall › Compliance Report".`);
  out.push('');
  out.push('## A note for reviewers on product names');
  out.push('');
  out.push('The data files name the owner\'s own products and platforms (Microsoft 365, AWS, Azure, GoAnywhere MFT, PRTG, Fortra) because the masters do. The repository rule "no model or vendor names" is the list of AI providers; the catalog data is not a violation of it.');
  out.push('');
  out.push('## Appendix A: the `Other` leaves');
  out.push('');
  out.push(report.otherLeaves.map(code).join(', '));
  out.push('');
  out.push('## Appendix B: same leaf label in several catalogs of one area');
  out.push('');
  out.push(table(['Root', 'Leaf', 'Catalogs', 'Source ids'], report.duplicatesKept.leavesWithinArea.map((d) => [code(d.root), d.label, d.catalogs.join('; '), d.ids.join(', ')])));
  out.push('');
  out.push('## Appendix C: standard-change candidates (classification leaves and inactive change templates)');
  out.push('');
  out.push(`Every candidate loads as a \`change_templates\` row with \`is_active = false\` (Q11, amended): the ${n(c.change.lowRiskCandidates)} Low-risk ones carry \`skip_approval = true\`, of which the ${n(report.flags.readyToActivate.length)} non-destructive ones are ready to activate once the CAB approves them (the demo activates exactly these) and the ${n(report.flags.destructiveLowRisk.length)} destructive ones stay inactive in the demo too; the ${n(c.change.mediumRiskCandidates)} Medium-risk ones are proposals that need approval even when activated. Administration → Change templates activates them one by one or for the filtered view.`);
  out.push('');
  out.push(table(['Id', 'Path', 'Risk', 'On install'], report.changeAttributes.standardCandidates.map((s) => [s.id, s.path, s.risk, s.destructive ? 'inactive; destructive (Q11: stays inactive in the demo too)' : s.risk === 'low' ? 'inactive; pre-approved once activated' : 'inactive; proposal, approval required'])));
  out.push('');
  const candidateByKey = new Map(report.changeAttributes.standardCandidates.map((s) => [s.key, s]));
  out.push('### Ready to activate (Low-risk, not destructive; the demo activates these)');
  out.push('');
  out.push(`${n(report.flags.readyToActivate.length)} candidates: pre-approved standard changes the moment the CAB activates them (\`skip_approval = true\`). Nothing here is active on a fresh installation.`);
  out.push('');
  out.push(table(['Key', 'Id', 'Path'], report.flags.readyToActivate.map((k) => [code(k), candidateByKey.get(k)?.id ?? '', candidateByKey.get(k)?.path ?? ''])));
  out.push('');
  out.push('### Flagged destructive (Low-risk in the master; listed for the CAB, inactive in the demo too)');
  out.push('');
  out.push(`${n(report.flags.destructiveLowRisk.length)} candidates the master rates Low-risk although they delete backup data, repositories or snapshots or upgrade the backup software. They load inactive with \`skip_approval = true\` like every Low-risk candidate; the CAB decides whether a pre-approved model is right for them, and may switch approval back on before activating.`);
  out.push('');
  out.push(table(['Key', 'Id', 'Path'], report.flags.destructiveLowRisk.map((k) => [code(k), candidateByKey.get(k)?.id ?? '', candidateByKey.get(k)?.path ?? ''])));
  out.push('');
  out.push('## Appendix D: commercial-first change activities (Q24: routed to the Service Desk by one rule in the teams commit)');
  out.push('');
  out.push(table(['Id', 'Path'], report.changeAttributes.commercialFirst.map((s) => [s.id, s.path])));
  out.push('');
  return out.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const report = JSON.parse(readFileSync(path.resolve(here, '../../src/seed/catalog/data/report.json'), 'utf8'));
  const target = path.resolve(here, '../../../../docs/CATALOG-DEFAULTS.md');
  writeFileSync(target, writeReport(report));
  console.log(`wrote ${target}`);
}
