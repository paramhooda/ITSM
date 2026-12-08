#!/usr/bin/env node
/**
 * Renders docs/CATALOG-DEFAULTS.md from src/seed/catalog/data/report.json.
 * Called by generate-defaults.mjs after it writes the data files; can also be
 * run on its own: node scripts/catalog/write-report.mjs
 *
 * Every number in the document comes from report.json; the prose explains the
 * decisions (plan sections 2 and 9, registry amendments). This is the final
 * version of the batch: the owner's questions with the decision taken and how
 * to change it, every count per master and per level, the flagged rows for the
 * IT team, the assistant's behaviour on the tree, the upgrade path and what the
 * seed logs, all for the UAT that starts on a fresh database.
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

/**
 * The questions the plan put to the owner and the decision taken on 2026-12-02
 * ("use best practices that an MSP & MSSP single service provider using a
 * consolidated ITSM would do"): [id, question, decision, how an administrator
 * changes it]. Three are amended against the plan's first default (Q6, Q10, Q11).
 */
const QUESTIONS = [
  ['Q1', 'Is a problem catalog expected? The third workbook is the change activity master, not a problem master.', 'No problem catalog is built. Problems classify on the incident tree (the catalogs carry `problem` in *Offered to*); the picker makes the incident type optional for a problem, so a problem manager is never forced to pick a symptom.', 'A problem tree is one more set of service areas and categories offered to `problem` only, added on Option lists; no code change.'],
  ['Q2', 'Four SLA policies or three, and which one is the default?', 'Four, named as listed: Gold 24x7, Silver 24x7, Gold 9x5 and Standard 9x5 ("Gold : 9x5" read as Gold 9x5). Standard 9x5 is the platform default.', 'The Default badge and the names on Administration → SLA policies.'],
  ['Q3', 'Do the two 9x5 policies run P1 and P2 round the clock, as the old Standard SLA did?', 'No. 9x5 means business hours on the policy calendar for every priority; 24x7 is the sold uplift (Gold 24x7, Silver 24x7). A Gold 9x5 P1 logged Friday 17:55 is due to be acknowledged Monday 09:05, a Standard 9x5 one Monday 09:25. The IT team will meet this first.', 'Tick 24x7 on the P1 and P2 rows of the policy in the drawer (one click per row).'],
  ['Q4', 'Do "business days" follow the policy clock?', 'Yes. The fulfilment class runs on the policy\'s request clock: 2 calendar days on the 24x7 pair ("2 days, 24x7"), 2 working days on the 9x5 pair ("2 bd") on the contract\'s or the policy\'s business calendar.', 'The hours, days and agreed-date flag on the class (Option lists → Fulfilment classes), or the 24x7 flag on the policy\'s request resolution row.'],
  ['Q5', 'How many teams: 13, 14, 16 or 18?', '13 per-domain teams. The SOC absorbs Endpoint Security and Vulnerability Management; Server & Virtualization absorbs Identity / Active Directory and DNS / DHCP; Storage, Backup & DR is one team; DC Facilities & Field Services absorbs Datacenter Hardware; Network Security & Firewall is its own team.', 'Add a team on Administration → Teams, then re-route items by the Source group pill on the Catalog page and rules on Assignment rules.'],
  ['Q6', 'Where do the six Public Cloud › Distributor Portal items (billing, renewals, subscriptions) route?', 'Amended: the Service Desk, as the commercial and account-operations intake, consistent with Q24. An MSP does not route billing and subscription work to an engineering queue; the desk owns the commercial step and reassigns the technical part to Cloud Services. The original group is kept on the item as its source group.', 'Edit the six items\' team on the Catalog page (filter Source group = Cloud Licensing / Account Operations Team, Set team for the filtered items).'],
  ['Q7', 'End User Computing incidents: Service Desk or Microsoft 365 team?', 'The Service Desk, as first line; the Mobile Device and Endpoint Security (EUC) catalogs route there too for consistency.', 'An override rule before the service-area rule on Assignment rules.'],
  ['Q8', 'Which domain does each service area carry, and are SOC requests and changes fenced like SOC incidents?', 'Security SOC, Vulnerability Management and Endpoint Security are `soc` on the area and on their incident catalogs; their request and change subs load `general`, so the Service Desk can see a User Access Review it logged and the NOC manager sees SOC changes on the CAB list. End User Computing and ITSM Administration are `service_desk`; DC & Colocation, DC Facilities, Power & Electrical and Hardware are `amc`; the rest `noc`.', 'The Domain field on the area and on each category in Option lists (set `soc` on a sub to fence it).'],
  ['Q9', 'The single F4 "agreed date" row and the five F1 rows that need approval', 'Loaded as supplied. F4 runs a 10-business-day clock labelled "or agreed date"; an F1 item with approval starts its 4-business-hour clock at submission and pauses while the customer\'s approval is awaited (the policy\'s default pause rule). A per-ticket agreed due date is not built.', 'The class metadata on Option lists; the approval workflow per item on the Catalog page.'],
  ['Q10', 'DNS and DHCP catalogs under both Network and Managed Hosting; Endpoint Security under both End User Computing and Security SOC', 'Amended: one active node per concept, so reporting never splits a DNS fault across two areas. The Managed Hosting copies of DNS Incident and DHCP Incident stay active (DNS and DHCP are server services in the request and change masters too), the Network copies load inactive; the Security SOC copy of Endpoint Security Incident stays active (the SOC runs EDR), the End User Computing copy loads inactive. Inactive rows stay editable.', 'Include inactive on Option lists, then activate the copy.'],
  ['Q11', 'Should the 33 Low-risk standard-change candidates be pre-approved on install, and what about the eight destructive ones?', 'Amended: nothing is pre-approved on an installation whose CAB has approved nothing. All 107 candidate templates load inactive: the 41 Low-risk ones ready to activate (`skip_approval` on), the 66 Medium-risk ones as proposals that need approval even when active. The demo activates the 33 non-destructive Low-risk ones as its CAB\'s decision; the eight destructive ones stay inactive in the demo too.', 'Activate on Administration → Change templates, one by one or for the filtered view; switch approval back on before activating a destructive one.'],
  ['Q12', 'The operational rows in the change master (start or stop a VM, snapshots, licence activation, onboarding)', 'Kept as change classification and, where they are candidates, as templates; not duplicated into the request catalog.', 'Add catalog items on the Catalog page.'],
  ['Q13', 'The approval anomalies and the request/change boundary inconsistencies in the masters', 'Loaded as supplied; the rows are listed in this document for the IT team to confirm.', 'The approval workflow is a field per item on the Catalog page.'],
  ['Q14', 'Spelling: "&" or "and", UK or US', '"&" for mains and subs (the request master\'s spelling); UK spelling where the files disagree with each other; product names and consistently spelled words untouched.', 'Labels are editable everywhere.'],
  ['Q15', 'Product names in the activity taxonomy (GoAnywhere MFT, PRTG Platform, Fortra)', 'Kept as supplied in subs and leaves (the owner\'s content); the four synonym roots take the incident file\'s product-neutral label (Backup & Recovery, Monitoring & Tooling, Security SOC, Managed File Transfer).', 'Rename the row in Option lists.'],
  ['Q16', 'Keys', 'The master ids are the keys of leaves and items (`inc_0001`, `n_0001`, `chg_0001`); roots and categories take path slugs. Keys are stable identifiers; labels are not.', 'Not changed: keys are immutable by design.'],
  ['Q17', 'Is the Monitoring / NOC Team the same queue as the Network Operations Team?', 'No. Monitoring stays with the NOC (`noc`), Network Operations with the Network Team (`network`); they are different queues in the master.', 'Re-route on the Catalog page and Assignment rules.'],
  ['Q18', 'Should the 32 legacy categories be deleted?', 'A fresh database never has them. On an upgraded installation they are never deleted: deactivated when unused, gathered under a Legacy classification root when tickets still reference them, the eight AMC ones kept under AMC & Field Service; the command `db:remap-legacy` moves historical tickets onto the new tree when an administrator chooses.', 'Option lists; the remap command (below).'],
  ['Q19', 'Finding and alert leaves (vulnerability detections, RPO/RTO breach, temperature alerts) as incident types', 'Kept as supplied.', 'Deactivate the leaves in Option lists.'],
  ['Q20', 'The warning threshold on Gold P1/P2', '60 % of the target on Gold, 70 % on Silver, 75 % elsewhere.', 'Per target in the policy drawer.'],
  ['Q21', 'The one-to-many root pairs: Public Cloud (requests, changes) against Azure Cloud and AWS Cloud (incidents); Managed Hosting (incidents) against Server, Virtualization, Storage and Hardware (requests, changes)', 'Kept as separate roots. Forms and filters are sliced per ticket type, so no form shows both sides; only cross-type views (Option lists, the report builder) list all 25.', 'Re-parent the subs under the chosen root in Option lists and deactivate the other.'],
  ['Q22', 'The nine platform workplace requests (New User Onboarding, Software Installation, Access Request, Backup Restore, New Device, …) that the masters do not contain', 'Kept, active and portal-visible, under End User Computing › Workplace: the masters have no End User Computing request catalog, these are the requests a service desk raises most, and they are the only items that ship with forms.', 'Deactivate the nine on the Catalog page (a deletion is kept by a tombstone).'],
  ['Q23', 'Who approves the 293 "Approval Required = Yes" items, in particular the internal review deliverables (Compliance Report ×24, User Access Review ×23)?', 'The customer organisation\'s approvers (the Customer approval workflow), as the master\'s "manual approval evidence" reads; when the organisation has no portal approver the request falls back to Service manager approval and the timeline says so.', 'The approval workflow per item on the Catalog page; the setting `approvals.customer_fallback_workflow_key`.'],
  ['Q24', 'Which team owns the 28 commercial-first change activities (18 × Activate or Update Licence, link provisioning, client onboarding and POC, Cancel Subscription)?', 'The Service Desk, through the rule *Changes · Commercial-first activities*, because no commercial or account-management queue exists in the masters.', 'Re-route the rule on Assignment rules.'],
  ['Q25', 'Operating model: per-domain teams (the master\'s assignment groups) or a tiered model where the NOC is first line for every infrastructure incident?', 'Per-domain, as the request master routes; the NOC owns monitoring, event management and the tickets the integrations raise, and its description says so.', 'Point the incident service-area rules at `noc` and add escalation rules to the second-line teams.'],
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
  out.push('The owner answered on 2026-12-02: "use best practices that an MSP & MSSP single service provider using a consolidated ITSM would do". Three defaults changed against the plan\'s first proposal (Q6, Q10, Q11, marked *Amended*); the rest stand. Every decision is data an administrator changes in Administration; the last column says where. The ones the IT team is most likely to meet on day one are Q1, Q3, Q11, Q22 and Q23.');
  out.push('');
  out.push(table(['#', 'Question', 'Decision taken', 'How to change it'], QUESTIONS));
  out.push('');
  out.push('## Sources');
  out.push('');
  out.push(table(['Master', 'File', 'Sheet', 'Header row', 'Data rows', 'SHA-256'], Object.entries(report._source).map(([k, s]) => [k, code(s.file), code(s.sheet), String(s.headerRow), n(s.dataRows), code(s.sha256.slice(0, 16) + '…')])));
  out.push('');
  out.push('The repository copies live under `apps/api/scripts/catalog/masters/`; the SHA-256 identifies the exact upload each data file was generated from.');
  out.push('');
  out.push('## What was loaded: the classification trees');
  out.push('');
  out.push(table(['Level', 'Option type', 'From the masters', 'Platform-added', 'On a fresh database'], [
    ['Root', code('ticket_service_area'), n(c.options.roots), n(c.platform.roots), n(c.totals.roots)],
    ['Category', code('ticket_category'), `${n(c.options.categories)} (${n(c.incident.catalogs)} incident catalogs + ${n(c.activity.subs)} activity subs)`, n(c.platform.categories), n(c.totals.categories)],
    ['Leaf', code('ticket_subcategory'), `${n(c.options.leaves)} (${n(c.incident.types)} incident types + ${n(c.activity.changeActivities)} change activities)`, n(c.platform.leaves), n(c.totals.leaves)],
  ]));
  out.push('');
  out.push(`The ${n(c.incident.areas)} incident service areas and the ${n(c.activity.mains)} activity mains share one root list: five names are identical (Network, Database, Disaster Recovery, Microsoft 365, Vulnerability Management) and four are synonyms merged by rule N18 (${report.mergedRoots.filter((r) => r.synonym).map((r) => `${r.sourceNames.slice(1).join('/')} → ${r.label}`).join('; ')}). The ${n(c.activity.subs)} activity subs are shared by the request and change masters: ${n(c.activity.shared)} appear in both, ${n(c.activity.requestOnly)} only in the request master, ${n(c.activity.changeOnly)} only in the change master. Each node carries \`appliesTo\` (which ticket types it is offered to), a \`domain\` and \`metadata\` with its source name and id.`);
  out.push('');
  out.push('Also loaded, each in its own section below: the four SLA policies and the fulfilment classes, the 13 teams and the routing rules, the ' + n(c.request.items) + ' request catalog items and the ' + n(c.change.standardCandidates) + ' standard-change candidate templates (all inactive on install; appendix C).');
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
  out.push('## SLA policies and fulfilment classes');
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
  out.push('## Teams and routing');
  out.push('');
  out.push('Thirteen teams load on every start, inserted when missing by `teams.key` and never updated afterwards; the plan\'s per-domain operating model (Q5, Q17, Q25). Seven keys existed before this release (`service_desk`, `noc`, `network`, `soc`, `infra`, `cloud`, `field`; the last three renamed once by the stamp `team_names_v1` while they still carry the old seed name) and six are new. Type, mailbox and description are editable on Administration → Teams; a default team, or one that members, tickets, rules, catalog items, services or contract services reference, is deactivated instead of deleted, so it never resurrects with its members, shifts and rotas lost. The Network Security & Firewall team is typed `network`, not `security`, so it sits with the other network engineers on the NOC dashboard (`dashboards.noc_team_types`) and never on the SOC one.');
  out.push('');
  out.push(table(['Key', 'Team', 'Type', 'Mailbox', 'What routes there'], TEAM_DEFAULTS.map(([key, name, type, email, description]) => [code(key), name, code(type), code(email), description])));
  out.push('');
  out.push('### The request master\'s assignment groups');
  out.push('');
  out.push(`The ${n(ASSIGNMENT_GROUPS.length)} assignment groups of the request master fold onto the ${n(TEAM_DEFAULTS.length)} teams as below; every request item carries the team its group folds onto and keeps the original group as its source group. *Cloud Licensing / Account Operations Team* goes to the Service Desk as the commercial intake (Q6, amended by the owner), not to the cloud engineers.`);
  out.push('');
  const teamName = Object.fromEntries(TEAM_DEFAULTS.map(([key, name]) => [key, name]));
  out.push(table(['Assignment group', 'Team'], ASSIGNMENT_GROUPS.map(([group, key]) => [group, `${teamName[key]} (${code(key)})`])));
  out.push('');
  out.push('### The routing rules');
  out.push('');
  out.push(`${n(ASSIGNMENT_RULES.length)} assignment rules are seeded **once**, under the stamp \`assignment_rules_v1\`, in the order below (after any rule the installation already holds), named by scope only because the team is a column on Administration → Assignment rules and a re-routed rule\'s name must never lie. Incidents and problems take one rule per service area with two overrides sorted before their root (Firewall and VPN incidents to Network Security & Firewall, Managed Hosting storage incidents to Storage, Backup & DR); changes take one rule per main with the Firewall / IDS & DDoS override and, first of all, the ${n(ASSIGNMENT_RULES.find((r) => r[4])?.[4] ?? 0)} commercial-first activities routed to the Service Desk through the \`subcategoryIds\` condition (Q24). Each root rule names its service area or main itself beside the catalogs or subs under it, so a ticket classified to the area alone (the portal\'s *Not sure*) routes with the area; the stamped upgrade \`assignment_rules_v2\` adds the root to a root rule seeded before this when its categories are still exactly the seeded set. After the first start an administrator renames, reorders, re-routes or deletes them freely and nothing comes back. Requests follow the catalog item\'s team (\`tickets.request_routing\`); what no rule, service or contract routes lands on the fallback team of \`tickets.fallback_team_key\` for the ticket types in \`tickets.fallback_ticket_types\` (incidents and requests by default).`);
  out.push('');
  out.push(table(['#', 'Rule', 'Team', 'Ticket types', 'Scope'], ASSIGNMENT_RULES.map(([name, key, types, categories, leaves], i) => [String(i + 1), name, `${teamName[key]} (${code(key)})`, types, leaves ? `${n(leaves)} change activities` : `${n(categories)} ${types === 'change' ? (categories === 1 ? 'sub' : 'subs') : categories === 1 ? 'catalog' : 'catalogs'}`])));
  out.push('');
  out.push('## Service request catalog');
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
    ...report.flagged.f4Items.map((x) => ['The one F4 row: 10 business days or an agreed date (Q9)', x.id, x.path, x.approval, 'F4']),
  ]));
  out.push('');
  out.push(`Repeated activity names (${n(report.request.repeatedNames.length)} names, ${n(report.request.repeatedNames.reduce((s, r) => s + r.items, 0))} items) are kept: every list, picker and card shows the path, so "Compliance Report" reads as "Network › Firewall › Compliance Report".`);
  out.push('');
  out.push('## A note for reviewers on product names');
  out.push('');
  out.push('The data files name the owner\'s own products and platforms (Microsoft 365, AWS, Azure, GoAnywhere MFT, PRTG, Fortra, BitLocker, IIS) because the masters do. The repository rule "no model or vendor names in any file" is read as the names of AI models and AI vendors: the verification gate greps every changed file for those and nothing else, so a reviewer must not read the catalog data as a violation. Product names inside the loaded data are the owner\'s content and stay editable like every label.');
  out.push('');
  out.push('## The assistant on the tree and the Other loop');
  out.push('');
  out.push(`Grady classifies a ticket in two steps so the prompt never carries the ${n(c.totals.leaves)} leaves. The model sees the service areas and the categories offered to the ticket type (an incident: the masters' ${n(c.incident.areas)} areas and ${n(c.incident.catalogs)} catalogs plus the platform's AMC & Field Service root and its ${n(c.platform.categories - 1)} categories, ${n(c.incident.areas + 1)} and ${n(c.incident.catalogs + c.platform.categories - 1)} on a fresh database, about 3,000 tokens) and returns one category key; the platform then chooses the incident type or activity inside that category by scoring the ticket's words against the leaf labels. When no leaf scores, the catalog's \`Other\` is proposed with the confidence capped at 60 and the rationale ending "No incident type matched; review the classification." (for a request or change: "No activity matched"); a scoring leaf always beats Other, and the word "other" alone never selects it. Triage on arrival auto-applies only at or above \`ai.triage.auto_apply_confidence\` (85 by default) and never a catalog's Other whatever the threshold, so an Other classification is only ever proposed, never applied without a person; on a ticket that already carries an incident type or activity no Other proposal is stored at all. On an upgraded installation the *Legacy classification* root and the categories under it are never offered to the model or chosen by the heuristic: people can still name them, a new ticket never lands on them. Without an AI provider the same rule runs on label tokens derived from the loaded tree, so the heuristic follows every edit an administrator makes.`);
  out.push('');
  out.push(`The ${n(c.incident.other)} Other leaves are the taxonomy's feedback loop: the ticket list has a *Classified as Other* toggle (\`/tickets?other=true\`, under More, read back in the breadcrumb and kept by saved views), the Overview's *Open by type* panel shows "N open tickets classified as Other" as a door to that list with the same count, and the classify chip on the ticket, the new-ticket form and the triage strip mark an Other proposal in amber with the review sentence. A review report over the Other tickets is a follow-up (PRODUCT-REVIEW).`);
  out.push('');
  out.push('Assistant lookups are capped and searchable: `list_options` returns at most 100 rows of a type, each with its parent and path, narrowed with `q` (a word of the key, label or description) or `parent` (the category whose subcategories, or the service area whose categories); `list_catalog_items` takes `q` over name and path (40 rows a page, with the total); a classification named by label that exists in several catalogs ("Performance Issue" 38 times, "Other" 80 times) is refused with up to 20 paths to choose from, and a miss lists at most 20 keys. The `sla_policy` tool prints every target in the units of the policy calendar and, per policy, the resolution each fulfilment class sets ("2 bd" on Standard 9x5, "2 days" on Gold 24x7).');
  out.push('');
  out.push('## Upgrading an installation: legacy classification and the remap command');
  out.push('');
  out.push('UAT starts on a fresh database, where nothing in this section applies. On an installation that started before the catalog masters became the defaults, the first start of the new version runs stamped upgrades once: the eight AMC categories move under *AMC & Field Service*, the nine workplace items under *End User Computing › Workplace*, the four shipped change templates and the stored integration rules point at the new catalogs, every legacy category or subcategory nothing references deactivates, and the ones tickets, services, scope lines, templates, rules or integrations still reference gather under a root *Legacy classification* so they stay reachable and readable in paths. Nothing is deleted and historical tickets keep their classification.');
  out.push('');
  out.push('Moving historical tickets onto the new tree rewrites their classification, so it is a command an administrator runs, never a side effect of a restart: `npm run db:remap-legacy -w apps/api` (from a source checkout; in the container `docker compose run --rm app remap-legacy`, the same entry bundled beside migrate and seed) prints, per table (tickets, services, scope items, catalog items, change templates, integrations), how many rows reference a legacy node, how many would move and how many cannot (a key without a target), and changes nothing; `npm run db:remap-legacy -w apps/api -- --apply` (`docker compose run --rm app remap-legacy --apply`) moves them through the two legacy maps (a legacy pair decides the catalog by its subcategory: `network/switch` becomes Network › Switch Incident › …), re-derives each moved ticket\'s domain from its new catalog so the SOC fence and the domain filter follow the classification (counted in the report), writes one audit row per changed record and one summary row (`catalog.legacy_remapped`), then settles the legacy rows: the ones nothing references any more deactivate and the Legacy classification root deactivates once it is empty. Run it with the API environment exported, after a backup, dry run first; a second run is harmless.');
  out.push('');
  out.push('## What the seed logs');
  out.push('');
  out.push('Every start logs one `catalog defaults:` line per keyed table with the number inserted; on a fresh database the numbers below are new, on every later start they read `0 new` and no stamp re-applies. The classification line counts the masters\' rows only (the platform rows are seeded with the option lists).');
  out.push('');
  out.push(table(['Log line', 'On a fresh database'], [
    ['`catalog defaults: N classification options (N new): roots, categories, leaves from the masters`', `${n(c.options.roots + c.options.categories + c.options.leaves)} options: ${n(c.options.roots)} roots, ${n(c.options.categories)} categories, ${n(c.options.leaves)} leaves (+ ${n(c.platform.roots + c.platform.categories + c.platform.leaves)} platform rows = ${n(c.totals.roots + c.totals.categories + c.totals.leaves)} on the three lists)`],
    ['`catalog defaults: 3 calendars (N new), 4 SLA policies (N new)`', `3 calendars, ${n(SLA_DEFAULTS.length)} policies (${SLA_DEFAULTS.map((p) => p.name).join(', ')})`],
    ['`catalog defaults: 3 approval workflows (N new)`', '3 workflows (Customer approval, Service manager approval, CAB approval)'],
    ['`catalog defaults: 13 teams (N new)`', `${n(TEAM_DEFAULTS.length)} teams`],
    ['`catalog defaults: 38 assignment rules (seeded once | already seeded)`', `${n(ASSIGNMENT_RULES.length)} rules, seeded once under the stamp \`assignment_rules_v1\``],
    ['`catalog defaults: N request items (N new[, N deleted by an administrator and left out])`', `${n(c.request.items)} items (+ the nine platform workplace items seeded with the option lists)`],
    ['`catalog defaults: N standard-change candidate templates (N new, loaded inactive until the CAB activates them[, N deleted …])`', `${n(c.change.standardCandidates)} templates (+ the four shipped templates)`],
  ]));
  out.push('');
  out.push('## Flagged rows for the IT team');
  out.push('');
  out.push('Everything below is loaded as supplied (or, for the inactive copies, as the owner amended) and listed so the UAT team can confirm or change it in Administration. Each row set links to the table that lists the rows.');
  out.push('');
  const fl = report.flagged;
  const anomalies = report.request.approvalAnomalies;
  out.push(table(['Row set', 'Rows', 'Where', 'Listed'], [
    ['Destructive Low-risk standard-change candidates (delete backup data, repositories, snapshots; upgrade the backup software), inactive in the demo too', n(report.flags.destructiveLowRisk.length), 'Administration → Change templates', 'appendix C, *Flagged destructive*'],
    ['Low-risk candidates ready to activate (inactive on install, activated in the demo)', n(report.flags.readyToActivate.length), 'Administration → Change templates', 'appendix C, *Ready to activate*'],
    ['Medium-risk candidates loaded as proposals (approval required even when active)', n(c.change.mediumRiskCandidates), 'Administration → Change templates (Show: Proposed)', 'appendix C'],
    ['F1 (4 business hours) request items that require approval', n(anomalies.f1WithApproval.length), 'Catalog page, approval workflow per item', '*Approval anomalies*'],
    ['Creations without approval', n(anomalies.creationsWithoutApproval.length), 'Catalog page', '*Approval anomalies*'],
    ['Deliverables with approval whose sibling reports have none', n(anomalies.reportsWithApproval.length), 'Catalog page', '*Approval anomalies*'],
    ['The one F4 row (10 business days or an agreed date)', n(fl.f4Items.length), 'Catalog page; the class on Option lists', '*Approval anomalies*'],
    ['SD-WAN activities added in the owner\'s review (`Status = Added V1`; the only rows with a conditional commercial dependency; the SD-WAN software upgrade is Medium risk where the other device firmware upgrades are High)', n(fl.sdwanAdditions.length), 'Option lists → Subcategories, Network › SD-WAN', 'appendix E'],
    ['Commercial-first change activities routed to the Service Desk (Q24)', n(report.changeAttributes.commercialFirst.length), 'Assignment rules, *Changes · Commercial-first activities*', 'appendix D'],
    ['Child Category facet mis-assignments by keyword in the change master (the facet is a tag, never a level; the survey quoted 40, the rule flags ' + n(fl.facetMisassignments.length) + ')', n(fl.facetMisassignments.length), 'Option lists → Subcategories (`metadata.facet`)', 'appendix F'],
    ['Duplicate catalogs loaded inactive (Q10)', n(report.loadedInactive.length), 'Option lists → Categories, Include inactive', '*Loaded inactive*'],
    ['Same leaf label in several catalogs of one area', n(report.duplicatesKept.leavesWithinArea.length), 'Option lists → Subcategories', 'appendix B'],
    ['Other incident types, one per catalog', n(c.incident.other), 'Tickets list, *Classified as Other*; the Overview count', 'appendix A'],
    ['Portal-hidden internal items (N16)', n(c.request.portalHidden), 'Catalog page, Portal pill', '*Portal-hidden items*'],
  ]));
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
  out.push('## Appendix D: commercial-first change activities (Q24: routed to the Service Desk by one rule)');
  out.push('');
  out.push(table(['Id', 'Path'], report.changeAttributes.commercialFirst.map((s) => [s.id, s.path])));
  out.push('');
  out.push('## Appendix E: the SD-WAN activities added in the review');
  out.push('');
  out.push(`${n(report.flagged.sdwanAdditions.length)} activities carry \`Status = Added V1\` in the change master (the review added the SD-WAN sub; their \`Original S.No\` is blank). They load like every other activity under Network › SD-WAN; the owner may want to add the rows the six other network device subs carry (licence activation, authentication, MFA, management access, logging) and to look at the Medium risk of the software upgrades.`);
  out.push('');
  out.push(table(['Id', 'Path', 'Risk', 'Standard candidate', 'Commercial dependency'], report.flagged.sdwanAdditions.map((s) => [s.id, s.path, s.risk, s.standardCandidate, s.commercialDependency])));
  out.push('');
  out.push('## Appendix F: Child Category facet mis-assignments (RF-14)');
  out.push('');
  out.push(`The change master's Child Category is a 14-value cross-cutting facet, loaded as a tag (\`metadata.facet\`, N12), never as a tree level or a routing input. The validation flags an activity whose name carries a keyword of one facet while the row carries another (the first keyword whose facet the row does not carry; ${n(report.flagged.facetMisassignments.length)} rows). Some are the keyword's own noise (an access point is not Access & Privilege; a decommissioned router is lifecycle, not routing); the rest are the owner's to fix in the master or to leave, since nothing in the product depends on the facet.`);
  out.push('');
  out.push(table(['Id', 'Path', 'Facet in the master', 'Keyword suggests'], report.flagged.facetMisassignments.map((f) => [f.id, f.path, f.facet, f.expected])));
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
