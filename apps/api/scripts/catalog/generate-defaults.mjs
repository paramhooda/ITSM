#!/usr/bin/env node
/**
 * Turns the three catalog masters (incident catalog, service request catalog,
 * change activity master) into the system-default data files the seed loads:
 *
 *   src/seed/catalog/data/incident-tree.json      14 roots -> 80 catalogs -> 766 incident types
 *   src/seed/catalog/data/activity-tree.json      10 activity-only roots -> 153 subs shared by requests and changes
 *   src/seed/catalog/data/change-activities.json  701 change activities with the master's attributes as metadata
 *   src/seed/catalog/data/request-items.json      498 request catalog items with sub, team, approval, class, visibility and form kind
 *   src/seed/catalog/data/report.json             counts, normalisations, duplicates, inactive rows, platform rows, request items
 *   docs/CATALOG-DEFAULTS.md                      the validation report rendered from report.json
 *
 * Usage: node scripts/catalog/generate-defaults.mjs [folder]   (default: scripts/catalog/masters)
 *
 * The output is deterministic (stable order, two-space JSON, no timestamps), so
 * a re-run on the same workbooks is a no-op diff. Every normalisation is a rule
 * in rules.mjs (N1 to N18) and is recorded in report.json with the rows it
 * touched. The script asserts the counts the plan relies on and exits non-zero
 * on any surprise instead of writing a partial data set.
 */
import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as R from './rules.mjs';
import { FORMS, FORM_KINDS, formKindFor } from './forms.mjs';
import { writeReport } from './write-report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const folder = path.resolve(process.argv[2] ?? path.join(here, 'masters'));
const outDir = path.resolve(here, '../../src/seed/catalog/data');
/** The hand-maintained routing table (assignment group -> team key), read for the items' teams and checked here. */
const teamsMap = JSON.parse(readFileSync(path.join(outDir, 'teams-map.json'), 'utf8'));
const docsFile = path.resolve(here, '../../../../docs/CATALOG-DEFAULTS.md');

const fail = (msg) => {
  console.error(`generate-defaults: ${msg}`);
  process.exit(1);
};
const assert = (cond, msg) => {
  if (!cond) fail(msg);
};

// ---------------------------------------------------------------- reading

const cellText = (c) => {
  const v = c.value;
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if (v.richText) return v.richText.map((t) => t.text).join('');
    if (v.result !== undefined) return String(v.result);
    if (v.text !== undefined) return String(v.text);
    return '';
  }
  return String(v);
};

/** Finds the workbook in the folder whose name contains `hint`; the owner's upload names and the repository copies both match. */
function findWorkbook(hint) {
  const files = readdirSync(folder).filter((f) => f.toLowerCase().endsWith('.xlsx') && f.toLowerCase().includes(hint));
  assert(files.length === 1, `expected one workbook matching "${hint}" in ${folder}, found ${files.length}`);
  return path.join(folder, files[0]);
}

/** Reads the first sheet; the header is the first row whose first cell is `idHeader`; blank rows (title spacers) are skipped; every cell is N1-normalised. */
async function readMaster(file, idHeader) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0];
  const grid = [];
  for (let r = 1; r <= ws.rowCount; r++) {
    const row = [];
    for (let c = 1; c <= ws.columnCount; c++) row.push(R.collapseWhitespace(cellText(ws.getCell(r, c))));
    grid.push(row);
  }
  const headerIdx = grid.findIndex((row) => row[0] === idHeader);
  assert(headerIdx >= 0, `${path.basename(file)}: no header row starting with "${idHeader}"`);
  const header = grid[headerIdx];
  const rows = [];
  for (let i = headerIdx + 1; i < grid.length; i++) {
    const row = grid[i];
    if (row.every((v) => v === '')) continue;
    rows.push({ sheetRow: i + 1, ...Object.fromEntries(header.map((h, k) => [h, row[k] ?? ''])) });
  }
  const bytes = readFileSync(file);
  return {
    file: path.basename(file),
    sheet: ws.name,
    headerRow: headerIdx + 1,
    columns: header,
    rows,
    source: { file: path.basename(file), sheet: ws.name, headerRow: headerIdx + 1, dataRows: rows.length, sha256: createHash('sha256').update(bytes).digest('hex') },
  };
}

const incFile = await readMaster(findWorkbook('incident_catalog'), 'ID');
const reqFile = await readMaster(findWorkbook('service_request_catalog'), 'Activity ID');
const chgFile = await readMaster(findWorkbook('activity_master'), 'Original S.No');

assert(incFile.rows.length === 766, `incident catalog: expected 766 rows, read ${incFile.rows.length}`);
assert(reqFile.rows.length === 498, `service request catalog: expected 498 rows, read ${reqFile.rows.length}`);
assert(chgFile.rows.length === 701, `change activity master: expected 701 rows, read ${chgFile.rows.length}`);

// Cell-level checks: no blank data cells except the 22 Original S.No of the SD-WAN additions; ids unique and contiguous.
for (const { rows, file } of [incFile, reqFile, chgFile]) {
  for (const row of rows) {
    for (const [col, v] of Object.entries(row)) {
      if (col === 'sheetRow' || col === 'Original S.No') continue;
      assert(v !== '', `${file} row ${row.sheetRow}: blank "${col}"`);
    }
  }
}
const idsContiguous = (ids, what) => {
  const nums = ids.map(Number).sort((a, b) => a - b);
  assert(new Set(nums).size === nums.length && nums[0] === 1 && nums[nums.length - 1] === nums.length, `${what}: ids are not unique and contiguous from 1`);
};
idsContiguous(incFile.rows.map((r) => r.ID), 'incident ids');
idsContiguous(reqFile.rows.map((r) => r['Activity ID'].split('-')[1]), 'request ids');
idsContiguous(chgFile.rows.map((r) => r['Change ID'].split('-')[1]), 'change ids');

// ---------------------------------------------------------------- spelling (N5) with counted hits

const spellingHits = R.SPELLING.map((rule) => ({ id: rule.id, from: rule.from.source, to: typeof rule.to === 'string' ? rule.to : 'authorised', hits: [] }));
function spell(label, fileTag, sourceId) {
  let out = label;
  R.SPELLING.forEach((rule, i) => {
    const next = out.replace(rule.from, rule.to);
    if (next !== out) {
      spellingHits[i].hits.push({ file: fileTag, id: sourceId, before: out, after: next });
      out = next;
    }
  });
  return out;
}

// ---------------------------------------------------------------- roots

const incidentAreas = [...new Set(incFile.rows.map((r) => r['Service Area']))];
const requestMains = [...new Set(reqFile.rows.map((r) => r['Main Category']))];
const changeMainsRaw = [...new Set(chgFile.rows.map((r) => r['Main Category']))];
const changeMains = changeMainsRaw.map(R.conjunction);
assert(incidentAreas.length === 14, `expected 14 incident service areas, found ${incidentAreas.length}`);
assert(requestMains.length === 19 && changeMains.length === 19, 'expected 19 activity mains in each of the request and change masters');
assert(requestMains.every((m) => changeMains.includes(m)), `request and change mains differ after N2: ${requestMains.filter((m) => !changeMains.includes(m)).join(', ')}`);
for (const main of requestMains) assert(main in R.ROOT_DOMAINS || R.SYNONYM_ROOTS[main], `no domain for activity main "${main}"`);
for (const area of incidentAreas) assert(area in R.ROOT_DOMAINS, `no domain for incident area "${area}"`);

const rootLabelOfMain = (main) => R.SYNONYM_ROOTS[main] ?? main;
/** label -> root record */
const roots = new Map();
for (const area of incidentAreas) roots.set(area, { label: area, source: 'incident', sourceNames: [area] });
for (const main of requestMains) {
  const label = rootLabelOfMain(main);
  const existing = roots.get(label);
  if (existing) {
    existing.source = 'both';
    if (!existing.sourceNames.includes(main)) existing.sourceNames.push(main);
  } else roots.set(label, { label, source: 'activity', sourceNames: [main] });
}
const rootRows = [...roots.values()]
  .sort((a, b) => a.label.localeCompare(b.label, 'en'))
  .map((r, i) => {
    const key = R.slug(r.label);
    const appliesTo = r.source === 'both' || R.EVERY_TYPE_ROOTS.has(r.label) ? [] : r.source === 'incident' ? ['incident', 'problem'] : ['request', 'change'];
    return { key, label: r.label, domain: R.ROOT_DOMAINS[r.label], appliesTo, sortOrder: (i + 1) * 10, metadata: { source: r.source, sourceNames: r.sourceNames } };
  });
assert(rootRows.length === 24, `expected 24 roots from the masters (14 + 19 - 5 identical - 4 synonyms), got ${rootRows.length}`);
{
  const got = rootRows.map((r) => r.key).sort();
  const want = [...R.EXPECTED_ROOT_KEYS].sort();
  assert(JSON.stringify(got) === JSON.stringify(want), `root keys differ from the plan: ${got.filter((k) => !want.includes(k)).join(', ')} / missing ${want.filter((k) => !got.includes(k)).join(', ')}`);
}
const rootKeyOf = (label) => R.slug(label);
const rootByLabel = new Map(rootRows.map((r) => [r.label, r]));

// ---------------------------------------------------------------- incident tree

/** Catalog nodes in first-appearance order per area; leaves in file order, Other last. */
const incCategories = new Map(); // key -> row
const incLeavesByCat = new Map(); // key -> leaves[]
for (const r of incFile.rows) {
  const root = rootByLabel.get(r['Service Area']);
  const key = `${root.key}__${R.slug(r.Catalog)}`;
  if (!incCategories.has(key)) {
    incCategories.set(key, {
      key,
      label: r.Catalog,
      parent: root.key,
      domain: root.domain,
      appliesTo: ['incident', 'problem'],
      sortOrder: 0,
      metadata: { sourceName: r.Catalog, sourceLevel: 'catalog' },
    });
    incLeavesByCat.set(key, []);
  }
  const id = Number(r.ID);
  const label = spell(r['Incident Type'], 'inc', id);
  const leaf = { key: `inc_${String(id).padStart(4, '0')}`, label, parent: key, domain: root.domain, appliesTo: ['incident', 'problem'], sortOrder: 0, metadata: { sourceId: id } };
  if (label === 'Other') leaf.metadata.other = true;
  incLeavesByCat.get(key).push(leaf);
}
// sort orders: catalogs per root in first appearance; leaves per catalog in file order with Other last (N8)
{
  const perRoot = new Map();
  for (const c of incCategories.values()) {
    const n = (perRoot.get(c.parent) ?? 0) + 1;
    perRoot.set(c.parent, n);
    c.sortOrder = n * 10;
  }
  for (const leaves of incLeavesByCat.values()) {
    const others = leaves.filter((l) => l.metadata.other);
    assert(others.length === 1, `catalog ${leaves[0]?.parent}: expected exactly one Other leaf, found ${others.length}`);
    const ordered = [...leaves.filter((l) => !l.metadata.other), ...others];
    ordered.forEach((l, i) => (l.sortOrder = (i + 1) * 10));
    leaves.splice(0, leaves.length, ...ordered);
  }
}
const incCategoryRows = [...incCategories.values()];
const incLeafRows = incCategoryRows.flatMap((c) => incLeavesByCat.get(c.key));
assert(incCategoryRows.length === 80, `expected 80 incident catalogs, got ${incCategoryRows.length}`);
assert(incLeafRows.length === 766, `expected 766 incident types, got ${incLeafRows.length}`);

// Customer-facing words for the portal issue form: `metadata.customerLabel` on the fourteen incident roots and the catalogs
// whose master label is the provider's vocabulary (the seed inserts it with the row; `customer_labels_v1` stamps it onto an upgraded database).
for (const [key, customerLabel] of Object.entries(R.CUSTOMER_LABELS.roots)) {
  const root = rootRows.find((r) => r.key === key);
  assert(root && root.metadata.source !== 'activity', `customer label: root "${key}" is not an incident root of the masters`);
  root.metadata.customerLabel = customerLabel;
}
for (const [key, customerLabel] of Object.entries(R.CUSTOMER_LABELS.categories)) {
  const cat = incCategories.get(key);
  assert(cat, `customer label: catalog "${key}" is not in the incident master`);
  cat.metadata.customerLabel = customerLabel;
}
assert(Object.keys(R.CUSTOMER_LABELS.roots).length === 14, 'customer labels: every one of the fourteen incident roots carries one');

// Q10: the duplicate catalogs that load inactive, with their leaves.
for (const key of R.INACTIVE_CATEGORY_KEYS) {
  const cat = incCategories.get(key);
  assert(cat, `Q10: inactive catalog "${key}" is not in the incident master`);
  cat.inactive = true;
  for (const leaf of incLeavesByCat.get(key)) leaf.inactive = true;
}

// ---------------------------------------------------------------- activity tree (requests and changes share it)

/** (rootKey, subLabel) -> sub record */
const subs = new Map();
const subKeyOf = (rootKey, subLabel) => `${rootKey}__${R.slug(subLabel)}`;
let subOrder = 0;
function touchSub(main, rawSub, side, normalisedSub) {
  const rootKey = rootKeyOf(rootLabelOfMain(main));
  const root = rootByLabel.get(rootLabelOfMain(main));
  const key = subKeyOf(rootKey, normalisedSub);
  let s = subs.get(key);
  if (!s) {
    s = {
      key,
      label: normalisedSub,
      parent: rootKey,
      domain: root.domain === 'soc' ? 'general' : root.domain,
      appliesTo: [],
      sortOrder: ++subOrder * 10,
      metadata: { sourceName: normalisedSub, sourceLevel: 'sub' },
      _main: main,
      _rows: { request: 0, change: 0 },
      _raw: new Set(),
    };
    subs.set(key, s);
  }
  assert(s.label === normalisedSub, `sub key ${key} carries two labels: "${s.label}" and "${normalisedSub}"`);
  s._rows[side]++;
  s._raw.add(rawSub);
  if (side === 'request') s.metadata.requestSub = true;
  else s.metadata.changeSub = true;
  return s;
}
const n2Hits = [];
const n3Hits = [];
for (const r of reqFile.rows) {
  const sub = R.governance(r['Sub Category']);
  if (sub !== r['Sub Category']) n3Hits.push({ file: 'req', id: r['Activity ID'], before: r['Sub Category'], after: sub, main: r['Main Category'] });
  touchSub(r['Main Category'], r['Sub Category'], 'request', sub);
}
for (const r of chgFile.rows) {
  const main = R.conjunction(r['Main Category']);
  const subN2 = R.conjunction(r['Sub Category']);
  if (main !== r['Main Category'] || subN2 !== r['Sub Category']) n2Hits.push({ file: 'chg', id: r['Change ID'], before: `${r['Main Category']} › ${r['Sub Category']}`, after: `${main} › ${subN2}` });
  const sub = R.governance(subN2);
  if (sub !== subN2) n3Hits.push({ file: 'chg', id: r['Change ID'], before: subN2, after: sub, main });
  touchSub(main, r['Sub Category'], 'change', sub);
}
const activitySubRows = [...subs.values()];
for (const s of activitySubRows) {
  s.appliesTo = s.metadata.requestSub && s.metadata.changeSub ? ['request', 'change'] : s.metadata.requestSub ? ['request'] : ['change'];
  const raws = [...s._raw].filter((x) => x !== s.label);
  if (raws.length) s.metadata.sourceNames = [s.label, ...raws.sort()];
}
const shared = activitySubRows.filter((s) => s.metadata.requestSub && s.metadata.changeSub).length;
const requestOnly = activitySubRows.filter((s) => s.metadata.requestSub && !s.metadata.changeSub).length;
const changeOnly = activitySubRows.filter((s) => !s.metadata.requestSub && s.metadata.changeSub).length;
assert(activitySubRows.length === 153, `expected 153 activity subs after N2/N3, got ${activitySubRows.length}`);
assert(shared === 56 && requestOnly === 53 && changeOnly === 44, `expected 56 shared / 53 request-only / 44 change-only subs, got ${shared}/${requestOnly}/${changeOnly}`);
// sort orders: subs per root in first-appearance order (requests first, then change-only)
{
  const perRoot = new Map();
  for (const s of activitySubRows) {
    const n = (perRoot.get(s.parent) ?? 0) + 1;
    perRoot.set(s.parent, n);
    s.sortOrder = n * 10;
  }
}

// ---------------------------------------------------------------- change activities (leaves of the activity tree)

const enumOf = (field, raw, id) => {
  const def = R.CHANGE_ENUMS[field];
  const v = def.values[raw];
  assert(v !== undefined, `${id}: unknown "${def.column}" value "${raw}"`);
  return v;
};
const chgLeaves = [];
const perSubCount = new Map();
const facets = new Map();
for (const r of chgFile.rows) {
  const main = R.conjunction(r['Main Category']);
  const sub = R.governance(R.conjunction(r['Sub Category']));
  const parentKey = subKeyOf(rootKeyOf(rootLabelOfMain(main)), sub);
  const parent = subs.get(parentKey);
  assert(parent, `${r['Change ID']}: sub ${parentKey} missing`);
  const id = r['Change ID'];
  const num = id.split('-')[1];
  const label = spell(r['Change Activity'], 'chg', id);
  const risk = enumOf('risk', r['Typical Risk'], id);
  const cabRequired = r['CAB Condition'] === R.CAB_REQUIRED_VALUE;
  assert(cabRequired === (risk === 'high'), `${id}: CAB Condition does not follow risk = high; N13 cannot derive it`);
  const n = (perSubCount.get(parentKey) ?? 0) + 1;
  perSubCount.set(parentKey, n);
  facets.set(r['Child Category'], (facets.get(r['Child Category']) ?? 0) + 1);
  chgLeaves.push({
    key: `chg_${num}`,
    label,
    parent: parentKey,
    domain: parent.domain,
    appliesTo: ['change'],
    sortOrder: n * 10,
    metadata: {
      sourceId: id,
      facet: r['Child Category'],
      standardCandidate: enumOf('standardCandidate', r['Standard Model Candidate'], id),
      risk,
      downtime: enumOf('downtime', r['Downtime Expected'], id),
      independentTester: enumOf('independentTester', r['Tester / Validator'], id),
      customerApproval: enumOf('customerApproval', r['Customer Approval'], id),
      securityApproval: enumOf('securityApproval', r['Security Approval'], id),
      commercialDependency: enumOf('commercialDependency', r['Commercial Dependency'], id),
      processRoute: enumOf('processRoute', r['Recommended Process'], id),
    },
  });
}
assert(chgLeaves.length === 701, `expected 701 change activities, got ${chgLeaves.length}`);
assert(facets.size === 14, `expected 14 facet values, got ${facets.size}`);

// ---------------------------------------------------------------- key checks (N6, N7, N15) and N5 counts

const allCategories = [...incCategoryRows, ...activitySubRows];
{
  const keys = new Set();
  for (const row of [...rootRows, ...allCategories, ...incLeafRows, ...chgLeaves]) {
    assert(R.KEY_RE.test(row.key), `key "${row.key}" is not a slug`);
    assert(row.key.length <= R.KEY_MAX, `key "${row.key}" is longer than ${R.KEY_MAX}`);
  }
  for (const c of allCategories) {
    assert(!keys.has(c.key), `category key collision: ${c.key}`);
    keys.add(c.key);
  }
  assert(keys.size === 233, `expected 233 distinct category keys, got ${keys.size}`);
  const leafKeys = new Set([...incLeafRows, ...chgLeaves].map((l) => l.key));
  assert(leafKeys.size === 1467, `expected 1467 distinct leaf keys, got ${leafKeys.size}`);
}
R.SPELLING.forEach((rule, i) => {
  const byFile = { inc: 0, chg: 0, req: 0 };
  for (const h of spellingHits[i].hits) byFile[h.file]++;
  for (const f of ['inc', 'chg', 'req']) {
    const want = rule.expected[f] ?? 0;
    assert(byFile[f] === want, `${rule.id}: expected ${want} replacement(s) in ${f}, made ${byFile[f]}`);
  }
});

// ---------------------------------------------------------------- request catalog items (N4, N9, N11, N14, N16, N17)

const requestItems = [];
const portalHidden = [];
const formsApplied = Object.fromEntries(Object.keys(FORM_KINDS).map((k) => [k, []]));
const groupFolds = [];
reqFile.rows.forEach((r, i) => {
  const id = r['Activity ID'];
  const key = R.requestKey(id);
  assert(R.KEY_RE.test(key) && key.length <= R.KEY_MAX, `${id}: key "${key}" is not a slug`);
  const main = r['Main Category'];
  const rootLabel = rootLabelOfMain(main);
  const root = rootByLabel.get(rootLabel);
  assert(root, `${id}: main "${main}" has no root`);
  const sub = R.governance(r['Sub Category']);
  const subKey = subKeyOf(root.key, sub);
  const subRow = subs.get(subKey);
  assert(subRow && subRow.metadata.requestSub, `${id}: sub ${subKey} is not a request sub of the activity tree`);
  const name = spell(r.Activity, 'req', id);
  const group = r['Assignment Group'];
  const folded = R.GROUP_FOLD[group] ?? group;
  if (folded !== group) groupFolds.push({ id, from: group, to: folded });
  const team = teamsMap.groups[folded];
  assert(team, `${id}: assignment group "${folded}" is not in teams-map.json`);
  const cls = R.FULFILMENT_CLASSES[r['Fulfillment Class']];
  assert(cls, `${id}: unknown fulfilment class "${r['Fulfillment Class']}"`);
  const hidden = R.isPortalHidden(main, r['Sub Category']);
  const formKind = formKindFor(name);
  const metadata = { sourceId: id, child: r['Child Category'], assignmentGroup: group, fulfilmentClass: r['Fulfillment Class'] };
  if (hidden) {
    metadata.portalHiddenBy = 'N16';
    portalHidden.push(key);
  }
  if (formKind) {
    metadata.formBy = 'N17';
    formsApplied[formKind].push(key);
  }
  requestItems.push({
    key,
    name,
    description: `${rootLabel} › ${sub} › ${r['Child Category']}`,
    sub: subKey,
    team,
    approval: r['Approval Required'] === 'Yes',
    class: cls.key,
    portalVisible: !hidden,
    formKind,
    sortOrder: (i + 1) * 10,
    metadata,
  });
});
assert(requestItems.length === 498, `expected 498 request items, got ${requestItems.length}`);
assert(new Set(requestItems.map((x) => x.key)).size === 498, 'request item keys are not unique');
assert(portalHidden.length === R.PORTAL_HIDDEN.expected, `N16: expected ${R.PORTAL_HIDDEN.expected} portal-hidden items, got ${portalHidden.length}`);
assert(groupFolds.length === 1 && groupFolds[0].id === 'N-0094', `N4: expected the one fold of N-0094, got ${JSON.stringify(groupFolds)}`);
const formsAppliedCount = Object.values(formsApplied).reduce((n, keys) => n + keys.length, 0);
assert(formsAppliedCount >= 200 && formsAppliedCount <= 350, `N17: expected between 200 and 350 items with a generic form, got ${formsAppliedCount}`);
for (const [kind, fields] of Object.entries(FORMS)) {
  const keys = new Set();
  for (const f of fields) {
    assert(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(f.key) && f.label && ['text', 'textarea', 'number', 'select', 'date', 'boolean', 'email'].includes(f.type), `form kind ${kind}: field ${f.key} is malformed`);
    assert(!keys.has(f.key.toLowerCase()), `form kind ${kind}: field key ${f.key} repeats`);
    keys.add(f.key.toLowerCase());
    if (f.type === 'select') assert(Array.isArray(f.options) && f.options.length && new Set(f.options).size === f.options.length, `form kind ${kind}: select ${f.key} needs distinct options`);
  }
  assert(formsApplied[kind].length > 0, `form kind ${kind} is applied to no item`);
}
// Q13: the approval anomalies, resolved to rows and checked against the master's flags.
const reqById = new Map(reqFile.rows.map((r) => [r['Activity ID'], r]));
const itemById = new Map(requestItems.map((x) => [x.metadata.sourceId, x]));
const anomalyRow = (id, what) => {
  const r = reqById.get(id);
  assert(r, `Q13: ${what} names ${id}, which is not in the request master`);
  const item = itemById.get(id);
  return { id, key: item.key, path: `${item.description} › ${item.name}`, approval: r['Approval Required'], class: r['Fulfillment Class'] };
};
const approvalAnomalies = {
  creationsWithoutApproval: R.APPROVAL_ANOMALIES.creationsWithoutApproval.map((id) => anomalyRow(id, 'creationsWithoutApproval')),
  f1WithApproval: R.APPROVAL_ANOMALIES.f1WithApproval.map((id) => anomalyRow(id, 'f1WithApproval')),
  reportsWithApproval: reqFile.rows.filter((r) => R.APPROVAL_ANOMALIES.reportsWithApproval.includes(r.Activity) && r['Approval Required'] === 'Yes').map((r) => anomalyRow(r['Activity ID'], 'reportsWithApproval')),
};
for (const a of approvalAnomalies.creationsWithoutApproval) assert(a.approval === 'No', `Q13: ${a.id} is listed as a creation without approval but requires approval`);
for (const a of approvalAnomalies.f1WithApproval) assert(a.approval === 'Yes' && a.class === 'F1', `Q13: ${a.id} is listed as F1 with approval but is ${a.class} / ${a.approval}`);
assert(approvalAnomalies.reportsWithApproval.length >= 10, 'Q13: the governance deliverables with approval were not found');

// ---------------------------------------------------------------- report data

const incPath = (leaf) => {
  const cat = incCategories.get(leaf.parent);
  return `${rootByLabel.get(incidentAreas.find((a) => rootKeyOf(a) === cat.parent)).label} › ${cat.label} › ${leaf.label}`;
};
const otherLeaves = incLeafRows.filter((l) => l.metadata.other).map((l) => l.key);
assert(otherLeaves.length === 80, `expected 80 Other leaves, got ${otherLeaves.length}`);

// Catalog names under two areas and same leaf label under two catalogs of one area (kept, listed).
const catalogsUnderTwoAreas = (() => {
  const byLabel = new Map();
  for (const c of incCategoryRows) byLabel.set(c.label, [...(byLabel.get(c.label) ?? []), c]);
  return [...byLabel.values()].filter((v) => v.length > 1).map((v) => ({ label: v[0].label, keys: v.map((c) => c.key), inactive: v.filter((c) => c.inactive).map((c) => c.key) }));
})();
const leavesWithinArea = (() => {
  const byAreaLabel = new Map();
  for (const l of incLeafRows) {
    if (l.metadata.other) continue;
    const cat = incCategories.get(l.parent);
    const k = `${cat.parent}|${l.label}`;
    byAreaLabel.set(k, [...(byAreaLabel.get(k) ?? []), l]);
  }
  return [...byAreaLabel.entries()]
    .filter(([, v]) => v.length > 1)
    .map(([k, v]) => ({ root: k.split('|')[0], label: v[0].label, ids: v.map((l) => l.metadata.sourceId), catalogs: v.map((l) => incCategories.get(l.parent).label) }))
    .sort((a, b) => a.root.localeCompare(b.root) || a.label.localeCompare(b.label));
})();

const requestClasses = {};
const requestApproval = { Yes: 0, No: 0 };
const requestGroups = new Map();
for (const r of reqFile.rows) {
  requestClasses[r['Fulfillment Class']] = (requestClasses[r['Fulfillment Class']] ?? 0) + 1;
  requestApproval[r['Approval Required']]++;
  assert(R.FULFILMENT_CLASSES[r['Fulfillment Class']]?.target === r['Fulfillment Target'], `${r['Activity ID']}: class ${r['Fulfillment Class']} with target "${r['Fulfillment Target']}" (N10 expects a 1:1 pairing)`);
  assert(r['Default Priority'] === 'Normal', `${r['Activity ID']}: Default Priority "${r['Default Priority']}" (N9 expects Normal everywhere)`);
  requestGroups.set(r['Assignment Group'], (requestGroups.get(r['Assignment Group']) ?? 0) + 1);
}
const dist = (field) => Object.fromEntries([...chgLeaves.reduce((m, l) => m.set(String(l.metadata[field]), (m.get(String(l.metadata[field])) ?? 0) + 1), new Map())].sort());
const chgPath = (l) => `${rootByLabel.get([...roots.keys()].find((lab) => rootKeyOf(lab) === subs.get(l.parent).parent)).label} › ${subs.get(l.parent).label} › ${l.label}`;
const standardCandidates = chgLeaves.filter((l) => l.metadata.standardCandidate === 'yes').map((l) => ({ id: l.metadata.sourceId, key: l.key, path: chgPath(l), risk: l.metadata.risk, destructive: R.DESTRUCTIVE_LOW_RISK_CANDIDATES.includes(l.metadata.sourceId) }));
assert(standardCandidates.length === 107, `expected 107 standard-change candidates, got ${standardCandidates.length}`);
assert(standardCandidates.filter((c) => c.risk === 'low').length === 41, 'expected 41 Low-risk candidates');
assert(standardCandidates.filter((c) => c.risk === 'low' && !c.destructive).length === 33, 'expected 33 non-destructive Low-risk candidates');
for (const id of R.DESTRUCTIVE_LOW_RISK_CANDIDATES) assert(standardCandidates.some((c) => c.id === id && c.risk === 'low'), `${id} is not a Low-risk candidate`);
const commercialFirst = chgLeaves.filter((l) => l.metadata.processRoute === 'commercial_first').map((l) => ({ id: l.metadata.sourceId, key: l.key, path: chgPath(l) }));
assert(commercialFirst.length === 28, `expected 28 commercial-first activities, got ${commercialFirst.length}`);
// RF-14: facet mis-assignments by keyword (the facet is a tag, N12; the list is for the IT team's data-fix list).
const facetMisassignments = chgLeaves.flatMap((l) => {
  // The survey's rule: the first keyword whose facet the row does not carry flags it (a row may satisfy an earlier keyword's facet and still be flagged by a later one).
  const rule = R.FACET_CHECKS.find(([re, facet]) => re.test(l.label) && facet !== l.metadata.facet);
  return rule ? [{ id: l.metadata.sourceId, key: l.key, path: chgPath(l), facet: l.metadata.facet, expected: rule[1] }] : [];
});
assert(facetMisassignments.length === 38, `expected 38 facet mis-assignments by keyword (the survey rounded them to 40), got ${facetMisassignments.length}`);
// The 22 SD-WAN activities the review added (`Status = Added V1`), the only rows with `Commercial Dependency = Conditional`.
const sdwanIds = new Set(chgFile.rows.filter((r) => r.Status === R.SDWAN_ADDED_STATUS).map((r) => r['Change ID']));
const sdwanAdditions = chgLeaves.filter((l) => sdwanIds.has(l.metadata.sourceId)).map((l) => ({ id: l.metadata.sourceId, key: l.key, path: chgPath(l), risk: l.metadata.risk, standardCandidate: l.metadata.standardCandidate, commercialDependency: l.metadata.commercialDependency }));
assert(sdwanAdditions.length === 22, `expected 22 SD-WAN additions, got ${sdwanAdditions.length}`);
assert(sdwanAdditions.every((s) => s.path.startsWith('Network › SD-WAN › ')), 'the SD-WAN additions are not all under Network › SD-WAN');
// The one F4 (10 business days / agreed date) request item (Q9).
const f4Items = requestItems.filter((x) => x.metadata.fulfilmentClass === 'F4').map((x) => ({ id: x.metadata.sourceId, key: x.key, path: `${x.description} › ${x.name}`, approval: x.approval ? 'Yes' : 'No' }));
assert(f4Items.length === 1, `expected one F4 request item, got ${f4Items.length}`);

const platformAdded = [
  { type: 'ticket_service_area', key: 'amc_field', label: 'AMC & Field Service', why: 'root for the eight AMC categories the field module raises preventive-maintenance requests under (pm.ticket_category_key)' },
  ...['preventive_maintenance', 'breakdown_support', 'site_visit', 'hardware_support', 'network_support', 'server_support', 'inspection', 'health_check'].map((key) => ({ type: 'ticket_category', key, parent: 'amc_field', why: 'AMC category kept under the AMC & Field Service root' })),
  ...[['scheduled_pm', 'preventive_maintenance'], ['emergency_visit', 'breakdown_support'], ['part_replacement', 'hardware_support']].map(([key, parent]) => ({ type: 'ticket_subcategory', key, parent, why: 'AMC leaf kept so the root is not the only one with an empty third column' })),
  { type: 'ticket_category', key: 'end_user_computing__workplace', label: 'Workplace', parent: 'end_user_computing', why: 'the nine platform workplace requests (the masters carry no End User Computing request catalog, Q22)' },
];
const platformCounts = { roots: platformAdded.filter((p) => p.type === 'ticket_service_area').length, categories: platformAdded.filter((p) => p.type === 'ticket_category').length, leaves: platformAdded.filter((p) => p.type === 'ticket_subcategory').length };

const normalisations = R.RULES.map((rule) => {
  const entry = { ...rule };
  switch (rule.id) {
    case 'N1': entry.applied = 0; entry.note = 'no cell needed trimming (defensive)'; break;
    case 'N2': entry.applied = n2Hits.length; entry.labels = [...new Set(n2Hits.map((h) => h.after))].sort(); break;
    case 'N3': entry.applied = n3Hits.length; entry.labels = [...new Set(n3Hits.map((h) => `${h.main} › ${h.before}`))].sort(); break;
    case 'N5': entry.applied = spellingHits.reduce((n, s) => n + s.hits.length, 0); break;
    case 'N6': entry.applied = rootRows.length + allCategories.length + incLeafRows.length + chgLeaves.length; entry.longestCategoryKey = allCategories.map((c) => c.key).sort((a, b) => b.length - a.length)[0]; break;
    case 'N7': entry.applied = catalogsUnderTwoAreas.reduce((n, c) => n + c.keys.length, 0); entry.labels = catalogsUnderTwoAreas.map((c) => c.label); break;
    case 'N8': entry.applied = otherLeaves.length; break;
    case 'N12': entry.applied = chgLeaves.length; entry.facets = Object.fromEntries([...facets].sort((a, b) => b[1] - a[1])); break;
    case 'N13': entry.applied = chgLeaves.length; break;
    case 'N15': entry.applied = incLeafRows.length + chgLeaves.length; break;
    case 'N18': entry.applied = Object.keys(R.SYNONYM_ROOTS).length; entry.merged = Object.entries(R.SYNONYM_ROOTS).map(([from, to]) => ({ activityMain: from, root: to })); break;
    case 'N4': entry.applied = groupFolds.length; entry.labels = groupFolds.map((g) => `${g.id}: ${g.from} → ${g.to}`); break;
    case 'N9': entry.applied = requestItems.length; entry.note = 'Default Priority "Normal" on every row becomes p3'; break;
    case 'N11': entry.applied = requestItems.filter((x) => x.approval).length; entry.note = `${requestItems.filter((x) => x.approval).length} items take the customer_approval workflow by key; ${requestItems.filter((x) => !x.approval).length} none`; break;
    case 'N14': entry.applied = requestItems.length; entry.note = `${new Set(requestItems.map((x) => x.metadata.child)).size} distinct child labels kept as metadata.child`; break;
    case 'N16': entry.applied = portalHidden.length; entry.labels = [...R.PORTAL_HIDDEN.mains.map((m) => `${m} (every sub)`), ...R.PORTAL_HIDDEN.subs.map(([m, sub]) => `${m} › ${sub}`)]; break;
    case 'N17': entry.applied = formsAppliedCount; entry.labels = Object.entries(formsApplied).map(([kind, keys]) => `${FORM_KINDS[kind].title} ${keys.length}`); break;
    default: entry.applied = null; entry.note = `applied when commit ${rule.appliesIn} loads its rows`;
  }
  return entry;
});

const report = {
  generatedBy: 'apps/api/scripts/catalog/generate-defaults.mjs',
  _source: { incident: incFile.source, request: reqFile.source, change: chgFile.source },
  counts: {
    options: { roots: rootRows.length, categories: allCategories.length, leaves: incLeafRows.length + chgLeaves.length },
    platform: platformCounts,
    totals: { roots: rootRows.length + platformCounts.roots, categories: allCategories.length + platformCounts.categories, leaves: incLeafRows.length + chgLeaves.length + platformCounts.leaves },
    incident: { areas: incidentAreas.length, catalogs: incCategoryRows.length, types: incLeafRows.length, other: otherLeaves.length, inactiveCatalogs: R.INACTIVE_CATEGORY_KEYS.length, inactiveTypes: incLeafRows.filter((l) => l.inactive).length },
    activity: { mains: requestMains.length, subs: activitySubRows.length, shared, requestOnly, changeOnly, changeActivities: chgLeaves.length },
    request: {
      items: reqFile.rows.length,
      approval: requestApproval,
      approvals: requestItems.filter((x) => x.approval).length,
      classes: requestClasses,
      portalHidden: portalHidden.length,
      formsApplied: formsAppliedCount,
      formsByKind: Object.fromEntries(Object.entries(formsApplied).map(([k, keys]) => [k, keys.length])),
      teams: Object.fromEntries([...requestItems.reduce((m, x) => m.set(x.team, (m.get(x.team) ?? 0) + 1), new Map())].sort((a, b) => b[1] - a[1])),
      assignmentGroups: Object.fromEntries([...requestGroups].sort((a, b) => b[1] - a[1])),
      approvalAnomalies: Object.values(approvalAnomalies).reduce((n, list) => n + list.length, 0),
    },
    change: { standardCandidates: standardCandidates.length, lowRiskCandidates: standardCandidates.filter((c) => c.risk === 'low').length, mediumRiskCandidates: standardCandidates.filter((c) => c.risk === 'medium').length, destructiveLowRisk: R.DESTRUCTIVE_LOW_RISK_CANDIDATES.length, commercialFirst: commercialFirst.length, sdwanAdditions: sdwanAdditions.length, facetMisassignments: facetMisassignments.length },
  },
  roots: rootRows.map((r) => ({ key: r.key, label: r.label, domain: r.domain, appliesTo: r.appliesTo, source: r.metadata.source, sourceNames: r.metadata.sourceNames })),
  /** The portal's customer-facing words (`metadata.customerLabel`): the roots and the catalogs that carry an override of the " Incident" rule. */
  customerLabels: { roots: Object.keys(R.CUSTOMER_LABELS.roots).length, categories: Object.keys(R.CUSTOMER_LABELS.categories).length },
  mergedRoots: rootRows.filter((r) => r.metadata.source === 'both').map((r) => ({ key: r.key, label: r.label, sourceNames: r.metadata.sourceNames, synonym: r.metadata.sourceNames.length > 1 })),
  domainRule: 'incident catalogs inherit the root domain; request and change subs inherit it except under soc roots, where they load general so the Service Desk and the NOC manager keep sight of them',
  normalisations,
  spelling: spellingHits,
  loadedInactive: R.INACTIVE_CATEGORY_KEYS.map((key) => {
    const cat = incCategories.get(key);
    return { key, label: cat.label, root: cat.parent, activeCopy: catalogsUnderTwoAreas.find((c) => c.keys.includes(key)).keys.find((k) => k !== key), leaves: incLeavesByCat.get(key).map((l) => l.key) };
  }),
  duplicatesKept: { catalogsUnderTwoAreas, leavesWithinArea },
  otherLeaves,
  platformAdded,
  excludedColumns: R.EXCLUDED_COLUMNS,
  changeAttributes: {
    distributions: Object.fromEntries(Object.keys(R.CHANGE_ENUMS).map((f) => [f, dist(f)])),
    standardCandidates,
    commercialFirst,
    destructiveLowRisk: R.DESTRUCTIVE_LOW_RISK_CANDIDATES,
  },
  // The template keys the change commit consumes (Q11, amended: every candidate loads inactive; the demo activates `readyToActivate`).
  flags: {
    destructiveLowRisk: standardCandidates.filter((c) => c.destructive).map((c) => c.key),
    readyToActivate: standardCandidates.filter((c) => c.risk === 'low' && !c.destructive).map((c) => c.key),
  },
  // The flagged rows the report lists for the IT team (RF-10, RF-14, data-validation 2.4 and 5): loaded as supplied, never changed by the platform.
  flagged: { facetMisassignments, sdwanAdditions, f4Items },
  request: {
    portalHidden: portalHidden.map((key) => {
      const x = requestItems.find((i) => i.key === key);
      return { key, id: x.metadata.sourceId, path: `${x.description} › ${x.name}` };
    }),
    forms: Object.fromEntries(Object.entries(FORM_KINDS).map(([kind, def]) => [kind, { title: def.title, fields: def.fields.map((f) => `${f.label}${f.required ? '' : ' (optional)'}`), items: formsApplied[kind].length, names: [...new Set(requestItems.filter((x) => x.formKind === kind).map((x) => x.name))].sort() }])),
    groupFolds,
    approvalAnomalies,
    repeatedNames: [...requestItems.reduce((m, x) => m.set(x.name, (m.get(x.name) ?? 0) + 1), new Map())].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, items: n })),
  },
};

// ---------------------------------------------------------------- write

const strip = (rows) => rows.map(({ _main, _rows, _raw, ...row }) => row);
const incidentTree = {
  _source: incFile.source,
  rules: ['N1', 'N5', 'N6', 'N7', 'N8', 'N15', 'Q10'],
  roots: rootRows.filter((r) => r.metadata.source !== 'activity'),
  categories: incCategoryRows,
  leaves: incLeafRows,
};
const activityTree = {
  _source: { request: reqFile.source, change: chgFile.source },
  rules: ['N1', 'N2', 'N3', 'N6', 'N15', 'N18'],
  roots: rootRows.filter((r) => r.metadata.source === 'activity'),
  categories: strip(activitySubRows),
};
const changeActivities = { _source: chgFile.source, rules: ['N1', 'N2', 'N3', 'N5', 'N6', 'N12', 'N13', 'N15'], leaves: chgLeaves };
const requestItemsFile = {
  _source: reqFile.source,
  rules: ['N1', 'N3', 'N4', 'N5', 'N6', 'N9', 'N10', 'N11', 'N14', 'N15', 'N16', 'N17', 'N18'],
  /** Form kind -> fields (forms.mjs); the seed copies the fields of an item's `formKind` onto `form_schema`. */
  forms: FORMS,
  items: requestItems,
};

mkdirSync(outDir, { recursive: true });
const write = (name, data) => writeFileSync(path.join(outDir, name), `${JSON.stringify(data, null, 2)}\n`);
write('incident-tree.json', incidentTree);
write('activity-tree.json', activityTree);
write('change-activities.json', changeActivities);
write('request-items.json', requestItemsFile);
write('report.json', report);
writeFileSync(docsFile, writeReport(report));

console.log(`catalog defaults generated from ${folder}`);
console.log(`  roots       ${report.counts.options.roots} from the masters + ${platformCounts.roots} platform = ${report.counts.totals.roots}`);
console.log(`  categories  ${report.counts.options.categories} (${incCategoryRows.length} incident catalogs + ${activitySubRows.length} activity subs: ${shared} shared, ${requestOnly} request-only, ${changeOnly} change-only) + ${platformCounts.categories} platform = ${report.counts.totals.categories}`);
console.log(`  leaves      ${report.counts.options.leaves} (${incLeafRows.length} incident types, ${otherLeaves.length} Other; ${chgLeaves.length} change activities) + ${platformCounts.leaves} platform = ${report.counts.totals.leaves}`);
console.log(`  inactive    ${R.INACTIVE_CATEGORY_KEYS.length} catalogs, ${report.counts.incident.inactiveTypes} types (Q10)`);
console.log(`  requests    ${requestItems.length} items: ${report.counts.request.approvals} with approval, classes ${Object.entries(requestClasses).sort().map(([k, v]) => `${k} ${v}`).join(' / ')}, ${portalHidden.length} portal-hidden (N16), ${formsAppliedCount} with a generic form (N17), ${report.counts.request.approvalAnomalies} approval anomalies listed (Q13)`);
console.log(`  wrote ${['incident-tree.json', 'activity-tree.json', 'change-activities.json', 'request-items.json', 'report.json'].join(', ')} to ${path.relative(process.cwd(), outDir)} and ${path.relative(process.cwd(), docsFile)}`);
