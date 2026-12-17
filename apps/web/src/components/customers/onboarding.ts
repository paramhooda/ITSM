import type { EnforcementKey } from '@itsm/shared';
import type { AttentionItem } from '@/components/record/RecordAttention';

/**
 * The customer onboarding checklist as the API computes it (`GET /customers/:id/onboarding`, `onboardingOf` in
 * apps/api/src/modules/customers/onboarding.ts). Pure helpers over that shape, shared by the stepper, the Setup strip,
 * the list column and the record: which step an item belongs to, what a step still misses, the chips the strip draws.
 * Nothing here is computed twice: the API decides done, required and recommended; the web only arranges it.
 */

export type OnboardingStep = 1 | 2 | 3 | 4 | 5;
export type OnboardingStatus = 'complete' | 'onboarding' | 'prospect' | 'skipped';

export interface OnboardingItem {
  key: string;
  label: string;
  /** Blocks go-live when not done (false for a recommended item, or a required one whose rule is relaxed). */
  required: boolean;
  done: boolean;
  count?: number;
  step: OnboardingStep;
  /** Where to fix it: `/customers/:id/setup?step=n`. */
  to: string;
  rule?: EnforcementKey;
  /** One line of context ("Draft CTR-2026-0021 ready to activate"). */
  detail?: string;
}

export interface OnboardingContractRef {
  id: string;
  number: string;
  name: string;
  startDate: string;
}

export interface OnboardingState {
  status: OnboardingStatus;
  completedAt: string | null;
  live: boolean;
  items: OnboardingItem[];
  missingRequired: string[];
  missingRecommended: string[];
  /** Over the required items; 100 when live or when nothing is required. */
  pct: number;
  /** The first step with a missing required item; 6 (review and go live) when none. */
  nextStep: OnboardingStep | 6;
  /** The contract go-live would activate when none is named: the sole draft while nothing covers. */
  activatable: { id: string; number: string; name: string } | null;
  contracts: { covering: OnboardingContractRef[]; drafts: OnboardingContractRef[] };
}

/** `POST /customers/:id/onboarding/complete` on success. */
export interface GoLiveResult {
  activated: { contractId: string; number: string } | null;
  welcomed: number;
  skipped: boolean;
  statusMovedTo: 'active' | null;
}

/** The six steps of the stepper, in order; step 6 (review and go live) has no items of its own. */
export const ONBOARDING_STEPS: { step: OnboardingStep | 6; label: string; short: string; hint: string }[] = [
  { step: 1, label: 'Details', short: 'Details', hint: 'Who the customer is, who looks after them and which teams serve them' },
  { step: 2, label: 'Sites and contacts', short: 'Sites', hint: 'Where they are and who to call' },
  { step: 3, label: 'Portal users', short: 'Users', hint: 'Who signs in to the portal and who may approve' },
  { step: 4, label: 'Contract', short: 'Contract', hint: 'The agreement, its term, SLA policy and support hours' },
  { step: 5, label: 'Services and scope', short: 'Scope', hint: 'What the contract covers: services, scope lines, entitlements, escalation matrix, the signed copy' },
  { step: 6, label: 'Review and go live', short: 'Go live', hint: 'The checklist, then the switch' },
];

export const STEP_COUNT = ONBOARDING_STEPS.length;

/** A URL `?step=` value as a step number; anything else reads as the first step. */
export function parseStep(v: string | null | undefined): OnboardingStep | 6 {
  const n = Number(v);
  return n >= 1 && n <= 6 && Number.isInteger(n) ? (n as OnboardingStep | 6) : 1;
}

/** The first step with a missing required item, 6 when none (what *Continue setup* opens). */
export function stepOf(items: OnboardingItem[]): OnboardingStep | 6 {
  return items.find((i) => i.required && !i.done)?.step ?? 6;
}

/** The items of one step that are not done: required first, then recommended, in the API's order. */
export function stepMissing(items: OnboardingItem[], step: OnboardingStep | 6): OnboardingItem[] {
  const missing = items.filter((i) => i.step === step && !i.done);
  return [...missing.filter((i) => i.required), ...missing.filter((i) => !i.required)];
}

/** The labels of a step's missing required items, the "Missing: …" line under its button. */
export const stepMissingRequired = (items: OnboardingItem[], step: OnboardingStep | 6) => stepMissing(items, step).filter((i) => i.required).map((i) => i.label);

export type StepState = 'done' | 'missing' | 'recommended' | 'empty';

/**
 * How the rail paints a step: `missing` while a required item is undone (red), `recommended` while only recommended
 * items are undone (amber), `done` when every item of the step is done, `empty` for a step with no items (step 6, or
 * steps 4 and 5 before a contract exists).
 */
export function stepState(items: OnboardingItem[], step: OnboardingStep | 6): StepState {
  const own = items.filter((i) => i.step === step);
  if (own.length === 0) return 'empty';
  if (own.some((i) => i.required && !i.done)) return 'missing';
  if (own.some((i) => !i.done)) return 'recommended';
  return 'done';
}

/**
 * The strip's chips: every missing item, required ones first in the `bad` tone and recommended ones in `warn`, each
 * linking to its step. A relaxed rule's item arrives from the API with `required: false`, so it reads amber here too.
 */
export function onboardingChips(state: Pick<OnboardingState, 'items'>): AttentionItem[] {
  const missing = state.items.filter((i) => !i.done);
  return [...missing.filter((i) => i.required), ...missing.filter((i) => !i.required)].map((i) => ({
    key: `setup-${i.key}`,
    tone: i.required ? 'bad' : 'warn',
    text: i.detail && i.key === 'contract' ? `${i.label} · ${i.detail}` : i.label,
    action: { label: 'Fix', to: i.to },
  }));
}

/** The items a go-live's contract activation satisfies by itself (the API activates the draft before it re-checks). */
export const CONTRACT_ITEM_KEYS = ['contract', 'contract_services', 'contract_sla', 'contract_hours'];

/**
 * Which draft a go-live would activate: the one named when it is a draft of this customer, otherwise the sole draft
 * while nothing covers (`activatable`). Null when nothing would be activated (a live contract already covers, or
 * several drafts wait for a name).
 */
export function goLiveActivates(state: Pick<OnboardingState, 'contracts' | 'activatable'>, contractId?: string | null): { id: string; number: string; name: string } | null {
  if (contractId) return state.contracts.drafts.find((d) => d.id === contractId) ?? null;
  return state.activatable;
}

/**
 * The required items go-live would still refuse on. "Active contract" is not one of them while a draft will be
 * activated by the go-live itself; the draft's own SLA, hours and services stay blocking because activation checks
 * them (rules 47, 48, 60) and the items are computed on that draft.
 */
export function goLiveBlocking(state: Pick<OnboardingState, 'items' | 'contracts' | 'activatable' | 'live'>, contractId?: string | null): OnboardingItem[] {
  if (state.live) return [];
  const activates = goLiveActivates(state, contractId);
  return state.items.filter((i) => i.required && !i.done && !(activates && i.key === 'contract'));
}

/** The strip's headline: "Setting up · 3 of 6 required items", "Prospect · not yet onboarding", "Live · 2 recommended items". */
export function stripLine(state: Pick<OnboardingState, 'status' | 'live' | 'items' | 'missingRecommended'>): string {
  const required = state.items.filter((i) => i.required);
  const done = required.filter((i) => i.done).length;
  if (state.live) {
    const n = state.missingRecommended.length;
    return n === 0 ? 'Live' : `Live · ${n} recommended ${n === 1 ? 'item' : 'items'}`;
  }
  if (state.status === 'prospect') return 'Prospect · not yet onboarding';
  return `Setting up · ${done} of ${required.length} required ${required.length === 1 ? 'item' : 'items'}`;
}

/** The one action the strip offers: start a prospect's onboarding, continue the setup, or go live when nothing required is missing. */
export function stripAction(state: Pick<OnboardingState, 'status' | 'live' | 'items'>): { label: 'Start onboarding' | 'Continue setup' | 'Go live'; step: OnboardingStep | 6 } | null {
  if (state.live) return null;
  const step = stepOf(state.items);
  // The strip's Start onboarding moves the status to Onboarding (`POST /customers/:id/onboarding/start`) before the stepper opens at the first incomplete step.
  if (state.status === 'prospect') return { label: 'Start onboarding', step };
  return step === 6 ? { label: 'Go live', step: 6 } : { label: 'Continue setup', step };
}

/**
 * The escalation matrix the stepper prefills on a contract that has none, as the demo's contracts carry it: the
 * customer's primary contact at level 1 and the escalation contact of level 2 (escalation level 1 when there is no
 * primary). Active contacts only; empty when the customer has none.
 */
export function suggestedMatrix(contacts: { id: string; title: string | null; isPrimary: boolean; isActive: boolean; escalationLevel: number | null }[]): { level: number; name: string; contactId: string; afterMinutes: number }[] {
  const active = contacts.filter((c) => c.isActive);
  const first = active.find((c) => c.isPrimary) ?? active.find((c) => c.escalationLevel === 1);
  const second = active.find((c) => c.escalationLevel === 2 && c.id !== first?.id);
  const row = (level: number, c: { id: string; title: string | null }, afterMinutes: number) => ({ level, name: `Customer: ${c.title ?? (level === 1 ? 'Primary contact' : 'Escalation contact')}`, contactId: c.id, afterMinutes });
  return [...(first ? [row(1, first, 60)] : []), ...(second ? [row(2, second, 240)] : [])];
}

/** The customer's state in one phrase for the ticket form and the Tickets tab: "is still being set up" / "is a prospect". */
export const customerStateWords = (c: { statusKey?: string | null; onboardingCompletedAt?: string | null; live?: boolean }) => (c.live ?? (!!c.onboardingCompletedAt && c.statusKey !== 'prospect')) ? null : c.statusKey === 'prospect' ? 'is a prospect, not yet onboarding' : 'is still being set up';

/** The list's Setup column: "Live", "Prospect", or the percentage of required items done. */
export function setupCell(r: { live: boolean; statusKey: string | null; setupPct: number }): { text: string; tone: 'good' | 'warn' | 'bad' | 'muted' } {
  if (r.live) return { text: 'Live', tone: 'good' };
  if (r.statusKey === 'prospect') return { text: 'Prospect', tone: 'muted' };
  return { text: `${r.setupPct}%`, tone: r.setupPct >= 75 ? 'warn' : 'bad' };
}
