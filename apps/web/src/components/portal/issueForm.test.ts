import { describe, it, expect } from 'vitest';
import { OTHER_AREA, issueFormRules, issueMissing, missingLine, choiceWords, isLowestImpact, categoryChoices, resolvePrefill, chosenPath, coverageNote, priorityLine, TARGETS_PROMPT, IMPACT_WORDS, URGENCY_WORDS } from './issueForm';
import type { PortalClassificationRoot, PortalOptionLite, PortalTicketPreview } from './api';

/** The portal issue form's rules and words, pinned without a DOM: what Submit waits for, how the choices read, what the priority line says. */

const node = (id: string, customerLabel: string, over: Partial<PortalClassificationRoot['categories'][number]> = {}) => ({ id, key: id, label: `${customerLabel} Incident`, customerLabel, covered: null, note: null, ...over });
const ROOTS: PortalClassificationRoot[] = [
  { ...node('network', 'Network, Wi-Fi & VPN', { covered: true, note: 'Network incidents: LAN, WAN, wireless, firewall and VPN' }), domain: 'noc', categories: [node('vpn', 'VPN'), node('isp', 'Internet / ISP', { covered: false, note: 'Third-party ISP escalation' }), node('dns-net', 'DNS')] },
  { ...node('hosting', 'Servers & hosting'), domain: 'noc', categories: [node('dns-host', 'DNS'), node('iis', 'Web server (Windows)')] },
];
const impacts: PortalOptionLite[] = [
  { id: 'i-high', key: 'high', label: 'High - Organization/site wide', level: 1, color: null, isDefault: false },
  { id: 'i-med', key: 'medium', label: 'Medium - Department/multiple users', level: 2, color: null, isDefault: true },
  { id: 'i-low', key: 'low', label: 'Low - Single user', level: 3, color: null, isDefault: false },
];
const DRAFT = { areaId: 'network', categoryId: 'vpn', title: 'VPN drops', description: 'Since this morning the VPN drops every ten minutes', impactId: 'i-med', urgencyId: 'u-high', siteId: 's1', assetId: '', ciId: '' };

describe('issueFormRules', () => {
  it('reads the shipped defaults when the server sent nothing, and the written values when it did', () => {
    const d = issueFormRules(undefined, false);
    expect(d).toEqual({ areaRequired: true, categoryRequired: false, detailsRequired: true, detailsMinChars: 10, impactUrgencyRequired: true, siteRequired: false, deviceRequired: false, askAffectedUsers: true, askContactPhone: true });
    const r = issueFormRules({ 'portal.issue_form.area_required': false, 'portal.issue_form.details_min_chars': 25, 'portal.issue_form.category_required': 'true', 'portal.issue_form.ask_contact_phone': false }, true);
    expect(r.areaRequired).toBe(false);
    expect(r.detailsMinChars).toBe(25);
    expect(r.categoryRequired).toBe(true);
    expect(r.askContactPhone).toBe(false);
    expect(r.siteRequired).toBe(true);
  });
});

describe('issueMissing', () => {
  const rules = issueFormRules(undefined, true);
  it('names every required field of an empty draft in the form order, in the customer words the server uses', () => {
    const empty = { areaId: '', categoryId: '', title: '', description: '', impactId: '', urgencyId: '', siteId: '', assetId: '', ciId: '' };
    expect(issueMissing(empty, rules)).toEqual(['area', 'summary', 'details', 'impact', 'urgency', 'site']);
    expect(missingLine(issueMissing(empty, rules))).toBe('Missing: what it is about, a summary, what happened, who is affected, how urgent, the site');
  });
  it('a complete draft has nothing missing; Something else counts as an area and leaves no category to ask for', () => {
    expect(issueMissing(DRAFT, rules)).toEqual([]);
    expect(missingLine([])).toBeNull();
    expect(issueMissing({ ...DRAFT, areaId: OTHER_AREA, categoryId: '' }, { ...rules, categoryRequired: true })).toEqual([]);
    expect(issueMissing({ ...DRAFT, categoryId: '' }, { ...rules, categoryRequired: true })).toEqual(['category']);
  });
  it('the details rule counts characters against the minimum; the site rule follows the organisation; the device rule accepts an asset or a system', () => {
    expect(issueMissing({ ...DRAFT, description: 'short' }, rules)).toEqual(['details']);
    expect(issueMissing({ ...DRAFT, description: 'short' }, { ...rules, detailsRequired: false })).toEqual([]);
    expect(issueMissing({ ...DRAFT, siteId: '' }, rules)).toEqual(['site']);
    expect(issueMissing({ ...DRAFT, siteId: '' }, { ...rules, siteRequired: false })).toEqual([]);
    expect(issueMissing(DRAFT, { ...rules, deviceRequired: true })).toEqual(['device']);
    expect(issueMissing({ ...DRAFT, ciId: 'ci1' }, { ...rules, deviceRequired: true })).toEqual([]);
    expect(issueMissing({ ...DRAFT, impactId: '', urgencyId: '' }, { ...rules, impactUrgencyRequired: false })).toEqual([]);
  });
});

describe('the plain words', () => {
  it('orders the cards least severe first and reads the words by key, the label when the key is foreign', () => {
    const cards = choiceWords(impacts, IMPACT_WORDS);
    expect(cards.map((c) => c.label)).toEqual(['Only me', 'My team or several people', 'Everyone or a whole site']);
    expect(cards[0]!.hint).toBe(IMPACT_WORDS.low!.hint);
    const odd = choiceWords([{ id: 'x', key: 'critical', label: 'Critical', level: 0, color: null, isDefault: false }], URGENCY_WORDS);
    expect(odd[0]).toMatchObject({ label: 'Critical', hint: null });
  });
  it('the how-many box is not asked for the least severe impact', () => {
    expect(isLowestImpact(impacts, 'i-low')).toBe(true);
    expect(isLowestImpact(impacts, 'i-med')).toBe(false);
    expect(isLowestImpact(impacts, 'nope')).toBe(false);
  });
});

describe('the area and category labels', () => {
  it('prints a label repeated under another area as "Area › Category" and the rest alone, with the coverage carried', () => {
    expect(categoryChoices(ROOTS, 'network').map((c) => c.label)).toEqual(['VPN', 'Internet / ISP', 'Network, Wi-Fi & VPN › DNS']);
    expect(categoryChoices(ROOTS, 'hosting').map((c) => c.label)).toEqual(['Servers & hosting › DNS', 'Web server (Windows)']);
    expect(categoryChoices(ROOTS, 'network')[1]).toMatchObject({ covered: false, note: 'Third-party ISP escalation' });
    expect(categoryChoices(ROOTS, 'missing')).toEqual([]);
  });
  it('resolves a prefilled root or category to the area and the category, and nothing outside the list', () => {
    expect(resolvePrefill(ROOTS, 'network')).toEqual({ areaId: 'network', categoryId: '' });
    expect(resolvePrefill(ROOTS, 'iis')).toEqual({ areaId: 'hosting', categoryId: 'iis' });
    expect(resolvePrefill(ROOTS, 'legacy')).toBeNull();
  });
  it('the summary rail path: area › category, the area alone for Not sure, Something else for the last entry', () => {
    expect(chosenPath(ROOTS, 'network', 'vpn')).toBe('Network, Wi-Fi & VPN › VPN');
    expect(chosenPath(ROOTS, 'network', '')).toBe('Network, Wi-Fi & VPN');
    expect(chosenPath(ROOTS, OTHER_AREA, '')).toBe('Something else');
    expect(chosenPath(ROOTS, '', '')).toBeNull();
  });
  it('the coverage line names the scope item on a covered or excluded node and says nothing when coverage decides', () => {
    expect(coverageNote(ROOTS[0])).toEqual({ tone: 'good', text: 'Covered by your contract (Network incidents: LAN, WAN, wireless, firewall and VPN)' });
    expect(coverageNote(ROOTS[0]!.categories[1])?.tone).toBe('warn');
    expect(coverageNote(ROOTS[0]!.categories[1])?.text).toMatch(/^Not covered by your contract \(Third-party ISP escalation\)/);
    expect(coverageNote(ROOTS[1])).toBeNull();
    expect(coverageNote(null)).toBeNull();
  });
});

describe('priorityLine', () => {
  const preview: PortalTicketPreview = {
    priority: { id: 'p2', key: 'p2', label: 'P2 - High', level: 2 },
    scope: { status: 'in_scope', label: 'In scope · CTR-1', note: null },
    contract: { number: 'CTR-1', name: 'Managed Services', slaPolicyName: 'Standard 9x5' },
    targets: [
      { metric: 'response', minutes: 15, words: '15 min', calendarTime: false, dayMinutes: 540 },
      { metric: 'resolution', minutes: 2160, words: '4 bh', calendarTime: false, dayMinutes: 540 },
    ],
    team: { name: 'Network Team' },
    handledBy: 'Network Team',
    missing: [],
  };
  it('asks for the two answers until both are given, then reads the priority, the targets in the policy words and the policy and contract', () => {
    expect(priorityLine(preview, false)).toBe(TARGETS_PROMPT);
    expect(priorityLine(null, true)).toBe(TARGETS_PROMPT);
    expect(priorityLine(preview, true)).toBe('We will treat this as P2 - High: first response within 15 min, resolution within 4 bh (Standard 9x5 · Managed Services).');
  });
  it('without a contract the line says the targets follow the contract once it is on record; without a policy name the contract alone is named', () => {
    expect(priorityLine({ ...preview, contract: null, targets: [] }, true)).toBe('We will treat this as P2 - High. Response targets follow your contract once it is on record.');
    expect(priorityLine({ ...preview, contract: { number: 'CTR-1', name: 'Managed Services', slaPolicyName: null } }, true)).toBe('We will treat this as P2 - High: first response within 15 min, resolution within 4 bh (Managed Services).');
  });
});
