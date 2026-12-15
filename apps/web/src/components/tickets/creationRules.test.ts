import { describe, it, expect } from 'vitest';
import { enforcementDefaults, enforcementOf, type Enforcement } from '@itsm/shared';
import { creationDraftOf, creationMissing, createBlockers, defaultRequesterContact, derivedDomain, requiredFields, type CreationFacts, type CreationForm } from './creationRules';

/**
 * The staff ticket form's creation rules, pinned without a DOM: which fields the marks sit on per type, what the line
 * under Create says, how the domain is derived, how a catalog item stands in. The words are the shared registry's, so
 * they are the API's refusal too.
 */

const ENF: Enforcement = enforcementDefaults();
const relaxed = (over: Record<string, unknown>) => enforcementOf({ ...Object.fromEntries(Object.entries(ENF)), ...over });

const form = (over: Partial<CreationForm> = {}): CreationForm => ({ type: 'incident', customerId: 'c1', title: 'VPN drops', description: 'Since this morning the VPN drops every ten minutes', categoryId: 'cat-vpn', subcategoryId: '', impactId: 'i-med', urgencyId: 'u-high', priorityId: '', securitySeverityId: '', requesterContactId: 'k1', requesterUserId: '', catalogItemId: '', serviceId: '', formData: {}, ...over });
const facts = (over: Partial<CreationFacts> = {}): CreationFacts => ({ isCustomer: false, categoryDomain: 'noc', categoryIsRoot: false, serviceDomain: null, catalogItem: null, ...over });
const empty = form({ title: '', description: '', categoryId: '', impactId: '', urgencyId: '', requesterContactId: '' });

describe('the marks per type (requiredFields)', () => {
  it('an incident marks classification, impact, urgency, the requester and the description', () => {
    expect(requiredFields(ENF, empty, facts())).toEqual({ categoryId: 'enforcement.ticket_classification_required', impactId: 'enforcement.ticket_impact_urgency_required', urgencyId: 'enforcement.ticket_impact_urgency_required', requesterContactId: 'enforcement.ticket_requester_required', requesterUserId: 'enforcement.ticket_requester_required', description: 'enforcement.ticket_description_required' });
  });
  it('a problem and a change mark classification and the description only (no requester, no impact under incidents_requests)', () => {
    for (const type of ['problem', 'change'] as const) {
      expect(Object.keys(requiredFields(ENF, form({ ...empty, type }), facts())).sort()).toEqual(['categoryId', 'description']);
    }
    expect(Object.keys(requiredFields(relaxed({ 'enforcement.ticket_impact_urgency_required': 'all' }), form({ ...empty, type: 'change' }), facts())).sort()).toEqual(['categoryId', 'description', 'impactId', 'urgencyId']);
  });
  it('a request without an item marks the same as an incident; with an item the classification, impact and urgency marks go', () => {
    expect(Object.keys(requiredFields(ENF, form({ ...empty, type: 'request' }), facts())).sort()).toEqual(['categoryId', 'description', 'impactId', 'requesterContactId', 'requesterUserId', 'urgencyId']);
    const withItem = requiredFields(ENF, form({ ...empty, type: 'request', catalogItemId: 'item1' }), facts({ catalogItem: { ticketCategoryId: 'cat-m365', defaultPriorityId: 'p3' } }));
    expect(Object.keys(withItem).sort()).toEqual(['description', 'requesterContactId', 'requesterUserId']);
  });
  it('the leaf value marks the type too; the mark on the Security severity follows the derived domain', () => {
    expect(requiredFields(relaxed({ 'enforcement.ticket_classification_required': 'leaf' }), empty, facts())).toMatchObject({ subcategoryId: 'enforcement.ticket_classification_required' });
    // A request's leaf is its catalog item and its picker offers no leaf column: under `leaf` it still stops at the category.
    expect(requiredFields(relaxed({ 'enforcement.ticket_classification_required': 'leaf' }), form({ ...empty, type: 'request' }), facts()).subcategoryId).toBeUndefined();
    expect(requiredFields(relaxed({ 'enforcement.ticket_classification_required': 'leaf' }), form({ ...empty, type: 'request' }), facts()).categoryId).toBe('enforcement.ticket_classification_required');
    expect(requiredFields(relaxed({ 'enforcement.ticket_classification_required': 'leaf' }), form({ ...empty, type: 'change' }), facts())).toMatchObject({ subcategoryId: 'enforcement.ticket_classification_required' });
    expect(requiredFields(ENF, empty, facts({ categoryDomain: 'soc' }))).toMatchObject({ securitySeverityId: 'enforcement.security_severity_required' });
    expect(requiredFields(ENF, empty, facts({ categoryDomain: 'general', serviceDomain: 'soc' }))).toMatchObject({ securitySeverityId: 'enforcement.security_severity_required' });
    expect(requiredFields(ENF, empty, facts({ categoryDomain: 'noc', serviceDomain: 'soc' })).securitySeverityId).toBeUndefined();
  });
  it('a customer user and a relaxed registry mark nothing', () => {
    expect(requiredFields(ENF, empty, facts({ isCustomer: true }))).toEqual({});
    const none = relaxed({ 'enforcement.ticket_classification_required': 'none', 'enforcement.ticket_impact_urgency_required': 'none', 'enforcement.ticket_requester_required': false, 'enforcement.ticket_description_required': false, 'enforcement.security_severity_required': false });
    expect(requiredFields(none, empty, facts({ categoryDomain: 'soc' }))).toEqual({});
  });
});

describe('the domain and the draft (creationDraftOf)', () => {
  it('derives the domain as the API does: the category, else the service, else general', () => {
    expect(derivedDomain({ categoryDomain: 'soc', serviceDomain: 'noc' })).toBe('soc');
    expect(derivedDomain({ categoryDomain: 'general', serviceDomain: 'soc' })).toBe('soc');
    expect(derivedDomain({ categoryDomain: null, serviceDomain: null })).toBe('general');
  });
  it('a root alone is flagged, blanks become null, the priority counts as given from the form or the item', () => {
    const { draft, ctx } = creationDraftOf(form({ categoryId: 'root-net', impactId: '' }), facts({ categoryIsRoot: true }), ENF);
    expect(draft).toMatchObject({ categoryId: 'root-net', categoryIsRoot: true, impactId: null, requesterUserId: null });
    expect(ctx).toMatchObject({ type: 'incident', source: 'ui', isCustomer: false, domain: 'noc', priorityGiven: false, itemCategoryId: null, itemFormFilled: false, descriptionMinChars: 10 });
    expect(creationDraftOf(form({ priorityId: 'p2' }), facts(), ENF).ctx.priorityGiven).toBe(true);
    const item = creationDraftOf(form({ type: 'request', catalogItemId: 'item1', formData: { details: 'New laptop' } }), facts({ catalogItem: { ticketCategoryId: 'cat-eu', defaultPriorityId: 'p3' } }), ENF);
    expect(item.ctx).toMatchObject({ priorityGiven: true, itemCategoryId: 'cat-eu', itemFormFilled: true });
    // An item on a non-request type is ignored (the page clears it, the rules never read it).
    expect(creationDraftOf(form({ type: 'incident', catalogItemId: 'item1' }), facts({ catalogItem: { ticketCategoryId: 'cat-eu', defaultPriorityId: 'p3' } }), ENF).ctx.itemCategoryId).toBeNull();
  });
});

describe('what Create waits for (creationMissing, createBlockers)', () => {
  it('a complete incident passes; each gap names its rule and its words', () => {
    expect(creationMissing(ENF, form(), facts())).toEqual([]);
    const gaps = creationMissing(ENF, form({ categoryId: '', impactId: '', requesterContactId: '', description: 'short' }), facts());
    expect(gaps.map((g) => g.rule)).toEqual(['enforcement.ticket_classification_required', 'enforcement.ticket_impact_urgency_required', 'enforcement.ticket_requester_required', 'enforcement.ticket_description_required']);
    expect(gaps.map((g) => g.labels)).toEqual([['classification'], ['impact'], ['a requester'], ['a description']]);
  });
  it('a root alone does not classify; an incident with an explicit priority still needs the matrix; a request with an item passes on the item', () => {
    expect(creationMissing(ENF, form({ categoryId: 'root-net' }), facts({ categoryIsRoot: true })).map((g) => g.rule)).toEqual(['enforcement.ticket_classification_required']);
    expect(creationMissing(ENF, form({ impactId: '', urgencyId: '', priorityId: 'p2' }), facts()).map((g) => g.rule)).toEqual(['enforcement.ticket_impact_urgency_required']);
    expect(creationMissing(ENF, form({ type: 'request', catalogItemId: 'item1', categoryId: '', impactId: '', urgencyId: '', description: '', formData: { details: 'Please create the mailbox' } }), facts({ catalogItem: { ticketCategoryId: 'cat-m365', defaultPriorityId: 'p3' } }))).toEqual([]);
  });
  it('the minimum length is the companion key; a SOC domain asks the severity; a customer user is asked nothing', () => {
    expect(creationMissing(relaxed({ 'enforcement.ticket_description_min_chars': 60 }), form(), facts()).map((g) => g.rule)).toEqual(['enforcement.ticket_description_required']);
    expect(creationMissing(ENF, form(), facts({ categoryDomain: 'general', serviceDomain: 'soc' })).map((g) => g.labels)).toEqual([['security severity']]);
    expect(creationMissing(ENF, form({ categoryId: '', description: '' }), facts({ isCustomer: true }))).toEqual([]);
  });
  it('the line under Create names the schema needs first, then the rules, each word once', () => {
    expect(createBlockers(ENF, form({ customerId: '', title: 'ab', categoryId: '', requesterContactId: '' }), facts(), { formComplete: true })).toEqual(['a customer', 'a title', 'classification', 'a requester']);
    expect(createBlockers(ENF, form({ type: 'request', catalogItemId: 'item1', description: '', categoryId: '', impactId: '', urgencyId: '' }), facts({ catalogItem: { ticketCategoryId: 'cat-eu', defaultPriorityId: 'p3' } }), { formComplete: false })).toEqual(["the request type's form", 'a description']);
    expect(createBlockers(ENF, form(), facts(), { formComplete: true })).toEqual([]);
  });
});

describe('the proposed requester (defaultRequesterContact)', () => {
  const contacts = [
    { id: 'k-primary', siteId: null, isPrimary: true },
    { id: 'k-blr-a', siteId: 'blr', isPrimary: false },
    { id: 'k-blr-b', siteId: 'blr', isPrimary: false },
    { id: 'k-del', siteId: 'del', isPrimary: false },
  ];
  it('the primary contact without a site; the site\'s first (or primary) contact with one; nothing without a primary', () => {
    expect(defaultRequesterContact(contacts, null)).toBe('k-primary');
    expect(defaultRequesterContact(contacts, 'blr')).toBe('k-blr-a');
    expect(defaultRequesterContact([...contacts, { id: 'k-blr-p', siteId: 'blr', isPrimary: true }], 'blr')).toBe('k-blr-p');
    // A site with no contact of its own falls back to the customer's primary.
    expect(defaultRequesterContact(contacts, 'mum')).toBe('k-primary');
    expect(defaultRequesterContact(contacts.filter((c) => !c.isPrimary), null)).toBeNull();
    expect(defaultRequesterContact([], 'blr')).toBeNull();
  });
});
