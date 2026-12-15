import { ticketCreationMissing, ticketCreationRequiredFields, type Enforcement, type EnforcementKey, type EnforcementMissing, type TicketCreationContext, type TicketCreationDraft, type TicketType } from '@itsm/shared';

/**
 * The staff ticket form's creation rules, pure: what the form holds becomes the draft and the context the shared
 * `ticketCreationMissing` reads, so the required marks, the disabled Create and the "Missing: …" line under it are the
 * refusal the API would send, computed before the request. The domain is derived as `createTicket` derives it (the
 * category's domain, else the chosen service's, `general` when neither says); `priorityGiven` is the form's explicit
 * priority or the catalog item's default, never the matrix (on an incident the matrix is the point of the rule).
 */

/** The fields of the form the rules read (the page's `FormState` is wider; this is the slice). */
export interface CreationForm {
  type: TicketType;
  customerId: string;
  title: string;
  description: string;
  categoryId: string;
  subcategoryId: string;
  impactId: string;
  urgencyId: string;
  priorityId: string;
  securitySeverityId: string;
  requesterContactId: string;
  requesterUserId: string;
  catalogItemId: string;
  serviceId: string;
  formData: Record<string, unknown>;
}

/** What the page knows beyond the form's values: who is typing, what the chosen nodes say, what the item carries. */
export interface CreationFacts {
  /** A customer (portal) user: exempt from every creation rule (the portal keeps `portal.issue_form.*`). */
  isCustomer: boolean;
  /** The chosen classification's domain (`general`, `noc`, `soc`, …), null while unknown. */
  categoryDomain: string | null;
  /** The chosen classification is a service area alone (a root), which never counts as classified. */
  categoryIsRoot: boolean;
  /** The chosen service's domain from the lookups, null while none is chosen. */
  serviceDomain: string | null;
  /** The request's catalog item, once loaded. */
  catalogItem: { ticketCategoryId: string | null; defaultPriorityId: string | null } | null;
}

const nn = (v: string) => (v ? v : null);

/** The domain the Security severity rule reads: the category's, else the service's, else `general` (as the API). */
export function derivedDomain(facts: Pick<CreationFacts, 'categoryDomain' | 'serviceDomain'>): string {
  const fromCategory = facts.categoryDomain ?? 'general';
  if (fromCategory !== 'general') return fromCategory;
  return facts.serviceDomain ?? 'general';
}

/** True when a catalog form carries at least one answer (the Details field included), which stands in for the description. */
export const formFilled = (formData: Record<string, unknown> | undefined) => Object.values(formData ?? {}).some((v) => v !== undefined && v !== null && v !== '' && v !== false);

/** The draft and the context `ticketCreationMissing` reads, from the form and the facts. */
export function creationDraftOf(form: CreationForm, facts: CreationFacts, enf: Enforcement): { draft: TicketCreationDraft; ctx: TicketCreationContext } {
  const item = form.type === 'request' && form.catalogItemId ? facts.catalogItem : null;
  const draft: TicketCreationDraft = {
    categoryId: nn(form.categoryId),
    categoryIsRoot: !!form.categoryId && facts.categoryIsRoot,
    subcategoryId: nn(form.subcategoryId),
    impactId: nn(form.impactId),
    urgencyId: nn(form.urgencyId),
    requesterContactId: nn(form.requesterContactId),
    requesterUserId: nn(form.requesterUserId),
    description: form.description.trim() || null,
    securitySeverityId: nn(form.securitySeverityId),
  };
  const ctx: TicketCreationContext = {
    type: form.type,
    source: 'ui',
    raisedBy: null,
    isCustomer: facts.isCustomer,
    domain: derivedDomain(facts),
    priorityGiven: !!form.priorityId || !!item?.defaultPriorityId,
    itemCategoryId: item?.ticketCategoryId ?? null,
    itemFormFilled: !!item && formFilled(form.formData),
    descriptionMinChars: enf['enforcement.ticket_description_min_chars'],
  };
  return { draft, ctx };
}

/** The rules the draft still fails, with the fields and their words (the API's `details.rules`). */
export function creationMissing(enf: Enforcement, form: CreationForm, facts: CreationFacts): EnforcementMissing[] {
  const { draft, ctx } = creationDraftOf(form, facts, enf);
  return ticketCreationMissing(enf, draft, ctx);
}

/** Field → the rule that marks it required for this type and context (the form's marks, from an empty draft). */
export function requiredFields(enf: Enforcement, form: CreationForm, facts: CreationFacts): Partial<Record<keyof TicketCreationDraft, EnforcementKey>> {
  const { ctx } = creationDraftOf(form, facts, enf);
  const out: Partial<Record<keyof TicketCreationDraft, EnforcementKey>> = {};
  for (const { rule, fields } of ticketCreationRequiredFields(enf, ctx)) for (const f of fields) out[f as keyof TicketCreationDraft] = rule;
  return out;
}

/** Whether a field carries a mark (`requiredFields` keyed by the first field of each pair: the two requester columns are one mark). */
export const isRequired = (marks: Partial<Record<keyof TicketCreationDraft, EnforcementKey>>, field: keyof TicketCreationDraft) => !!marks[field];

/** What the rest of the form needs before the rules are even asked: the columns the API cannot do without. */
export interface SchemaBlockers {
  /** The request's catalog item is chosen and its form (own, or the one Details field) is complete. */
  formComplete: boolean;
}

/**
 * Everything that keeps Create disabled, in the words of the line under the button: the schema's own needs first (a
 * customer, a title), then the rules' missing fields in registry order, each word once.
 */
export function createBlockers(enf: Enforcement, form: CreationForm, facts: CreationFacts, schema: SchemaBlockers): string[] {
  const words: string[] = [];
  if (!form.customerId) words.push('a customer');
  if (form.title.trim().length < 3) words.push('a title');
  if (form.type === 'request' && form.catalogItemId && !schema.formComplete) words.push("the request type's form");
  for (const m of creationMissing(enf, form, facts)) for (const label of m.labels) if (!words.includes(label)) words.push(label);
  return words;
}

/** The slice of a contact the default-requester rule reads. */
export interface RequesterContactLite {
  id: string;
  siteId: string | null;
  isPrimary: boolean;
}

/**
 * The requester the form proposes once the customer is known (D46, P16): with a site picked and contacts linked to it,
 * that site's primary contact, else the site's first contact; otherwise the customer's primary contact; nothing when
 * the customer has no primary (the desk picks or adds one). The list arrives primary first, then by name.
 */
export function defaultRequesterContact(contacts: readonly RequesterContactLite[], siteId: string | null | undefined): string | null {
  if (siteId) {
    const atSite = contacts.filter((c) => c.siteId === siteId);
    if (atSite.length) return (atSite.find((c) => c.isPrimary) ?? atSite[0]!).id;
  }
  return contacts.find((c) => c.isPrimary)?.id ?? null;
}
