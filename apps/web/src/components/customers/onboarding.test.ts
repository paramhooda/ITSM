import { describe, it, expect } from 'vitest';
import { customerStateWords, goLiveActivates, goLiveBlocking, onboardingChips, parseStep, setupCell, stepMissing, stepMissingRequired, stepOf, stepState, stripAction, stripLine, suggestedMatrix, type OnboardingItem, type OnboardingState } from './onboarding';

/** The web's arrangement of the API's checklist (`onboardingOf`): the steps, the chips, the strip's words. */

const item = (key: string, step: OnboardingItem['step'], over: Partial<OnboardingItem> = {}): OnboardingItem => ({ key, label: key.replace(/_/g, ' '), required: true, done: false, step, to: `/customers/c1/setup?step=${step}`, ...over });

const harbourview = (): OnboardingItem[] => [
  item('account_manager', 1, { done: true }),
  item('teams', 1, { done: true, count: 2 }),
  item('legal_name', 1, { required: false, done: true }),
  item('address', 1, { required: false, done: false }),
  item('site', 2, { done: true, count: 2 }),
  item('primary_contact', 2, { done: true }),
  item('escalation_contacts', 2, { required: false, done: false }),
  item('portal_user', 3, { required: false, done: true, count: 2 }),
  item('approver', 3, { label: 'Someone who may approve', done: false }),
  item('primary_contact_user', 3, { required: false, done: true }),
  item('contract', 4, { label: 'Active contract', done: false, detail: 'Draft CTR-2026-0023 ready to activate' }),
  item('contract_sla', 4, { done: true }),
  item('contract_hours', 4, { done: true }),
  item('contract_services', 5, { label: 'Covered services', done: false }),
  item('scope', 5, { required: false, done: false }),
];

const state = (items: OnboardingItem[], over: Partial<OnboardingState> = {}): OnboardingState => ({
  status: 'onboarding',
  completedAt: null,
  live: false,
  items,
  missingRequired: items.filter((i) => i.required && !i.done).map((i) => i.label),
  missingRecommended: items.filter((i) => !i.required && !i.done).map((i) => i.label),
  pct: 50,
  nextStep: stepOf(items),
  activatable: null,
  contracts: { covering: [], drafts: [] },
  ...over,
});

describe('stepOf and stepMissing', () => {
  it('names the first step with a missing required item, 6 when nothing required is missing', () => {
    expect(stepOf(harbourview())).toBe(3);
    expect(stepOf(harbourview().map((i) => (i.required ? { ...i, done: true } : i)))).toBe(6);
    expect(stepOf([])).toBe(6);
  });
  it('lists a step\'s undone items, required first, and the required labels for the missing line', () => {
    const items = harbourview();
    expect(stepMissing(items, 1).map((i) => i.key)).toEqual(['address']);
    expect(stepMissing(items, 5).map((i) => i.key)).toEqual(['contract_services', 'scope']);
    expect(stepMissingRequired(items, 5)).toEqual(['Covered services']);
    expect(stepMissingRequired(items, 2)).toEqual([]);
  });
  it('paints a step by its worst undone item', () => {
    const items = harbourview();
    expect(stepState(items, 1)).toBe('recommended');
    expect(stepState(items, 2)).toBe('recommended');
    expect(stepState(items, 3)).toBe('missing');
    expect(stepState(items, 6)).toBe('empty');
    expect(stepState(items.map((i) => ({ ...i, done: true })), 2)).toBe('done');
  });
  it('reads ?step= tolerantly', () => {
    expect(parseStep('4')).toBe(4);
    expect(parseStep('6')).toBe(6);
    expect(parseStep('9')).toBe(1);
    expect(parseStep(null)).toBe(1);
    expect(parseStep('abc')).toBe(1);
  });
});

describe('the Setup strip', () => {
  it('draws one chip per missing item, required (bad) before recommended (warn), each a link to its step', () => {
    const chips = onboardingChips(state(harbourview()));
    expect(chips.map((c) => [c.key, c.tone])).toEqual([
      ['setup-approver', 'bad'],
      ['setup-contract', 'bad'],
      ['setup-contract_services', 'bad'],
      ['setup-address', 'warn'],
      ['setup-escalation_contacts', 'warn'],
      ['setup-scope', 'warn'],
    ]);
    expect(chips[1]!.text).toBe('Active contract · Draft CTR-2026-0023 ready to activate');
    expect(chips[0]!.action).toEqual({ label: 'Fix', to: '/customers/c1/setup?step=3' });
  });
  it('a relaxed rule arrives as a recommended item and reads amber, never red', () => {
    const items = harbourview().map((i) => (i.key === 'approver' ? { ...i, required: false } : i));
    const chip = onboardingChips(state(items)).find((c) => c.key === 'setup-approver');
    expect(chip?.tone).toBe('warn');
  });
  it('says what state the customer is in and counts the required items', () => {
    expect(stripLine(state(harbourview()))).toBe('Setting up · 6 of 9 required items');
    expect(stripLine(state(harbourview(), { status: 'prospect' }))).toBe('Prospect · not yet onboarding');
    const live = state(harbourview().map((i) => (i.required ? { ...i, done: true } : i)), { live: true, status: 'complete', pct: 100 });
    expect(stripLine(live)).toBe('Live · 3 recommended items');
    expect(stripLine({ ...live, missingRecommended: [] })).toBe('Live');
    expect(stripLine({ ...live, missingRecommended: ['Address'] })).toBe('Live · 1 recommended item');
  });
  it('offers one action: start a prospect, continue at the first incomplete step, go live when nothing required is missing, nothing once live', () => {
    expect(stripAction(state(harbourview()))).toEqual({ label: 'Continue setup', step: 3 });
    // Start onboarding moves the status first, then opens the first incomplete step (not always step 1).
    expect(stripAction(state(harbourview(), { status: 'prospect' }))).toEqual({ label: 'Start onboarding', step: 3 });
    expect(stripAction(state(harbourview().map((i) => (i.required ? { ...i, done: true } : i))))).toEqual({ label: 'Go live', step: 6 });
    expect(stripAction(state(harbourview(), { live: true, status: 'complete' }))).toBeNull();
  });
});

describe('the list column and the ticket form\'s words', () => {
  it('reads Live, Prospect or the percentage of required items done', () => {
    expect(setupCell({ live: true, statusKey: 'active', setupPct: 100 })).toEqual({ text: 'Live', tone: 'good' });
    expect(setupCell({ live: false, statusKey: 'prospect', setupPct: 0 })).toEqual({ text: 'Prospect', tone: 'muted' });
    expect(setupCell({ live: false, statusKey: 'onboarding', setupPct: 62 })).toEqual({ text: '62%', tone: 'bad' });
    expect(setupCell({ live: false, statusKey: 'onboarding', setupPct: 88 })).toEqual({ text: '88%', tone: 'warn' });
  });
  it('names the state of a customer that is not live from the fields=min row, and nothing for a live one', () => {
    expect(customerStateWords({ statusKey: 'onboarding', onboardingCompletedAt: null })).toBe('is still being set up');
    expect(customerStateWords({ statusKey: 'prospect', onboardingCompletedAt: null })).toBe('is a prospect, not yet onboarding');
    // A stamped prospect is still not live: the status key decides.
    expect(customerStateWords({ statusKey: 'prospect', onboardingCompletedAt: '2026-01-01T00:00:00Z' })).toBe('is a prospect, not yet onboarding');
    expect(customerStateWords({ statusKey: 'active', onboardingCompletedAt: '2026-01-01T00:00:00Z' })).toBeNull();
    expect(customerStateWords({ live: true })).toBeNull();
  });
});

describe('the go-live gate', () => {
  const draft = { id: 'k1', number: 'CTR-2026-0023', name: 'Managed Services', startDate: '2026-02-01' };
  const ready = harbourview().map((i) => (['approver', 'contract_services'].includes(i.key) ? { ...i, done: true } : i));
  it('activates the sole draft, or the named one, and nothing while a live contract already covers', () => {
    expect(goLiveActivates(state(ready, { activatable: draft, contracts: { covering: [], drafts: [draft] } }))?.number).toBe('CTR-2026-0023');
    expect(goLiveActivates(state(ready, { activatable: null, contracts: { covering: [], drafts: [draft, { ...draft, id: 'k2' }] } }), 'k2')?.id).toBe('k2');
    expect(goLiveActivates(state(ready, { activatable: null, contracts: { covering: [draft], drafts: [] } }))).toBeNull();
  });
  it('does not block on "Active contract" while the go-live will activate a draft, but keeps every other required item', () => {
    const withDraft = state(ready, { activatable: draft, contracts: { covering: [], drafts: [draft] } });
    expect(goLiveBlocking(withDraft)).toEqual([]);
    const noDraft = state(ready, { activatable: null, contracts: { covering: [], drafts: [] } });
    expect(goLiveBlocking(noDraft).map((i) => i.key)).toEqual(['contract']);
    const twoDrafts = state(harbourview(), { activatable: null, contracts: { covering: [], drafts: [draft, { ...draft, id: 'k2' }] } });
    expect(goLiveBlocking(twoDrafts).map((i) => i.key)).toEqual(['approver', 'contract', 'contract_services']);
    expect(goLiveBlocking(twoDrafts, 'k2').map((i) => i.key)).toEqual(['approver', 'contract_services']);
    expect(goLiveBlocking(state(harbourview(), { live: true }))).toEqual([]);
  });

  it('prefills the escalation matrix with the primary contact at level 1 and the level 2 escalation contact; nothing without contacts', () => {
    const c = (id: string, extra: Partial<{ title: string | null; isPrimary: boolean; isActive: boolean; escalationLevel: number | null }> = {}) => ({ id, title: null, isPrimary: false, isActive: true, escalationLevel: null, ...extra });
    expect(suggestedMatrix([])).toEqual([]);
    expect(suggestedMatrix([c('p', { isPrimary: true, title: 'IT Manager' }), c('e2', { escalationLevel: 2, title: 'CIO' }), c('gone', { escalationLevel: 2, isActive: false })])).toEqual([
      { level: 1, name: 'Customer: IT Manager', contactId: 'p', afterMinutes: 60 },
      { level: 2, name: 'Customer: CIO', contactId: 'e2', afterMinutes: 240 },
    ]);
    expect(suggestedMatrix([c('e1', { escalationLevel: 1 })])).toEqual([{ level: 1, name: 'Customer: Primary contact', contactId: 'e1', afterMinutes: 60 }]);
  });
});
