import type { PortalClassificationRoot, PortalOptionLite, PortalTicketPreview } from './api';

/**
 * The portal issue form's rules and words, as pure functions (`issueForm.test.ts`):
 * which required fields a draft still lacks under the `portal.issue_form.*`
 * settings `GET /portal/options` serves (the same list `createPortalTicket`
 * refuses with, in the same words and order), the plain words for impact and
 * urgency, the area and category labels, and the priority-and-targets sentence
 * built from the preview.
 */

export const OTHER_AREA = 'other';

export interface IssueFormRules {
  areaRequired: boolean;
  categoryRequired: boolean;
  detailsRequired: boolean;
  detailsMinChars: number;
  impactUrgencyRequired: boolean;
  /** The site rule already applied to the organisation's site count (`options.sites.required`). */
  siteRequired: boolean;
  deviceRequired: boolean;
  askAffectedUsers: boolean;
  askContactPhone: boolean;
}

const on = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : fallback);

/** The rules from the settings map (`portal.issue_form.*`), the shipped defaults for a key the server did not send. */
export function issueFormRules(settings: Record<string, unknown> | undefined, siteRequired: boolean): IssueFormRules {
  const s = settings ?? {};
  const min = Number(s['portal.issue_form.details_min_chars']);
  return {
    areaRequired: on(s['portal.issue_form.area_required'], true),
    categoryRequired: on(s['portal.issue_form.category_required'], false),
    detailsRequired: on(s['portal.issue_form.details_required'], true),
    detailsMinChars: Number.isFinite(min) ? Math.max(0, Math.round(min)) : 10,
    impactUrgencyRequired: on(s['portal.issue_form.impact_urgency_required'], true),
    siteRequired,
    deviceRequired: on(s['portal.issue_form.device_required'], false),
    askAffectedUsers: on(s['portal.issue_form.ask_affected_users'], true),
    askContactPhone: on(s['portal.issue_form.ask_contact_phone'], true),
  };
}

export interface IssueDraft {
  /** A root id, `OTHER_AREA` for Something else, or '' while nothing is chosen. */
  areaId: string;
  /** A category id under the area, or '' for Not sure. */
  categoryId: string;
  title: string;
  description: string;
  impactId: string;
  urgencyId: string;
  siteId: string;
  assetId: string;
  ciId: string;
}

/** The customer labels of the required fields, in the order the form shows them (the API's `ISSUE_FORM_FIELD_LABELS`). */
export const ISSUE_FIELD_WORDS = {
  area: 'what it is about',
  category: 'more precisely',
  summary: 'a summary',
  details: 'what happened',
  impact: 'who is affected',
  urgency: 'how urgent',
  site: 'the site',
  device: 'the affected device or system',
} as const;
export type IssueField = keyof typeof ISSUE_FIELD_WORDS;

/** Which required fields the draft still lacks, in form order; Something else counts as an area and leaves no category to ask for. */
export function issueMissing(d: IssueDraft, r: IssueFormRules): IssueField[] {
  const out: IssueField[] = [];
  const other = d.areaId === OTHER_AREA;
  if (r.areaRequired && !d.areaId) out.push('area');
  if (r.categoryRequired && !other && !d.categoryId) out.push('category');
  if (d.title.trim().length < 3) out.push('summary');
  if (r.detailsRequired && d.description.trim().length < Math.max(1, r.detailsMinChars)) out.push('details');
  if (r.impactUrgencyRequired) {
    if (!d.impactId) out.push('impact');
    if (!d.urgencyId) out.push('urgency');
  }
  if (r.siteRequired && !d.siteId) out.push('site');
  if (r.deviceRequired && !d.assetId && !d.ciId) out.push('device');
  return out;
}

/** "Missing: what it is about, how urgent" (the line under Submit), or null when nothing is. */
export const missingLine = (fields: IssueField[]) => (fields.length ? `Missing: ${fields.map((f) => ISSUE_FIELD_WORDS[f]).join(', ')}` : null);

// ---------------------------------------------------------------- the plain words

/** Who is affected, by the option key; the option's own label when the key is not one of the three. */
export const IMPACT_WORDS: Record<string, { label: string; hint: string }> = {
  low: { label: 'Only me', hint: 'One person; everyone else can work' },
  medium: { label: 'My team or several people', hint: 'A team, a department or a few people' },
  high: { label: 'Everyone or a whole site', hint: 'The whole organisation, a site or a plant' },
};
/** How urgent, by the option key. */
export const URGENCY_WORDS: Record<string, { label: string; hint: string }> = {
  low: { label: 'It can wait a few days', hint: 'Annoying, not blocking' },
  medium: { label: 'It is slowing us down', hint: 'Work continues with a workaround' },
  high: { label: 'Work has stopped', hint: 'Nothing can be done until it is fixed' },
};

export interface ChoiceWords {
  id: string;
  key: string;
  label: string;
  hint: string | null;
}
/** The three cards in plain words, least severe first (the option's level reads 1 for the most severe), so the row reads Only me → Everyone. */
export function choiceWords(options: PortalOptionLite[], words: Record<string, { label: string; hint: string }>): ChoiceWords[] {
  return [...options]
    .sort((a, b) => (b.level ?? 0) - (a.level ?? 0))
    .map((o) => ({ id: o.id, key: o.key, label: words[o.key]?.label ?? o.label, hint: words[o.key]?.hint ?? null }));
}

/** True for the least severe impact (Only me): the "how many people" box is not asked. */
export const isLowestImpact = (impacts: PortalOptionLite[], id: string) => {
  const o = impacts.find((i) => i.id === id);
  if (!o) return false;
  const max = Math.max(...impacts.map((i) => i.level ?? 0));
  return (o.level ?? 0) === max;
};

// ---------------------------------------------------------------- the area and category labels

export interface CategoryChoice {
  id: string;
  /** "VPN", or "Area › Category" when the customer label repeats under another area (DNS, DHCP). */
  label: string;
  covered: boolean | null;
  note: string | null;
}

/** The categories of one area with repeated labels disambiguated across the whole list. */
export function categoryChoices(roots: PortalClassificationRoot[], areaId: string): CategoryChoice[] {
  const root = roots.find((r) => r.id === areaId);
  if (!root) return [];
  const seen = new Map<string, number>();
  for (const r of roots) for (const c of r.categories) seen.set(c.customerLabel.toLowerCase(), (seen.get(c.customerLabel.toLowerCase()) ?? 0) + 1);
  return root.categories.map((c) => ({ id: c.id, label: (seen.get(c.customerLabel.toLowerCase()) ?? 0) > 1 ? `${root.customerLabel} › ${c.customerLabel}` : c.customerLabel, covered: c.covered, note: c.note }));
}

/** The area of a prefilled `?categoryId=` (a root, or the root of a category) and the category when it names one. */
export function resolvePrefill(roots: PortalClassificationRoot[], categoryId: string): { areaId: string; categoryId: string } | null {
  for (const r of roots) {
    if (r.id === categoryId) return { areaId: r.id, categoryId: '' };
    if (r.categories.some((c) => c.id === categoryId)) return { areaId: r.id, categoryId };
  }
  return null;
}

/** "Network, Wi-Fi & VPN › VPN" for the summary rail; the area alone for Not sure; "Something else" for the last entry. */
export function chosenPath(roots: PortalClassificationRoot[], areaId: string, categoryId: string): string | null {
  if (!areaId) return null;
  if (areaId === OTHER_AREA) return 'Something else';
  const root = roots.find((r) => r.id === areaId);
  if (!root) return null;
  const cat = categoryId ? root.categories.find((c) => c.id === categoryId) : null;
  return cat ? `${root.customerLabel} › ${cat.customerLabel}` : root.customerLabel;
}

/** The coverage line under the area or category: what the contract says about the chosen node. */
export function coverageNote(node: { covered: boolean | null; note: string | null } | null | undefined): { tone: 'good' | 'warn' | 'neutral'; text: string } | null {
  if (!node) return null;
  if (node.covered === true) return { tone: 'good', text: `Covered by your contract${node.note ? ` (${node.note})` : ''}` };
  if (node.covered === false) return { tone: 'warn', text: `Not covered by your contract${node.note ? ` (${node.note})` : ''} · we will still log it; your account manager will say if a quote is needed` };
  return null;
}

// ---------------------------------------------------------------- the priority and targets sentence

export const TARGETS_PROMPT = 'Choose who is affected and how urgent to see the priority and the targets.';

/**
 * "We will treat this as P2 – High: first response within 15 min, resolution within 4 bh (Standard 9x5 · Managed Services)."
 * The words are the preview's (`bh`/`bd` on a business-hours calendar, `h`/`d` on 24x7); the policy and the contract follow.
 */
export function priorityLine(p: PortalTicketPreview | null | undefined, ready: boolean): string {
  if (!ready || !p?.priority) return TARGETS_PROMPT;
  const words = (metric: string) => p.targets.find((t) => t.metric === metric)?.words ?? null;
  const parts = [words('response') ? `first response within ${words('response')}` : null, words('resolution') ? `resolution within ${words('resolution')}` : null].filter((x): x is string => !!x);
  const policy = [p.contract?.slaPolicyName, p.contract?.name].filter(Boolean).join(' · ');
  const head = `We will treat this as ${p.priority.label}`;
  if (!parts.length) return `${head}.${p.contract ? '' : ' Response targets follow your contract once it is on record.'}`;
  return `${head}: ${parts.join(', ')}${policy ? ` (${policy})` : ''}.`;
}
