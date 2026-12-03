/**
 * Normalisation rules applied when the three catalog masters are turned into
 * system defaults (plan section 2.2, rules N1 to N18). Every rule is data or a
 * small pure function so the generator can record exactly what it changed and
 * `report.json` can list it row by row. Nothing here is read at runtime: the
 * generated data files are the product's input, and an administrator edits
 * the loaded rows in Administration, never these rules.
 *
 * Rules that act on the request catalog *items* (N4 team fold, N9 priority,
 * N10 fulfilment class, N11 approval, N16 portal visibility, N17 forms) are
 * defined here so the generator has one place for every rule, but they are
 * only applied when the items load (commit 4); the `appliesIn` field says so.
 */

/** Rule register: id, one-line statement, which commit applies it. */
export const RULES = [
  { id: 'N1', title: 'Trim and collapse whitespace on every cell', appliesIn: 1 },
  { id: 'N2', title: 'Conjunction: " and " becomes " & " in Main and Sub Category names of the change master (the request master spells them with &)', appliesIn: 1 },
  { id: 'N3', title: 'Governance bucket singular to plural: sub "Review & Governance" becomes "Reviews & Governance"', appliesIn: 1 },
  { id: 'N4', title: 'Team fold: assignment group "Network Security Team" is "Network Security / Firewall Team"', appliesIn: 4 },
  { id: 'N5', title: 'UK spelling where the files disagree with each other (Licence, authorised, Centralised/Localised, Enrolment, Sign-in, IoC); consistently spelled words are left as supplied', appliesIn: 1 },
  { id: 'N6', title: 'Keys are slugs ([a-z0-9_], at most 64 characters); the master id is the key of a leaf', appliesIn: 1 },
  { id: 'N7', title: 'Same-named catalogs under two areas stay distinct nodes with path-qualified keys', appliesIn: 1 },
  { id: 'N8', title: '"Other" leaves are kept, keyed by id, flagged metadata.other and sorted last in their catalog', appliesIn: 1 },
  { id: 'N9', title: 'Default Priority "Normal" becomes the platform priority p3 on every item', appliesIn: 4 },
  { id: 'N10', title: 'Fulfillment Target is derived from the class and stored once on the class option', appliesIn: 2 },
  { id: 'N11', title: 'Approval Required Yes/No becomes the Customer approval workflow or none; the method column is dropped', appliesIn: 4 },
  { id: 'N12', title: 'The change master\'s Child Category is a cross-cutting facet stored as metadata.facet, never a tree level', appliesIn: 1 },
  { id: 'N13', title: 'Change attributes normalised into enums on the activity leaf; CAB is derived from risk = high and not stored', appliesIn: 1 },
  { id: 'N14', title: 'The request master\'s Child Category is kept as metadata.child on the item, not a tree level', appliesIn: 4 },
  { id: 'N15', title: 'Source ids kept as metadata.sourceId; request id prefixes are never used as category keys', appliesIn: 1 },
  { id: 'N16', title: 'Internal lifecycle and tool-administration items load portal-hidden', appliesIn: 4 },
  { id: 'N17', title: 'Generic request forms by repeated activity name; a required Details field whenever a form is empty', appliesIn: 4 },
  { id: 'N18', title: 'Synonym roots merged: Backup, Monitoring, SOC and GoAnywhere MFT take the incident file\'s product-neutral label', appliesIn: 1 },
];

/** N1 */
export const collapseWhitespace = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** N2: only the word " and " between two words; the facet values already use "&" and are not passed through this. */
export const conjunction = (s) => s.replace(/ and /g, ' & ');

/** N3 */
export const governance = (s) => (s === 'Review & Governance' ? 'Reviews & Governance' : s);

/**
 * N5: the spelling disagreements between the files, each with the file(s) it
 * applies to and the exact number of label replacements the generator must
 * see; a different count means the workbooks changed and the rule needs a look.
 */
export const SPELLING = [
  { id: 'N5a', from: /\bLicense\b/g, to: 'Licence', expected: { inc: 2, chg: 18 } },
  { id: 'N5b', from: /\b([Uu]n)?authorized\b/g, to: (_m, p1) => `${p1 ?? ''}authorised`, expected: { inc: 4 } },
  { id: 'N5c', from: /\b(Centr|Loc)alized\b/g, to: '$1alised', expected: { chg: 2 } },
  { id: 'N5d', from: /\bEnrollment\b/g, to: 'Enrolment', expected: { inc: 1 } },
  { id: 'N5e', from: /\bSign-In\b/g, to: 'Sign-in', expected: { inc: 1 } },
  { id: 'N5f', from: /\bIOC\b/g, to: 'IoC', expected: { chg: 2 } },
];

/** N6 */
export function slug(s) {
  return collapseWhitespace(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}
export const KEY_MAX = 64;
export const KEY_RE = /^[a-z0-9_]+$/;

/** N18: activity main label -> incident area label (one root, the incident file's product-neutral name). */
export const SYNONYM_ROOTS = {
  Backup: 'Backup & Recovery',
  Monitoring: 'Monitoring & Tooling',
  SOC: 'Security SOC',
  'GoAnywhere MFT': 'Managed File Transfer',
};

/** Domain per root (plan section 3.1). The engine reads the category's domain, so it is written on every category at load. */
export const ROOT_DOMAINS = {
  Network: 'noc',
  'Managed Hosting': 'noc',
  'Azure Cloud': 'noc',
  'AWS Cloud': 'noc',
  'Managed File Transfer': 'noc',
  'Backup & Recovery': 'noc',
  'Monitoring & Tooling': 'noc',
  Database: 'noc',
  'Disaster Recovery': 'noc',
  'Microsoft 365': 'noc',
  'Security SOC': 'soc',
  'Vulnerability Management': 'soc',
  'Endpoint Security': 'soc',
  'End User Computing': 'service_desk',
  'ITSM Administration': 'service_desk',
  'DC & Colocation': 'amc',
  'DC Facilities': 'amc',
  'Power & Electrical': 'amc',
  Hardware: 'amc',
  Server: 'noc',
  Virtualization: 'noc',
  Storage: 'noc',
  'Public Cloud': 'noc',
  'SAP Basis': 'noc',
};

/**
 * Roots that apply to every ticket type although only one master names them:
 * End User Computing carries the platform's Workplace request sub (plan 3.1).
 */
export const EVERY_TYPE_ROOTS = new Set(['End User Computing']);

/** The root keys the plan names; the generator asserts the data produces exactly these (plus the platform root amc_field from options.ts). */
export const EXPECTED_ROOT_KEYS = [
  'network', 'managed_hosting', 'microsoft_365', 'azure_cloud', 'end_user_computing', 'aws_cloud', 'dc_colocation', 'security_soc',
  'managed_file_transfer', 'backup_recovery', 'monitoring_tooling', 'database', 'disaster_recovery', 'vulnerability_management',
  'server', 'virtualization', 'storage', 'hardware', 'power_electrical', 'dc_facilities', 'public_cloud', 'endpoint_security',
  'itsm_administration', 'sap_basis',
];

/**
 * Q10 (owner: MSP & MSSP best practice, one active node per concept): the
 * Network copies of DNS and DHCP and the End User Computing copy of Endpoint
 * Security load inactive; their leaves load inactive with them. Inactive rows
 * stay editable and can be switched on in Option lists.
 */
export const INACTIVE_CATEGORY_KEYS = ['network__dns_incident', 'network__dhcp_incident', 'end_user_computing__endpoint_security_incident'];

/** N13: change attribute columns -> enum values on the leaf's metadata. An unknown source value is an error, never a silent default. */
export const CHANGE_ENUMS = {
  standardCandidate: { column: 'Standard Model Candidate', values: { 'Yes - Candidate': 'yes', Conditional: 'conditional', No: 'no' } },
  risk: { column: 'Typical Risk', values: { 'Low if approved model conditions are met': 'low', 'Medium / Context-dependent': 'medium', 'High / Context-dependent': 'high' } },
  downtime: { column: 'Downtime Expected', values: { Conditional: 'possible', 'Yes / Conditional': 'expected' } },
  independentTester: { column: 'Tester / Validator', values: { 'Independent preferred / required by risk': true, 'Conditional; implementer may validate if model/risk permits': false } },
  customerApproval: { column: 'Customer Approval', values: { 'Yes / Conditional': 'required', Conditional: 'conditional' } },
  securityApproval: { column: 'Security Approval', values: { 'Yes / Conditional': 'required', 'No / Conditional': 'not_required' } },
  commercialDependency: { column: 'Commercial Dependency', values: { No: 'no', Yes: 'yes', Conditional: 'conditional' } },
  processRoute: { column: 'Recommended Process', values: { 'Change Management': 'change', 'Commercial / Service Modification → Technical Change where required': 'commercial_first' } },
};

/** N13: `CAB Condition` is 100 % equivalent to risk = high in the source; the generator asserts that and does not store it. */
export const CAB_REQUIRED_VALUE = 'Required for high-risk/shared-impact Normal Change';

/** Columns that are provenance or derived data and are never loaded (plan 2.3). */
export const EXCLUDED_COLUMNS = {
  incident: ['Record Type', 'Status'],
  request: ['Phase-1 Approval Method', 'Default Priority', 'Fulfillment Target'],
  change: ['Recommended Change Type', 'Implementation Boundary', 'Review Action', 'Review Notes', 'Status', 'Original S.No', 'CAB Condition'],
};

/** N4 (applied in commit 4): request assignment group -> the group it is the same team as. */
export const GROUP_FOLD = { 'Network Security Team': 'Network Security / Firewall Team' };

/** N10 (applied in commit 2): fulfilment class -> the target stored once on the class option. */
export const FULFILMENT_CLASSES = {
  F1: { key: 'f1', label: 'F1 · 4 business hours', metadata: { hours: 4 }, target: '4 business hours' },
  F2: { key: 'f2', label: 'F2 · 2 business days', metadata: { days: 2 }, target: '2 business days' },
  F3: { key: 'f3', label: 'F3 · 5 business days', metadata: { days: 5 }, target: '5 business days' },
  F4: { key: 'f4', label: 'F4 · 10 business days / agreed date', metadata: { days: 10, agreedDate: true }, target: '10 business days / agreed date' },
};

/** The eight destructive Low-risk standard-change candidates the survey flagged (Q11); listed in the report, consumed in commit 5. */
export const DESTRUCTIVE_LOW_RISK_CANDIDATES = ['CHG-0412', 'CHG-0421', 'CHG-0422', 'CHG-0321', 'CHG-0359', 'CHG-0508', 'CHG-0530', 'CHG-0423'];
