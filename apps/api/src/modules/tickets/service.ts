import { eq, and, inArray, asc, desc, sql } from 'drizzle-orm';
import { waitingOnLabels, WORKING_STATUS_KEYS, creationWhat, enforcementFieldLabels, ENFORCEMENT_RULES, impactUrgencyApplies, ticketCreationMissing, stateMissing, knownErrorFlagMissing, type Enforcement, type StatusCategory, type TicketStateView, type EnforcementKey, type TicketType, type WaitingOn } from '@itsm/shared';
import { loadEnforcement, refuseCreation, refuseMissing, refuseRules } from '@/modules/config/enforcement';
import { schema } from '@/db/client';
import type { Ctx } from '@/core/context';
import { enqueue } from '@/jobs/queues';
import { ForbiddenError, NotFoundError, ValidationError } from '@/core/errors';
import { diffChanges } from '@/core/audit';
import { applySlas, markAcknowledged, slaSummary, worstSla, fulfilmentView } from '@/modules/sla/engine';
import type { RiskLevel } from '@/modules/sla/risk';
import type { Sentiment } from '@/modules/ai/sentiment';
import { nextTicketNumber } from './numbers';
import { withReservedFlags } from './closable';
import { ticketPathLabels } from './classification';
import { classifyScope, contractForTicket } from './scope';
import { assertCustomerLive, customerHasContractInTerm, nextCoveringContractStart } from '@/modules/customers/onboarding';
import { evaluateAssignment } from './assignment';
import { declareCore, commanderDefaulted, userNames } from './major';
import { notifyTicketEvent } from './notify';
import { escalateManually, escalationHistory } from './escalation';
import { decorateApprovals, startApproval } from './approvals';
import { effectiveFormSchema, DETAILS_FIELD } from '@/modules/catalog/service';
import { changeStatusCore, flagKnownError, statusByKey, applicableStatuses, customerHasRegister, stateRulesMayApply, RESOLVE_KEY, REOPEN_KEY } from './status';
import { loadLifecycleSettings, loadRequestRouting } from './settings';
import { loadPauseRule } from '@/modules/sla/pause';
import type { SlaMetricSummary } from '@/modules/sla/engine';
import {
  type TicketRow,
  type OptionRow,
  TYPE_LABEL,
  actorOf,
  addActivity,
  defaultStatusFor,
  isCustomerUser,
  isWait,
  loadTicket,
  optionById,
  optionByKey,
  optionMap,
  optionsOfType,
  reloadTicket,
  requireAction,
  requireClassification,
  requireOption,
  statusApplies,
  toLabel,
  userIdOf,
} from './common';
import type { CreateTicketInput, UpdateTicketInput, ChangeDetailsInput, ProblemDetailsInput } from './schemas';
import { loadTemplate, recordConflicts, detectConflicts, assertWindowAllowed, canAssessRisk, type TemplateRow as ChangeTemplateRow } from '@/modules/changes/service';
import { ticketSurveyEmbed } from '@/modules/surveys/service';

// ---------------------------------------------------------------- helpers

async function priorityFromMatrix(ctx: Ctx, impactId: string | null | undefined, urgencyId: string | null | undefined): Promise<string | null> {
  if (!impactId || !urgencyId) return null;
  const [cell] = await ctx.tx.select().from(schema.priorityMatrix).where(and(eq(schema.priorityMatrix.impactId, impactId), eq(schema.priorityMatrix.urgencyId, urgencyId))).limit(1);
  return cell?.priorityId ?? null;
}

async function defaultOption(ctx: Ctx, type: string): Promise<OptionRow | null> {
  const all = await optionsOfType(ctx.tx, type);
  return all.find((o) => o.isDefault && o.isActive) ?? null;
}

/** Refuses a site, contact, contract, CI, asset or parent ticket of another customer (creation, edits and the portal's preview all run it). */
export async function assertCustomerEntities(ctx: Ctx, customerId: string, input: { siteId?: string | null; requesterContactId?: string | null; primaryCiId?: string | null; primaryAssetId?: string | null; ciIds?: string[]; assetIds?: string[]; parentTicketId?: string | null; contractId?: string | null }) {
  if (input.siteId) {
    const [s] = await ctx.tx.select({ customerId: schema.sites.customerId }).from(schema.sites).where(eq(schema.sites.id, input.siteId)).limit(1);
    if (!s || s.customerId !== customerId) throw new ValidationError('Site does not belong to the customer');
  }
  if (input.requesterContactId) {
    const [c] = await ctx.tx.select({ customerId: schema.contacts.customerId }).from(schema.contacts).where(eq(schema.contacts.id, input.requesterContactId)).limit(1);
    if (!c || c.customerId !== customerId) throw new ValidationError('Contact does not belong to the customer');
  }
  if (input.contractId) {
    const [c] = await ctx.tx.select({ customerId: schema.contracts.customerId }).from(schema.contracts).where(eq(schema.contracts.id, input.contractId)).limit(1);
    if (!c || c.customerId !== customerId) throw new ValidationError('Contract does not belong to the customer');
  }
  const ciIds = [...new Set([...(input.ciIds ?? []), ...(input.primaryCiId ? [input.primaryCiId] : [])])];
  if (ciIds.length) {
    const rows = await ctx.tx.select({ id: schema.cis.id, customerId: schema.cis.customerId }).from(schema.cis).where(inArray(schema.cis.id, ciIds));
    if (rows.length !== ciIds.length || rows.some((r) => r.customerId !== customerId)) throw new ValidationError('One or more configuration items do not belong to the customer');
  }
  const assetIds = [...new Set([...(input.assetIds ?? []), ...(input.primaryAssetId ? [input.primaryAssetId] : [])])];
  if (assetIds.length) {
    const rows = await ctx.tx.select({ id: schema.assets.id, customerId: schema.assets.customerId }).from(schema.assets).where(inArray(schema.assets.id, assetIds));
    if (rows.length !== assetIds.length || rows.some((r) => r.customerId !== customerId)) throw new ValidationError('One or more assets do not belong to the customer');
  }
  if (input.parentTicketId) {
    const [p] = await ctx.tx.select({ customerId: schema.tickets.customerId }).from(schema.tickets).where(eq(schema.tickets.id, input.parentTicketId)).limit(1);
    if (!p || p.customerId !== customerId) throw new ValidationError('Parent ticket does not belong to the customer');
  }
}

function validateFormData(formSchema: Record<string, unknown>[], formData: Record<string, unknown>) {
  const missing: string[] = [];
  for (const f of formSchema) {
    if (!f.required) continue;
    const v = formData[String(f.key)];
    if (v === undefined || v === null || v === '' || v === false) missing.push(String(f.label ?? f.key));
  }
  if (missing.length) throw new ValidationError(`Required form fields missing: ${missing.join(', ')}`, { missing });
}

// ---------------------------------------------------------------- create

/**
 * A request on an item without a form of its own carries its only free text in
 * the implicit Details field; that text is the ticket's description too, so the
 * notification, the ticket record and triage read it (an item with a real form
 * has no such field and keeps whatever description was given).
 */
function detailsAsDescription(catalog: typeof schema.catalogItems.$inferSelect | null, formData: Record<string, unknown> | undefined): string | undefined {
  if (!catalog || (catalog.formSchema as unknown[]).length) return undefined;
  const details = formData?.[DETAILS_FIELD.key];
  return typeof details === 'string' && details.trim() ? details.trim() : undefined;
}

export async function createTicket(ctx: Ctx, input: CreateTicketInput): Promise<TicketRow> {
  const customer = isCustomerUser(ctx);
  const customerId = customer ? ctx.user.customerId! : input.customerId;
  if (customer) {
    if (!ctx.can('portal:tickets', customerId)) throw new ForbiddenError('Missing permission: portal:tickets');
    if (input.type !== 'incident' && input.type !== 'request') throw new ForbiddenError('Customer users can only raise incidents and service requests');
  } else {
    ctx.require('tickets:create', customerId);
  }
  ctx.requireCustomer(customerId);
  const [cust] = await ctx.tx
    .select({ id: schema.customers.id, name: schema.customers.name, isActive: schema.customers.isActive, onboardingCompletedAt: schema.customers.onboardingCompletedAt, statusKey: schema.configOptions.key })
    .from(schema.customers)
    .leftJoin(schema.configOptions, eq(schema.configOptions.id, schema.customers.statusId))
    .where(eq(schema.customers.id, customerId))
    .limit(1);
  if (!cust) throw new NotFoundError('Customer');
  const enforcement = await loadEnforcement(ctx.tx);
  // A fixed rule (a deactivated customer takes no ticket on any path; deactivation is the door) and `customer_live_before_tickets`:
  // a customer still being set up, or a prospect, is refused on the portal door under `portal` and `all`, on the staff door under
  // `all`; under `portal` the staff ticket is created flagged (the Onboarding chip and the counter). Integrations and PM are exempt.
  const liveness = assertCustomerLive(cust, enforcement, { door: customer ? 'portal' : 'staff', exempt: ctx.source === 'integration' || input.raisedBy === 'pm' });
  await assertCustomerEntities(ctx, customerId, input);

  const type = input.type;
  let categoryId = input.categoryId ?? null;
  let subcategoryId = input.subcategoryId ?? null;
  let priorityId = input.priorityId ?? null;
  let serviceId = input.serviceId ?? null;
  let teamId = customer ? null : (input.assignedTeamId ?? null);
  let assigneeId = customer ? null : (input.assigneeId ?? null);
  let slaPolicyId = customer ? null : (input.slaPolicyId ?? null);
  let approvalWorkflowId: string | null = null;
  let catalog: typeof schema.catalogItems.$inferSelect | null = null;

  // Catalog item defaults (service requests)
  if (input.catalogItemId) {
    [catalog] = await ctx.tx.select().from(schema.catalogItems).where(eq(schema.catalogItems.id, input.catalogItemId)).limit(1);
    if (!catalog || !catalog.isActive) throw new NotFoundError('Catalog item');
    if (catalog.customerIds.length && !catalog.customerIds.includes(customerId)) throw new ValidationError('This catalog item is not available for the customer');
    if (customer && !catalog.portalVisible) throw new ForbiddenError('This catalog item is not available in the portal');
    // An item without a form of its own asks the one required Details field (N17), so no request arrives with only a summary.
    validateFormData(effectiveFormSchema(catalog.formSchema) as unknown as Record<string, unknown>[], input.formData ?? {});
    categoryId = categoryId ?? catalog.ticketCategoryId ?? null;
    priorityId = priorityId ?? catalog.defaultPriorityId ?? null;
    serviceId = serviceId ?? catalog.serviceId ?? null;
    slaPolicyId = slaPolicyId ?? catalog.slaPolicyId ?? null;
    approvalWorkflowId = catalog.approvalWorkflowId ?? null;
  }

  // Standard change templates: the plans are prefilled; a pre-approved template skips approval.
  let template: ChangeTemplateRow | null = null;
  if (type === 'change' && input.changeTemplateId) {
    template = await loadTemplate(ctx.tx, input.changeTemplateId, customerId);
    if (!template) throw new NotFoundError('Change template');
    categoryId = categoryId ?? template.categoryId ?? null;
    // The template classifies the change fully: its activity applies when the form left the leaf open and kept the template's category (a leaf must belong to its category).
    if (!subcategoryId && template.subcategoryId && categoryId === template.categoryId) subcategoryId = template.subcategoryId;
    serviceId = serviceId ?? template.serviceId ?? null;
  }
  // What the form sent wins over the template; the template fills the rest. A window inside a blackout is refused when the setting says so.
  let changeInput: NonNullable<CreateTicketInput['change']> = {};
  if (type === 'change') {
    const given = Object.fromEntries(Object.entries(input.change ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '')) as NonNullable<CreateTicketInput['change']>;
    const tpl = template ? { changeType: template.changeType as ChangeDetailsInput['changeType'], riskId: template.riskId, justification: template.justification, implementationPlan: template.implementationPlan, testPlan: template.testPlan, backoutPlan: template.backoutPlan, communicationPlan: template.communicationPlan, downtimeExpectedMinutes: template.downtimeExpectedMinutes } : {};
    changeInput = { ...tpl, ...given };
    if (changeInput.scheduledStart) await assertWindowAllowed(ctx, { customerId, changeType: changeInput.changeType ?? 'normal', start: changeInput.scheduledStart, end: changeInput.scheduledEnd ?? null });
  }

  // Validate option ids by type. The classification may stop at a root (the portal's "what is it about" without a catalog):
  // scope, routing, the path label and the dashboards read a root there; the resolve rules never count it as classified.
  const category = await requireClassification(ctx.tx, categoryId, { allowRoot: true });
  const subcategory = await requireOption(ctx.tx, 'ticket_subcategory', subcategoryId, 'subcategory');
  if (subcategory && category && subcategory.parentId && subcategory.parentId !== category.id) throw new ValidationError('Subcategory does not belong to the selected category');
  await requireOption(ctx.tx, 'ticket_impact', input.impactId, 'impact');
  await requireOption(ctx.tx, 'ticket_urgency', input.urgencyId, 'urgency');
  await requireOption(ctx.tx, 'security_severity', input.securitySeverityId, 'security severity');
  if (priorityId) await requireOption(ctx.tx, 'ticket_priority', priorityId, 'priority');

  // Priority: matrix when impact + urgency given, else explicit, else default. Whether one was given (explicit, or the item's default) is what the impact/urgency rule reads.
  const priorityGiven = !!priorityId;
  const matrixPriority = await priorityFromMatrix(ctx, input.impactId, input.urgencyId);
  if (matrixPriority && (!input.priorityId || customer)) priorityId = matrixPriority;
  if (!priorityId) priorityId = (await defaultOption(ctx, 'ticket_priority'))?.id ?? (await optionByKey(ctx.tx, 'ticket_priority', 'p3'))?.id ?? null;

  // Status
  let status: OptionRow;
  if (input.statusId && !customer) {
    const s = await requireOption(ctx.tx, 'ticket_status', input.statusId, 'status');
    if (!s || !statusApplies(s, type)) throw new ValidationError('Status does not apply to this ticket type');
    status = s;
  } else status = await defaultStatusFor(ctx.tx, type);

  // Source
  let sourceId = customer ? null : (input.sourceId ?? null);
  if (sourceId) await requireOption(ctx.tx, 'ticket_source', sourceId, 'source');
  if (!sourceId) sourceId = (await optionByKey(ctx.tx, 'ticket_source', customer ? 'portal' : ctx.source === 'integration' ? 'api' : ctx.source === 'ai' ? 'ai' : 'engineer'))?.id ?? (await defaultOption(ctx, 'ticket_source'))?.id ?? null;

  // Service → domain fallback; the category's domain wins (a root carries its domain like a category)
  let domain = category?.domain ?? 'general';
  if (domain === 'general' && serviceId) {
    const [svc] = await ctx.tx.select({ domain: schema.services.domain }).from(schema.services).where(eq(schema.services.id, serviceId)).limit(1);
    if (svc) domain = svc.domain;
  }
  if (domain === 'soc' && !customer && !ctx.can('soc:read', customerId) && !ctx.can('soc:manage', customerId)) {
    // Engineers without SOC access may still raise security tickets; they simply will not see them afterwards.
  }

  // The creation rules (Administration → Settings → Enforcement), read once and applied through the shared pure function the staff form
  // computes its marks from, so the refusal names what the form marks. A customer user keeps the portal's own rules; a preventive-maintenance
  // ticket is exempt; an integration is exempt from the classification and the requester (and from impact and urgency when it names a
  // priority); a catalog item satisfies the classification, the priority and the description of a request.
  const description = input.description ?? detailsAsDescription(catalog, input.formData) ?? template?.descriptionTemplate ?? null;
  const requesterUserId = customer ? ctx.user.id : (input.requesterUserId ?? null);
  const creationMissing = ticketCreationMissing(
    enforcement,
    { categoryId, categoryIsRoot: category?.type === 'ticket_service_area', subcategoryId, impactId: input.impactId, urgencyId: input.urgencyId, requesterContactId: input.requesterContactId, requesterUserId, description, securitySeverityId: input.securitySeverityId },
    { type, source: ctx.source, raisedBy: input.raisedBy ?? null, isCustomer: customer, domain, priorityGiven, itemCategoryId: catalog?.ticketCategoryId ?? null, itemFormFilled: !!catalog && Object.values(input.formData ?? {}).some((v) => v !== undefined && v !== null && v !== '' && v !== false), descriptionMinChars: enforcement['enforcement.ticket_description_min_chars'] },
  );
  refuseCreation(creationMissing, { what: creationWhat(type) });

  // Contract + scope
  const contractSel = await contractForTicket(ctx.tx, { customerId, serviceId, siteId: input.siteId });
  const contractId = (!customer && input.contractId) || contractSel?.contractId || null;
  const scope = await classifyScope(ctx.tx, { customerId, serviceId, siteId: input.siteId, ticketCategoryId: categoryId, primaryCiId: input.primaryCiId });
  // `customer_contract_before_tickets` (incidents and requests): the customer has no contract in force today → `warn` creates the ticket
  // flagged (the "No covering contract" chip and the counter), `refuse` answers 422 naming the start date when the only active contract has
  // not started; integrations and PM are exempt (alert tickets are counted instead). The rule reads the customer, not this ticket's service
  // or site: logging the call is the obligation; scope is chargeability.
  const noCoveringContract = (type === 'incident' || type === 'request') && enforcement['enforcement.customer_contract_before_tickets'] !== 'none' && !(await customerHasContractInTerm(ctx.tx, customerId));
  if (noCoveringContract && enforcement['enforcement.customer_contract_before_tickets'] === 'refuse' && ctx.source !== 'integration' && input.raisedBy !== 'pm') {
    const startsOn = await nextCoveringContractStart(ctx.tx, customerId);
    if (startsOn) throw new ValidationError(`${cust.name} has no active contract; its contract starts on ${startsOn}`, { rule: 'enforcement.customer_contract_before_tickets', missing: ['an active contract'], fields: ['contract'], contractStartsOn: startsOn, customerId });
    refuseMissing('enforcement.customer_contract_before_tickets', ['contract'], { name: cust.name });
  }
  const flags = { ...(liveness.flag ? { onboarding: true } : {}), ...(noCoveringContract ? { noCoveringContract: true } : {}) };

  // Routing. A request raised from a catalog item follows the item's fulfilment team: before the rules under `item_team_first`
  // (the default), after them under `rules_first`, where the item's team applies only when no rule matched (a customer-scoped
  // rule can then beat it; the service default, the contract team and the fallback never do). Without an item, or when the
  // item has no team, the rules decide, then the service default, the contract team and the fallback team of the settings.
  let assignmentSource: string | null = null;
  // Structured twin of `assignmentSource` for the record page: the rule's name, or the fallback, service or contract route.
  let routedBy: { routedBy: 'rule' | 'service' | 'contract' | 'fallback'; ruleName?: string; fallbackTeamKey?: string } | null = null;
  const itemTeamId = catalog?.teamId ?? null;
  const routing = await loadRequestRouting(ctx.tx);
  if (routing === 'item_team_first') teamId = teamId ?? itemTeamId;
  if (!teamId && !assigneeId) {
    const a = await evaluateAssignment(ctx.tx, { ticketType: type, categoryId, subcategoryId, serviceId, customerId, priorityId, domain, sourceId, contractTeamId: contractSel?.teamId ?? null });
    if (itemTeamId && a.source !== 'rule') {
      teamId = itemTeamId;
    } else {
      teamId = a.teamId;
      assigneeId = a.userId;
      // The timeline says "service desk (fallback)" while the Service Desk is the fallback team of the settings, "fallback team" once an administrator points the setting elsewhere.
      assignmentSource = a.source === 'rule' ? `rule "${a.ruleName}"` : a.source === 'fallback' ? (a.fallbackTeamKey === 'service_desk' ? 'service desk (fallback)' : 'fallback team') : a.source === 'none' ? null : a.source;
      if (a.source !== 'none') routedBy = { routedBy: a.source, ...(a.source === 'rule' && a.ruleName ? { ruleName: a.ruleName } : {}), ...(a.source === 'fallback' && a.fallbackTeamKey ? { fallbackTeamKey: a.fallbackTeamKey } : {}) };
    }
  }
  if (assigneeId) {
    const [u] = await ctx.tx.select({ id: schema.users.id, userType: schema.users.userType, status: schema.users.status }).from(schema.users).where(eq(schema.users.id, assigneeId)).limit(1);
    if (!u || u.userType !== 'msp' || u.status !== 'active') throw new ValidationError('Assignee must be an active MSP user');
  }
  // A ticket created straight into a later status (working, resolved, closed, cancelled, a change's Scheduled or Implementing) meets the
  // per-state rules as if it had moved there from nowhere: the same shared `stateMissing` the status core runs, so a statusId is no
  // door around them. Nothing is carried yet (no codes, notes or tasks); a pre-approved template's change counts as approved.
  if (!customer && stateRulesMayApply(status)) {
    const priority = priorityId ? await optionById(ctx.tx, priorityId) : null;
    const view: TicketStateView = {
      type,
      assignedTeamId: teamId,
      assigneeId,
      categoryId,
      categoryIsRoot: category?.type === 'ticket_service_area',
      subcategoryId,
      priorityLevel: priority?.level ?? null,
      primaryCiId: input.primaryCiId ?? null,
      primaryAssetId: input.primaryAssetId ?? null,
      ciCount: input.ciIds?.length ?? 0,
      assetCount: input.assetIds?.length ?? 0,
      customerHasRegister: await customerHasRegister(ctx.tx, customerId),
      openTaskCount: 0,
      approvalStatus: template?.skipApproval ? 'not_required' : null,
      changeType: type === 'change' ? (changeInput.changeType ?? 'normal') : null,
      resolutionCodeId: null,
      resolutionNotes: null,
      implementationNotes: type === 'change' ? (changeInput.implementationNotes ?? null) : null,
      closureCodeId: null,
      // The change record as the input gives it (a template's plans are already merged in); no CAB slot, no risk level and no review exist yet.
      changeTemplateId: template?.id ?? null,
      riskLevel: null,
      implementationPlan: changeInput.implementationPlan ?? null,
      testPlan: changeInput.testPlan ?? null,
      backoutPlan: changeInput.backoutPlan ?? null,
      communicationPlan: changeInput.communicationPlan ?? null,
      scheduledStart: changeInput.scheduledStart ?? null,
      scheduledEnd: changeInput.scheduledEnd ?? null,
      cabMeetingId: null,
      cabDecision: null,
      actualStart: changeInput.actualStart ?? null,
      actualEnd: changeInput.actualEnd ?? null,
      pirOutcome: changeInput.pirOutcome ?? null,
      pirNotes: changeInput.pirNotes ?? null,
      rootCause: input.problem?.rootCause ?? null,
      workaround: input.problem?.workaround ?? null,
      permanentFix: input.problem?.permanentFix ?? null,
      fixChangeId: null,
      // Created flagged: the review-before-close row reads the flag (a ticket created straight into Closed as major has no review).
      isMajor: !customer && type === 'incident' && !!input.isMajor && ctx.can('tickets:major', customerId),
      majorReviewDone: false,
    };
    refuseRules(stateMissing(enforcement, view, { fromCategory: null, toCategory: status.statusCategory as StatusCategory | null, toKey: status.key }), { number: creationWhat(type) });
  }

  const now = new Date();
  const number = await nextTicketNumber(ctx.tx, type);
  const [ticket] = await ctx.tx
    .insert(schema.tickets)
    .values({
      number,
      type,
      customerId,
      siteId: input.siteId ?? null,
      contractId,
      serviceId,
      title: input.title,
      description,
      categoryId,
      subcategoryId,
      priorityId,
      impactId: input.impactId ?? null,
      urgencyId: input.urgencyId ?? null,
      statusId: status.id,
      sourceId,
      domain,
      assignedTeamId: teamId,
      assigneeId,
      requesterUserId,
      requesterContactId: input.requesterContactId ?? null,
      primaryCiId: input.primaryCiId ?? null,
      primaryAssetId: input.primaryAssetId ?? null,
      scopeStatus: scope.status,
      scopeContractId: scope.contractId,
      scopeItemId: scope.scopeItemId,
      scopeNote: scope.reason,
      slaPolicyId,
      catalogItemId: catalog?.id ?? null,
      formData: input.formData ?? {},
      parentTicketId: input.parentTicketId ?? null,
      securitySeverityId: input.securitySeverityId ?? null,
      isMajor: !customer && type === 'incident' && !!input.isMajor && ctx.can('tickets:major', customerId),
      externalRef: input.externalRef ?? null,
      tags: input.tags ?? [],
      customFields: withReservedFlags(input.customFields, flags),
      acknowledgedAt: assigneeId ? now : null,
      createdBy: userIdOf(ctx),
      updatedBy: userIdOf(ctx),
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    })
    .returning();

  // Affected CIs / assets
  const ciIds = [...new Set([...(input.ciIds ?? []), ...(input.primaryCiId ? [input.primaryCiId] : [])])];
  if (ciIds.length) await ctx.tx.insert(schema.ticketCis).values(ciIds.map((ciId) => ({ ticketId: ticket.id, ciId, customerId, role: ciId === input.primaryCiId ? 'primary' : 'affected' }))).onConflictDoNothing();
  const assetIds = [...new Set([...(input.assetIds ?? []), ...(input.primaryAssetId ? [input.primaryAssetId] : [])])];
  if (assetIds.length) await ctx.tx.insert(schema.ticketAssets).values(assetIds.map((assetId) => ({ ticketId: ticket.id, assetId, customerId }))).onConflictDoNothing();

  // Watchers: explicit + creator (MSP) so they hear about updates
  const watcherIds = new Set<string>(customer ? [] : (input.watcherIds ?? []));
  if (watcherIds.size) await ctx.tx.insert(schema.ticketWatchers).values([...watcherIds].map((userId) => ({ ticketId: ticket.id, userId, customerId }))).onConflictDoNothing();

  // Type extensions
  if (type === 'change') {
    const c = changeInput;
    await ctx.tx.insert(schema.changeDetails).values({ ticketId: ticket.id, customerId, changeType: c.changeType ?? 'normal', riskId: c.riskId ?? (await defaultOption(ctx, 'change_risk'))?.id ?? null, riskAssessment: c.riskAssessment ?? null, impactAssessment: c.impactAssessment ?? null, justification: c.justification ?? null, implementationPlan: c.implementationPlan ?? null, testPlan: c.testPlan ?? null, backoutPlan: c.backoutPlan ?? null, communicationPlan: c.communicationPlan ?? null, scheduledStart: c.scheduledStart ?? null, scheduledEnd: c.scheduledEnd ?? null, downtimeExpectedMinutes: c.downtimeExpectedMinutes ?? null, cabNotes: c.cabNotes ?? null, templateId: template?.id ?? null });
    if (template?.skipApproval) {
      await ctx.tx.update(schema.tickets).set({ approvalStatus: 'not_required' }).where(eq(schema.tickets.id, ticket.id));
      await addActivity(ctx, ticket, { type: 'approval', summary: `Pre-approved standard change (template "${template.name}")`, data: { templateId: template.id }, customerVisible: false });
    }
  } else if (type === 'problem') {
    const p = input.problem ?? {};
    // Created flagged: the known-error rules (root cause, workaround) apply as they do to the flag later; the ticket then moves to Known Error below.
    if (p.isKnownError) refuseRules(knownErrorFlagMissing(enforcement, { rootCause: p.rootCause ?? null, workaround: p.workaround ?? null }), { number: creationWhat(type) });
    await ctx.tx.insert(schema.problemDetails).values({ ticketId: ticket.id, customerId, symptoms: p.symptoms ?? null, investigation: p.investigation ?? null, rootCause: p.rootCause ?? null, workaround: p.workaround ?? null, isKnownError: p.isKnownError ?? false, permanentFix: p.permanentFix ?? null, kbArticleId: p.kbArticleId ?? null, impactSummary: p.impactSummary ?? null });
  }

  await addActivity(ctx, ticket, { type: 'created', summary: `${TYPE_LABEL[type]} ${number} created`, data: { source: ctx.source, catalogItemId: catalog?.id ?? null }, customerVisible: true });
  await addActivity(ctx, ticket, { type: 'scope', summary: `Scope classified as ${scope.status.replace(/_/g, ' ')}: ${scope.reason}`, data: { ...scope, automatic: true }, customerVisible: false });
  if (teamId || assigneeId) {
    const [team] = teamId ? await ctx.tx.select({ name: schema.teams.name }).from(schema.teams).where(eq(schema.teams.id, teamId)).limit(1) : [];
    const [user] = assigneeId ? await ctx.tx.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, assigneeId)).limit(1) : [];
    await addActivity(ctx, ticket, { type: 'assignment', summary: `Assigned to ${[team?.name, user?.name].filter(Boolean).join(' / ')}${assignmentSource ? ` by ${assignmentSource}` : ''}`, data: { teamId, assigneeId, automatic: !!assignmentSource, ...(routedBy ?? {}) }, customerVisible: true });
  }
  await ctx.audit({ entityType: 'ticket', entityId: ticket.id, entityLabel: number, action: 'ticket.create', customerId, metadata: { type, title: ticket.title, scope: scope.status, catalogItemId: catalog?.id ?? null } });
  // Flagged at creation: the assignee, else the creator, stands in as commander (the record asks to confirm or change them);
  // the panel's declare needs a named commander (`enforcement.major_commander_required`).
  if (ticket.isMajor) await declareCore(ctx, ticket, { reason: 'Flagged as major at creation', notify: false, defaultCommander: true });

  let current = ticket;
  await applySlas(ctx.tx, current, actorOf(ctx), { reason: 'created' });
  if (assigneeId) await markAcknowledged(ctx.tx, current, actorOf(ctx), now);
  await notifyTicketEvent(ctx, 'ticket.created', current, { approvalRequired: !!approvalWorkflowId });
  if (assigneeId && assigneeId !== ctx.user.id) await notifyTicketEvent(ctx, 'ticket.assigned', current);
  if (approvalWorkflowId) {
    current = await reloadTicket(ctx.tx, ticket.id);
    await startApproval(ctx, current, { workflowId: approvalWorkflowId }, { purpose: `Approval for ${catalog?.name ?? ticket.title}`, requestedBy: userIdOf(ctx) });
  }
  // Triage on arrival runs a moment later in the worker (the row must be committed first); the job checks the switches itself.
  if (type === 'incident' || type === 'request') void enqueue('ai', 'triage-ticket', { ticketId: ticket.id }, { delay: 2000, jobId: `triage-${ticket.id}` });
  // A scheduled change is checked for clashes right away (a warning on the ticket, never a block).
  if (type === 'change' && input.change?.scheduledStart) await recordConflicts(ctx, ticket);
  // A problem created flagged as a known error stands at Known Error with its lifecycle open, so the flag and the status agree.
  if (type === 'problem' && input.problem?.isKnownError) {
    current = await reloadTicket(ctx.tx, ticket.id);
    const ke = await optionByKey(ctx.tx, 'ticket_status', 'known_error');
    if (ke && ke.isActive && statusApplies(ke, type) && ke.id !== current.statusId && ['new', 'open'].includes(status.statusCategory ?? '')) await changeStatusCore(ctx, current, ke, { action: 'status' });
    else await flagKnownError(ctx, current);
  }
  return reloadTicket(ctx.tx, ticket.id);
}

// ---------------------------------------------------------------- read (detail)

export async function getTicket(ctx: Ctx, id: string) {
  const t = await loadTicket(ctx, id);
  const customer = isCustomerUser(ctx);
  const opts = await optionMap(ctx.tx, [t.statusId, t.priorityId, t.impactId, t.urgencyId, t.categoryId, t.subcategoryId, t.sourceId, t.securitySeverityId, t.resolutionCodeId, t.closureCodeId]);
  const [cust] = await ctx.tx.select({ id: schema.customers.id, name: schema.customers.name, code: schema.customers.code, accountManagerId: schema.customers.accountManagerId }).from(schema.customers).where(eq(schema.customers.id, t.customerId)).limit(1);
  const [site] = t.siteId ? await ctx.tx.select({ id: schema.sites.id, name: schema.sites.name, code: schema.sites.code }).from(schema.sites).where(eq(schema.sites.id, t.siteId)).limit(1) : [];
  const [service] = t.serviceId ? await ctx.tx.select({ id: schema.services.id, name: schema.services.name, key: schema.services.key }).from(schema.services).where(eq(schema.services.id, t.serviceId)).limit(1) : [];
  const [contract] = t.contractId ? await ctx.tx.select({ id: schema.contracts.id, number: schema.contracts.number, name: schema.contracts.name, slaPolicyId: schema.contracts.slaPolicyId, status: schema.contracts.status, endDate: schema.contracts.endDate }).from(schema.contracts).where(eq(schema.contracts.id, t.contractId)).limit(1) : [];
  const [scopeContract] = t.scopeContractId && t.scopeContractId !== t.contractId ? await ctx.tx.select({ id: schema.contracts.id, number: schema.contracts.number, name: schema.contracts.name }).from(schema.contracts).where(eq(schema.contracts.id, t.scopeContractId)).limit(1) : [];
  const userIds = [t.assigneeId, t.requesterUserId, t.createdBy, t.scopeClassifiedBy, t.pendingSetBy].filter((x): x is string => !!x);
  const users = userIds.length ? await ctx.tx.select({ id: schema.users.id, name: schema.users.name, email: schema.users.email, userType: schema.users.userType }).from(schema.users).where(inArray(schema.users.id, userIds)) : [];
  const userOf = (id: string | null) => (id ? (users.find((u) => u.id === id) ?? null) : null);
  const [team] = t.assignedTeamId ? await ctx.tx.select({ id: schema.teams.id, name: schema.teams.name, key: schema.teams.key, managerUserId: schema.teams.managerUserId }).from(schema.teams).where(eq(schema.teams.id, t.assignedTeamId)).limit(1) : [];
  const [requesterContact] = t.requesterContactId ? await ctx.tx.select({ id: schema.contacts.id, name: schema.contacts.name, email: schema.contacts.email, phone: schema.contacts.phone }).from(schema.contacts).where(eq(schema.contacts.id, t.requesterContactId)).limit(1) : [];
  const [catalogItem] = t.catalogItemId ? await ctx.tx.select({ id: schema.catalogItems.id, name: schema.catalogItems.name, formSchema: schema.catalogItems.formSchema, fulfilmentInstructions: schema.catalogItems.fulfilmentInstructions }).from(schema.catalogItems).where(eq(schema.catalogItems.id, t.catalogItemId)).limit(1) : [];
  const [parent] = t.parentTicketId ? await ctx.tx.select({ id: schema.tickets.id, number: schema.tickets.number, title: schema.tickets.title }).from(schema.tickets).where(eq(schema.tickets.id, t.parentTicketId)).limit(1) : [];

  const [path] = await ticketPathLabels(ctx.tx, [{ categoryId: t.categoryId, subcategoryId: t.subcategoryId }]);
  const slas = await slaSummary(ctx.tx, t.id);
  const policyIds = [...new Set([...slas.map((s) => s.policyId), t.slaPolicyId, contract?.slaPolicyId].filter((x): x is string => !!x))];
  const policies = policyIds.length ? await ctx.tx.select({ id: schema.slaPolicies.id, name: schema.slaPolicies.name }).from(schema.slaPolicies).where(inArray(schema.slaPolicies.id, policyIds)) : [];
  const slaPolicyId = slas[0]?.policyId ?? t.slaPolicyId ?? contract?.slaPolicyId ?? null;
  // Staff only: the clock rule of the ticket's policy (the defaults when it has none), so the dialogs and the SLA card read the policy, not a constant.
  const pauseRule = customer ? null : await loadPauseRule(ctx.tx, slaPolicyId);
  // A request raised from a classed catalog item: the class and the resolution clock it set, for the header line and the SLA card.
  const fulfilment = t.type === 'request' && t.catalogItemId ? await fulfilmentView(ctx.tx, t.catalogItemId, slas) : null;

  const watchers = await ctx.tx.select({ userId: schema.ticketWatchers.userId, name: schema.users.name, email: schema.users.email }).from(schema.ticketWatchers).innerJoin(schema.users, eq(schema.users.id, schema.ticketWatchers.userId)).where(eq(schema.ticketWatchers.ticketId, t.id));
  const cis = await ctx.tx.select({ id: schema.cis.id, name: schema.cis.name, hostname: schema.cis.hostname, ipAddress: schema.cis.ipAddress, status: schema.cis.status, role: schema.ticketCis.role, typeId: schema.cis.typeId }).from(schema.ticketCis).innerJoin(schema.cis, eq(schema.cis.id, schema.ticketCis.ciId)).where(eq(schema.ticketCis.ticketId, t.id));
  const assets = await ctx.tx.select({ id: schema.assets.id, tag: schema.assets.tag, name: schema.assets.name, serialNumber: schema.assets.serialNumber }).from(schema.ticketAssets).innerJoin(schema.assets, eq(schema.assets.id, schema.ticketAssets.assetId)).where(eq(schema.ticketAssets.ticketId, t.id));
  const links = await listLinks(ctx, t);
  const tasks = customer ? [] : await ctx.tx.select().from(schema.ticketTasks).where(eq(schema.ticketTasks.ticketId, t.id)).orderBy(asc(schema.ticketTasks.sortOrder), asc(schema.ticketTasks.createdAt));
  // The decorated view (the approver, requester and decider embedded, `canDecide` for the caller): what the banner's Approve / Reject and the Approval group read.
  const approvals = await decorateApprovals(ctx, await ctx.tx.select().from(schema.approvals).where(eq(schema.approvals.ticketId, t.id)).orderBy(desc(schema.approvals.createdAt), asc(schema.approvals.step)));
  const [problem] = t.type === 'problem' ? await ctx.tx.select().from(schema.problemDetails).where(eq(schema.problemDetails.ticketId, t.id)).limit(1) : [];
  const [change] = t.type === 'change' ? await ctx.tx.select().from(schema.changeDetails).where(eq(schema.changeDetails.ticketId, t.id)).limit(1) : [];
  const [majorRow] = t.type === 'incident' ? await ctx.tx.select().from(schema.majorIncidents).where(eq(schema.majorIncidents.ticketId, t.id)).limit(1) : [];
  const riskOpt = change?.riskId ? await optionById(ctx.tx, change.riskId) : null;
  const escalations = customer ? [] : await escalationHistory(ctx, t.id);
  // Staff only: how many on-call pages the ticket has (any status), so the record mounts its On-call group only when there is one and fetches the rows on expand.
  const [pageRow] = customer ? [] : await ctx.tx.select({ n: sql<number>`count(*)::int` }).from(schema.pages).where(eq(schema.pages.ticketId, t.id));
  const statuses = await applicableStatuses(ctx, t.type);
  // Staff only: whether the customer keeps a register at all (the CI rule, enforcement.ci_before_resolve, passes a customer with no CIs and no assets), so the record greys the move exactly as the API would refuse it.
  const hasRegister = customer ? null : await customerHasRegister(ctx.tx, t.customerId);

  const base = customer ? stripInternal(t) : stripVector(t);
  const statusRow = opts.get(t.statusId) ?? null;
  return {
    ...base,
    typeLabel: TYPE_LABEL[t.type],
    status: toLabel(statusRow),
    // The wait the ticket is in: staff read the whole block; a customer reads their own words and the reason only when it was shown to them.
    pending: customer ? customerPendingView(t, statusRow, { canApprove: ctx.can('portal:approve', t.customerId) }) : staffPendingView(t, statusRow, slas, userOf(t.pendingSetBy)),
    priority: toLabel(opts.get(t.priorityId ?? '')),
    impact: toLabel(opts.get(t.impactId ?? '')),
    urgency: toLabel(opts.get(t.urgencyId ?? '')),
    category: toLabel(opts.get(t.categoryId ?? '')),
    subcategory: toLabel(opts.get(t.subcategoryId ?? '')),
    /** The classification root (the category's parent, or the category itself when it has none) and the full "Root › Category › Leaf" label. */
    root: path.rootId ? { id: path.rootId, label: path.rootLabel } : null,
    /** The classification stops at the service area (the portal's "Not sure"): what the resolve rule reads as unclassified, the same predicate as `loadTicketStateView`. */
    categoryIsArea: opts.get(t.categoryId ?? '')?.type === 'ticket_service_area',
    pathLabel: path.pathLabel,
    source: toLabel(opts.get(t.sourceId ?? '')),
    securitySeverity: toLabel(opts.get(t.securitySeverityId ?? '')),
    resolutionCode: toLabel(opts.get(t.resolutionCodeId ?? '')),
    closureCode: toLabel(opts.get(t.closureCodeId ?? '')),
    customer: cust ? { id: cust.id, name: cust.name, code: cust.code } : null,
    site: site ?? null,
    service: service ?? null,
    contract: contract ? { ...contract, slaPolicyName: policies.find((p) => p.id === contract.slaPolicyId)?.name ?? null } : null,
    scopeContract: scopeContract ?? (contract && contract.id === t.scopeContractId ? { id: contract.id, number: contract.number, name: contract.name } : null),
    scopeClassifiedByUser: userOf(t.scopeClassifiedBy),
    assignee: userOf(t.assigneeId),
    team: team ?? null,
    requester: userOf(t.requesterUserId),
    requesterContact: requesterContact ?? null,
    createdByUser: userOf(t.createdBy),
    catalogItem: catalogItem ?? null,
    parent: parent ?? null,
    slaPolicy: slaPolicyId ? { id: slaPolicyId, name: policies.find((p) => p.id === slaPolicyId)?.name ?? null } : null,
    ...(customer ? {} : { pauseRule }),
    slas,
    sla: worstSla(slas),
    fulfilment,
    // Staff only: the breach forecast and the customer's mood are internal signals.
    breachRisk: !customer && t.breachRisk ? { level: t.breachRisk as RiskLevel, score: t.breachRiskScore ?? 0, reason: t.breachRiskReason ?? '', at: t.breachRiskAt } : null,
    lastSentiment: !customer && t.lastSentiment && t.lastSentiment !== 'n/a' ? { sentiment: t.lastSentiment as Sentiment, at: t.lastSentimentAt } : null,
    watchers: watchers.map((w) => ({ id: w.userId, name: w.name, email: w.email })),
    isWatching: watchers.some((w) => w.userId === ctx.user.id),
    cis,
    assets,
    links,
    tasks,
    approvals,
    problem: problem ?? null,
    // Incidents: the known error they are linked to, or the best matches (customer users get the portal shape; roles without the key get null).
    knownError: t.type === 'incident' ? await (await import('@/modules/known-errors/service')).matchForIncident(ctx, t) : null,
    // The satisfaction survey of the ticket (staff learn why none was sent; customers see their own answer or the prompt).
    survey: await ticketSurveyEmbed(ctx, t),
    change: change ? { ...change, risk: toLabel(riskOpt), ...(customer ? {} : await enrichChange(ctx, t, change, statuses.find((s) => s.id === t.statusId)?.statusCategory ?? 'open')) } : null,
    // The commander's name and whether they are still the creation-time default (the record's chip asks to confirm them).
    major: majorRow ? { status: majorRow.status, declaredAt: majorRow.declaredAt, resolvedAt: majorRow.resolvedAt, lastUpdateAt: majorRow.lastUpdateAt, nextUpdateDueAt: majorRow.nextUpdateDueAt, updateIntervalMinutes: majorRow.updateIntervalMinutes, commanderUserId: majorRow.commanderUserId, commsLeadUserId: majorRow.commsLeadUserId, bridgeUrl: majorRow.bridgeUrl, portalBanner: majorRow.portalBanner, pirCompletedAt: majorRow.pirCompletedAt, commanderName: majorRow.commanderUserId ? ((await userNames(ctx.tx, [majorRow.commanderUserId])).get(majorRow.commanderUserId) ?? null) : null, commanderDefaulted: majorRow.status !== 'demoted' && !!majorRow.commanderUserId && (await commanderDefaulted(ctx.tx, t.id)) } : null,
    escalations,
    ...(customer ? {} : { pageCount: pageRow?.n ?? 0, customerHasRegister: !!hasRegister }),
    statuses: statuses.map((s) => toLabel(s)),
    permissions: permissionsFor(ctx, t),
  };
}

/**
 * Staff-only extras on a change record: the live clashes, the template it came
 * from and its latest CAB slot. Conflict detection walks the dependency graph,
 * so it runs only while it can still matter: an open change whose window has
 * not ended (a window without an end counts as a day).
 */
async function enrichChange(ctx: Ctx, t: TicketRow, change: typeof schema.changeDetails.$inferSelect, statusCategory: string) {
  const endsAt = change.scheduledEnd ?? (change.scheduledStart ? new Date(change.scheduledStart.getTime() + 24 * 3600_000) : null);
  const live = !!endsAt && endsAt.getTime() > Date.now() && ['new', 'open', 'pending'].includes(statusCategory);
  const conflicts = live ? (await detectConflicts(ctx, t.id)).conflicts : [];
  const [template] = change.templateId ? await ctx.tx.select({ id: schema.changeTemplates.id, key: schema.changeTemplates.key, name: schema.changeTemplates.name }).from(schema.changeTemplates).where(eq(schema.changeTemplates.id, change.templateId)).limit(1) : [];
  const [cab] = await ctx.tx
    .select({ id: schema.cabMeetings.id, title: schema.cabMeetings.title, scheduledAt: schema.cabMeetings.scheduledAt, status: schema.cabMeetings.status, decision: schema.cabMeetingItems.decision, notes: schema.cabMeetingItems.notes, decidedAt: schema.cabMeetingItems.decidedAt })
    .from(schema.cabMeetingItems)
    .innerJoin(schema.cabMeetings, eq(schema.cabMeetings.id, schema.cabMeetingItems.meetingId))
    .where(eq(schema.cabMeetingItems.ticketId, t.id))
    .orderBy(desc(schema.cabMeetings.scheduledAt))
    .limit(1);
  return { conflicts, template: template ?? null, cabMeeting: cab ?? null };
}

function stripInternal(t: TicketRow) {
  const { customFields: _cf, integrationEventId: _ie, externalRef: _er, pendingReason: _pr, pendingWaitingOn: _pw, pendingExpectedAt: _pe, pendingReference: _pf, pendingReasonVisible: _pv, pendingSetBy: _pb, pendingSetAt: _pa, ...rest } = stripVector(t);
  return rest;
}

/** The staff view of the wait a ticket is in (null outside a wait): the block plus since when the clocks are paused. */
export function staffPendingView(t: Pick<TicketRow, 'pendingReason' | 'pendingWaitingOn' | 'pendingExpectedAt' | 'pendingReference' | 'pendingReasonVisible' | 'pendingSetAt' | 'approvalStatus'>, status: Pick<OptionRow, 'statusCategory' | 'metadata'> | null, slas: SlaMetricSummary[], setBy: { id: string; name: string } | null) {
  if (!isWait(status) || !t.pendingWaitingOn) return null;
  const waitingOn = t.pendingWaitingOn as WaitingOn;
  const paused = slas.filter((s) => s.state === 'paused' && s.pausedAt && !s.completedAt).map((s) => new Date(s.pausedAt!).getTime());
  return {
    reason: t.pendingReason,
    waitingOn,
    waitingOnLabel: waitingOnLabels(waitingOn, { approval: t.approvalStatus === 'pending' }).staff,
    expectedAt: t.pendingExpectedAt,
    reference: t.pendingReference,
    reasonVisible: !!t.pendingReasonVisible,
    setBy: setBy ? { id: setBy.id, name: setBy.name } : null,
    setAt: t.pendingSetAt,
    slaPausedSince: paused.length ? new Date(Math.min(...paused)) : null,
  };
}

/**
 * The customer's view of a wait: exactly `{ waitingOn, waitingOnLabel, reason, expectedAt }`, the reason only when it
 * was shown to them, and null for an internal hold (the customer reads the type's working status and no wait).
 */
export function customerPendingView(t: Pick<TicketRow, 'pendingReason' | 'pendingWaitingOn' | 'pendingExpectedAt' | 'pendingReasonVisible' | 'approvalStatus'>, status: Pick<OptionRow, 'statusCategory' | 'metadata'> | null, opts: { canApprove: boolean }) {
  if (!isWait(status) || !t.pendingWaitingOn || t.pendingWaitingOn === 'internal') return null;
  const waitingOn = t.pendingWaitingOn as WaitingOn;
  return {
    waitingOn,
    waitingOnLabel: waitingOnLabels(waitingOn, { approval: t.approvalStatus === 'pending', canApprove: opts.canApprove }).customer,
    reason: t.pendingReasonVisible ? t.pendingReason : null,
    expectedAt: t.pendingExpectedAt,
  };
}

/** Drops the search vector and the raw risk/sentiment columns (exposed as objects above, staff only). */
function stripVector(t: TicketRow) {
  const { searchVector: _sv, breachRisk: _br, breachRiskScore: _bs, breachRiskReason: _bre, breachRiskAt: _ba, lastSentiment: _ls, lastSentimentAt: _la, ...rest } = t;
  return rest;
}

export function permissionsFor(ctx: Ctx, t: TicketRow) {
  const c = t.customerId;
  if (isCustomerUser(ctx)) {
    const portal = ctx.can('portal:tickets', c);
    return { update: false, assign: false, resolve: false, close: false, reopen: portal, cancel: false, comment: portal, workNote: false, time: false, scope: false, escalate: false, problem: false, change: false, assessRisk: false, approve: ctx.can('portal:approve', c), tasks: false, links: false, watch: portal, major: false, publish: false, survey: false };
  }
  return {
    update: ctx.can('tickets:update', c),
    assign: ctx.can('tickets:assign', c),
    resolve: ctx.can('tickets:resolve', c),
    close: ctx.can('tickets:resolve', c),
    reopen: ctx.can('tickets:resolve', c) || ctx.can('tickets:update', c),
    cancel: ctx.can('tickets:resolve', c),
    comment: ctx.can('tickets:comment', c),
    workNote: ctx.can('tickets:work_notes', c),
    time: ctx.can('tickets:time', c),
    scope: ctx.can('tickets:scope', c),
    escalate: ctx.can('tickets:escalate', c),
    problem: ctx.can('problems:manage', c),
    change: ctx.can('changes:manage', c),
    /** The questionnaire: a change manager, or the raiser or assignee holding tickets:update. */
    assessRisk: t.type === 'change' && canAssessRisk(ctx, t),
    approve: ctx.can(t.type === 'change' ? 'changes:approve' : 'requests:approve', c),
    tasks: ctx.can('tickets:update', c),
    links: ctx.can('tickets:update', c),
    watch: true,
    major: t.type === 'incident' && ctx.can('tickets:major', c),
    /** Publish a known error (a flagged problem) to the customer portal. */
    publish: ctx.can('kedb:publish', c),
    /** Send (or re-send) the satisfaction survey by hand. */
    survey: ctx.can('surveys:manage', c),
  };
}

async function listLinks(ctx: Ctx, t: TicketRow) {
  const rows = await ctx.tx.select().from(schema.ticketLinks).where(and(eq(schema.ticketLinks.customerId, t.customerId), inArray(schema.ticketLinks.sourceTicketId, [t.id])));
  const inbound = await ctx.tx.select().from(schema.ticketLinks).where(eq(schema.ticketLinks.targetTicketId, t.id));
  const all = [...rows, ...inbound.filter((l) => !rows.some((r) => r.id === l.id))];
  const otherIds = [...new Set(all.map((l) => (l.sourceTicketId === t.id ? l.targetTicketId : l.sourceTicketId)))];
  if (!otherIds.length) return [];
  const others = await ctx.tx.select({ id: schema.tickets.id, number: schema.tickets.number, title: schema.tickets.title, type: schema.tickets.type, statusId: schema.tickets.statusId, priorityId: schema.tickets.priorityId, customerId: schema.tickets.customerId, isKnownError: sql<boolean>`EXISTS (SELECT 1 FROM problem_details pd WHERE pd.ticket_id = ${schema.tickets.id} AND pd.is_known_error)` }).from(schema.tickets).where(inArray(schema.tickets.id, otherIds));
  const opts = await optionMap(ctx.tx, others.flatMap((o) => [o.statusId, o.priorityId]));
  return all
    .map((l) => {
      const otherId = l.sourceTicketId === t.id ? l.targetTicketId : l.sourceTicketId;
      const o = others.find((x) => x.id === otherId);
      if (!o) return null;
      return { id: l.id, linkType: l.linkType, direction: l.sourceTicketId === t.id ? 'outbound' : 'inbound', createdAt: l.createdAt, ticket: { id: o.id, number: o.number, title: o.title, type: o.type, status: toLabel(opts.get(o.statusId)), priority: toLabel(opts.get(o.priorityId ?? '')), isKnownError: !!o.isKnownError } };
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
}

// ---------------------------------------------------------------- update

/**
 * The creation rules hold on edit too: a required field that is set cannot be
 * cleared while its rule is on (a root replaced by a category, a value replaced by
 * another and an unchanged field in a whole-form patch all pass; an integration's
 * or an older ticket's empty field stays empty until someone fills it).
 */
function assertUpdateKeepsRequired(enf: Enforcement, t: TicketRow, patch: UpdateTicketInput) {
  const clears = (field: 'categoryId' | 'impactId' | 'urgencyId' | 'requesterContactId' | 'requesterUserId' | 'description') => patch[field] !== undefined && (patch[field] === null || (typeof patch[field] === 'string' && !patch[field].trim())) && !!t[field];
  const refuseClearing = (rule: EnforcementKey, fields: string[]) => {
    const labels = enforcementFieldLabels(fields);
    throw new ValidationError(`${t.number} keeps ${labels.join(' and ')}: the rule "${ENFORCEMENT_RULES[rule].label}" is on, so change it instead of clearing it`, { rule, missing: labels, fields });
  };
  const applies = (rule: EnforcementKey) => (ENFORCEMENT_RULES[rule].appliesTo ?? []).includes(t.type);
  if (enf['enforcement.ticket_classification_required'] !== 'none' && applies('enforcement.ticket_classification_required') && clears('categoryId')) refuseClearing('enforcement.ticket_classification_required', ['categoryId']);
  if (impactUrgencyApplies(enf['enforcement.ticket_impact_urgency_required'], t.type)) {
    const fields = (['impactId', 'urgencyId'] as const).filter((f) => clears(f));
    if (fields.length) refuseClearing('enforcement.ticket_impact_urgency_required', fields);
  }
  if (enf['enforcement.ticket_requester_required'] && applies('enforcement.ticket_requester_required')) {
    const contactAfter = patch.requesterContactId !== undefined ? patch.requesterContactId : t.requesterContactId;
    const userAfter = patch.requesterUserId !== undefined ? patch.requesterUserId : t.requesterUserId;
    if ((t.requesterContactId || t.requesterUserId) && !contactAfter && !userAfter) refuseClearing('enforcement.ticket_requester_required', ['requesterContactId', 'requesterUserId']);
  }
  if (enf['enforcement.ticket_description_required'] && clears('description')) refuseClearing('enforcement.ticket_description_required', ['description']);
}

export async function updateTicket(ctx: Ctx, id: string, patch: UpdateTicketInput): Promise<TicketRow> {
  const t = await loadTicket(ctx, id);
  requireAction(ctx, t, 'tickets:update');
  await assertCustomerEntities(ctx, t.customerId, patch);
  if (!isCustomerUser(ctx)) assertUpdateKeepsRequired(await loadEnforcement(ctx.tx), t, patch);
  const values: Partial<typeof schema.tickets.$inferInsert> = {};
  const keys: (keyof UpdateTicketInput)[] = ['title', 'description', 'siteId', 'serviceId', 'contractId', 'categoryId', 'subcategoryId', 'priorityId', 'impactId', 'urgencyId', 'sourceId', 'requesterUserId', 'requesterContactId', 'primaryCiId', 'primaryAssetId', 'tags', 'customFields', 'formData', 'securitySeverityId', 'parentTicketId', 'slaPolicyId', 'externalRef', 'resolutionNotes'];
  for (const k of keys) if (patch[k] !== undefined) (values as Record<string, unknown>)[k] = patch[k];
  // The onboarding guards' flags are the server's: a patched `customFields` keeps the stored ones and cannot add its own.
  if (patch.customFields !== undefined) values.customFields = withReservedFlags(patch.customFields as Record<string, unknown> | null, t.customFields as Record<string, unknown> | null);
  if (patch.parentTicketId && patch.parentTicketId === t.id) throw new ValidationError('A ticket cannot be its own parent');

  const category = patch.categoryId !== undefined ? await requireOption(ctx.tx, 'ticket_category', patch.categoryId, 'category') : null;
  if (patch.subcategoryId !== undefined) await requireOption(ctx.tx, 'ticket_subcategory', patch.subcategoryId, 'subcategory');
  if (patch.priorityId !== undefined) await requireOption(ctx.tx, 'ticket_priority', patch.priorityId, 'priority');
  if (patch.impactId !== undefined) await requireOption(ctx.tx, 'ticket_impact', patch.impactId, 'impact');
  if (patch.urgencyId !== undefined) await requireOption(ctx.tx, 'ticket_urgency', patch.urgencyId, 'urgency');
  if (patch.sourceId !== undefined) await requireOption(ctx.tx, 'ticket_source', patch.sourceId, 'source');
  if (patch.securitySeverityId !== undefined) await requireOption(ctx.tx, 'security_severity', patch.securitySeverityId, 'security severity');
  if (category) values.domain = category.domain;

  // Impact/urgency → matrix priority (unless an explicit priority is part of the same patch)
  if ((patch.impactId !== undefined || patch.urgencyId !== undefined) && patch.priorityId === undefined) {
    const mp = await priorityFromMatrix(ctx, patch.impactId !== undefined ? patch.impactId : t.impactId, patch.urgencyId !== undefined ? patch.urgencyId : t.urgencyId);
    if (mp) values.priorityId = mp;
  }
  if (!Object.keys(values).length) return t;
  values.updatedAt = new Date();
  values.updatedBy = userIdOf(ctx);
  values.lastActivityAt = new Date();

  // Scope re-evaluation when the drivers change and no manual override exists
  const scopeDrivers = patch.serviceId !== undefined || patch.siteId !== undefined || patch.categoryId !== undefined || patch.primaryCiId !== undefined;
  if (scopeDrivers && !t.scopeClassifiedBy) {
    const scope = await classifyScope(ctx.tx, { customerId: t.customerId, serviceId: patch.serviceId !== undefined ? patch.serviceId : t.serviceId, siteId: patch.siteId !== undefined ? patch.siteId : t.siteId, ticketCategoryId: patch.categoryId !== undefined ? patch.categoryId : t.categoryId, primaryCiId: patch.primaryCiId !== undefined ? patch.primaryCiId : t.primaryCiId });
    values.scopeStatus = scope.status;
    values.scopeContractId = scope.contractId;
    values.scopeItemId = scope.scopeItemId;
    values.scopeNote = scope.reason;
    if (scope.status !== t.scopeStatus) await addActivity(ctx, t, { type: 'scope', summary: `Scope reclassified as ${scope.status.replace(/_/g, ' ')}: ${scope.reason}`, data: { ...scope, automatic: true }, customerVisible: false });
  }
  if (patch.serviceId !== undefined && patch.serviceId !== t.serviceId && patch.contractId === undefined) {
    const sel = await contractForTicket(ctx.tx, { customerId: t.customerId, serviceId: patch.serviceId, siteId: patch.siteId !== undefined ? patch.siteId : t.siteId });
    if (sel) values.contractId = sel.contractId;
  }

  await ctx.tx.update(schema.tickets).set(values).where(eq(schema.tickets.id, t.id));
  const updated = await reloadTicket(ctx.tx, t.id);
  const changes = diffChanges(t as unknown as Record<string, unknown>, values as Record<string, unknown>, ['updatedAt', 'updatedBy', 'lastActivityAt']);
  await ctx.audit({ entityType: 'ticket', entityId: t.id, entityLabel: t.number, action: 'ticket.update', customerId: t.customerId, changes });

  if (values.priorityId !== undefined && values.priorityId !== t.priorityId) {
    const opts = await optionMap(ctx.tx, [t.priorityId, values.priorityId]);
    await addActivity(ctx, t, { type: 'priority', summary: `Priority changed from ${opts.get(t.priorityId ?? '')?.label ?? '—'} to ${opts.get(values.priorityId ?? '')?.label ?? '—'}`, data: { from: t.priorityId, to: values.priorityId }, customerVisible: true });
  }
  const changedFields = Object.keys(changes).filter((k) => !['priorityId', 'scopeStatus', 'scopeContractId', 'scopeItemId', 'scopeNote', 'domain'].includes(k));
  if (changedFields.length) await addActivity(ctx, t, { type: 'update', summary: `Updated ${changedFields.map((f) => f.replace(/Id$/, '').replace(/([A-Z])/g, ' $1').toLowerCase()).join(', ')}`, data: { fields: changedFields }, customerVisible: changedFields.some((f) => ['title', 'description', 'serviceId', 'siteId', 'categoryId'].includes(f)) });

  const slaDrivers = (values.priorityId !== undefined && values.priorityId !== t.priorityId) || (values.slaPolicyId !== undefined && values.slaPolicyId !== t.slaPolicyId) || (values.contractId !== undefined && values.contractId !== t.contractId) || (values.serviceId !== undefined && values.serviceId !== t.serviceId);
  if (slaDrivers) await applySlas(ctx.tx, updated, actorOf(ctx), { reason: 'recalculated' });
  return reloadTicket(ctx.tx, t.id);
}

// ---------------------------------------------------------------- status actions

export interface StatusInput {
  statusId: string;
  resolutionCodeId?: string | null;
  resolutionNotes?: string | null;
  closureCodeId?: string | null;
  /** A change's Mark implemented or Failed: what was done and the actual times, given with the move. */
  implementationNotes?: string | null;
  actualStart?: Date | null;
  actualEnd?: Date | null;
  comment?: string | null;
  /** Entering a wait: the mandatory reason, the party waited on, when it is expected to end, a reference, whether the reason is a reply the customer reads. */
  pendingReason?: string | null;
  waitingOn?: WaitingOn | null;
  expectedAt?: Date | null;
  pendingReference?: string | null;
  tellCustomer?: boolean;
}

const ENDED = ['resolved', 'closed', 'cancelled'];

/**
 * The status endpoint's rules by actor: a portal user may only reopen (in the window) or cancel their own new ticket;
 * staff need tickets:resolve to end a ticket, tickets:update otherwise; resolving needs notes; staff cancelling or
 * reopening need a reason when the lifecycle settings say so; a wait called again with any of its fields is a
 * rewrite of the wait rather than a no-op.
 */
export async function changeStatus(ctx: Ctx, id: string, input: StatusInput): Promise<TicketRow> {
  const t = await loadTicket(ctx, id);
  const to = await optionById(ctx.tx, input.statusId);
  if (!to || to.type !== 'ticket_status' || !to.isActive) throw new ValidationError('Invalid status');
  const rewrite = isWait(to) && (!!input.pendingReason?.trim() || !!input.expectedAt || !!input.waitingOn || !!input.pendingReference?.trim());
  if (to.id === t.statusId && !rewrite) return t;
  const settings = await loadLifecycleSettings(ctx.tx);
  const from = await optionById(ctx.tx, t.statusId);
  const cat = to.statusCategory;
  const fromEnded = ENDED.includes(from?.statusCategory ?? '');
  if (isCustomerUser(ctx)) {
    // Portal users may only reopen (or cancel their own request before work starts).
    const reopening = (from?.statusCategory === 'resolved' || from?.statusCategory === 'closed') && (cat === 'open' || cat === 'new');
    const cancelling = cat === 'cancelled' && from?.statusCategory === 'new';
    if (!reopening && !cancelling) throw new ForbiddenError('Customer users can only reopen or cancel tickets');
    if (reopening) await assertReopenWindow(ctx, t);
    requireAction(ctx, t, 'tickets:resolve', 'portal:tickets');
  } else if (cat === 'resolved' || cat === 'closed' || cat === 'cancelled') requireAction(ctx, t, 'tickets:resolve');
  else if (fromEnded) {
    if (!ctx.can('tickets:resolve', t.customerId) && !ctx.can('tickets:update', t.customerId)) throw new ForbiddenError('Missing permission: tickets:resolve');
  } else requireAction(ctx, t, 'tickets:update');
  // Resolution notes: enforcement.resolution_notes_required holds every path to them in the status core; relaxed, a comment stands in as before.
  const enforcement = await loadEnforcement(ctx.tx);
  if (cat === 'resolved' && !enforcement['enforcement.resolution_notes_required'] && !input.resolutionNotes && !t.resolutionNotes && !input.comment) throw new ValidationError('Resolution notes are required to resolve a ticket');
  if (!isCustomerUser(ctx) && cat === 'cancelled' && settings.cancelCommentRequired && !input.comment?.trim()) throw new ValidationError(`A reason is required to cancel ${t.number}`);
  if (!isCustomerUser(ctx) && fromEnded && (cat === 'open' || cat === 'new') && settings.reopenCommentRequired && !input.comment?.trim()) throw new ValidationError(`A reason is required to reopen ${t.number}`);
  return changeStatusCore(ctx, t, to, {
    settings,
    enforcement,
    resolutionCodeId: input.resolutionCodeId,
    resolutionNotes: input.resolutionNotes,
    closureCodeId: input.closureCodeId,
    implementationNotes: input.implementationNotes,
    actualStart: input.actualStart,
    actualEnd: input.actualEnd,
    comment: input.comment,
    pendingReason: input.pendingReason,
    waitingOn: input.waitingOn ?? undefined,
    expectedAt: input.expectedAt ?? null,
    pendingReference: input.pendingReference ?? null,
    tellCustomer: input.tellCustomer,
  });
}

async function assertReopenWindow(ctx: Ctx, t: TicketRow) {
  const [row] = await ctx.tx.select({ value: schema.systemSettings.value }).from(schema.systemSettings).where(eq(schema.systemSettings.key, 'tickets.reopen_window_days')).limit(1);
  const days = Number(row?.value ?? 14);
  const ref = t.closedAt ?? t.resolvedAt;
  if (ref && Date.now() - ref.getTime() > days * 86_400_000) throw new ValidationError(`This ticket can no longer be reopened (window of ${days} days has passed). Please raise a new ticket.`);
}

export async function resolveTicket(ctx: Ctx, id: string, input: { resolutionCodeId?: string | null; resolutionNotes: string; comment?: string | null }) {
  const t = await loadTicket(ctx, id);
  requireAction(ctx, t, 'tickets:resolve');
  const to = await statusByKey(ctx, RESOLVE_KEY[t.type], t.type);
  const enforcement = await loadEnforcement(ctx.tx);
  let codeId = input.resolutionCodeId ?? null;
  // The default resolution code stands in only while enforcement.resolution_code_required is relaxed: on, the engineer picks one (the status core refuses).
  if (!codeId && !enforcement['enforcement.resolution_code_required']) codeId = (await defaultOption(ctx, 'resolution_code'))?.id ?? null;
  return changeStatusCore(ctx, t, to, { enforcement, resolutionCodeId: codeId ?? undefined, resolutionNotes: input.resolutionNotes, comment: input.comment, action: 'resolve' });
}

export async function closeTicket(ctx: Ctx, id: string, input: { closureCodeId?: string | null; comment?: string | null }) {
  const t = await loadTicket(ctx, id);
  requireAction(ctx, t, 'tickets:resolve');
  const to = await statusByKey(ctx, 'closed', t.type);
  return changeStatusCore(ctx, t, to, { closureCodeId: input.closureCodeId ?? undefined, comment: input.comment, action: 'close' });
}

export async function reopenTicket(ctx: Ctx, id: string, input: { comment?: string | null }) {
  const t = await loadTicket(ctx, id);
  const from = await optionById(ctx.tx, t.statusId);
  if (!from || !['resolved', 'closed', 'cancelled'].includes(from.statusCategory ?? '')) throw new ValidationError('Only resolved, closed or cancelled tickets can be reopened');
  if (isCustomerUser(ctx)) {
    requireAction(ctx, t, 'tickets:resolve', 'portal:tickets');
    await assertReopenWindow(ctx, t);
  } else if (!ctx.can('tickets:resolve', t.customerId) && !ctx.can('tickets:update', t.customerId)) throw new ForbiddenError('Missing permission: tickets:resolve');
  const settings = await loadLifecycleSettings(ctx.tx);
  if (!isCustomerUser(ctx) && settings.reopenCommentRequired && !input.comment?.trim()) throw new ValidationError(`A reason is required to reopen ${t.number}`);
  const to = (await optionByKey(ctx.tx, 'ticket_status', REOPEN_KEY[t.type])) ?? (await defaultStatusFor(ctx.tx, t.type));
  if (!statusApplies(to, t.type)) throw new ValidationError('No reopen status configured for this ticket type');
  return changeStatusCore(ctx, t, to, { settings, comment: input.comment, action: 'reopen' });
}

export async function cancelTicket(ctx: Ctx, id: string, input: { closureCodeId?: string | null; comment?: string | null }) {
  const t = await loadTicket(ctx, id);
  if (isCustomerUser(ctx)) {
    const from = await optionById(ctx.tx, t.statusId);
    if (from?.statusCategory !== 'new' || t.requesterUserId !== ctx.user.id) throw new ForbiddenError('Only your own tickets that have not been started can be cancelled');
    requireAction(ctx, t, 'tickets:resolve', 'portal:tickets');
  } else {
    requireAction(ctx, t, 'tickets:resolve');
    const settings = await loadLifecycleSettings(ctx.tx);
    if (settings.cancelCommentRequired && !input.comment?.trim()) throw new ValidationError(`A reason is required to cancel ${t.number}`);
  }
  const to = await statusByKey(ctx, 'cancelled', t.type);
  let codeId = input.closureCodeId ?? null;
  if (!codeId && isCustomerUser(ctx)) codeId = (await optionByKey(ctx.tx, 'closure_code', 'cancelled_by_customer'))?.id ?? null;
  return changeStatusCore(ctx, t, to, { closureCodeId: codeId ?? undefined, comment: input.comment, action: 'cancel' });
}

// ---------------------------------------------------------------- assignment

export async function assignTicket(ctx: Ctx, id: string, input: { teamId?: string | null; assigneeId?: string | null; autoProgress?: boolean; comment?: string | null }): Promise<TicketRow> {
  const t = await loadTicket(ctx, id);
  requireAction(ctx, t, 'tickets:assign');
  const values: Partial<typeof schema.tickets.$inferInsert> = { updatedAt: new Date(), updatedBy: userIdOf(ctx), lastActivityAt: new Date() };
  if (input.teamId !== undefined) {
    if (input.teamId) {
      const [team] = await ctx.tx.select({ id: schema.teams.id }).from(schema.teams).where(and(eq(schema.teams.id, input.teamId), eq(schema.teams.isActive, true))).limit(1);
      if (!team) throw new NotFoundError('Team');
    }
    values.assignedTeamId = input.teamId;
  }
  if (input.assigneeId !== undefined) {
    if (input.assigneeId) {
      const [u] = await ctx.tx.select({ id: schema.users.id, userType: schema.users.userType, status: schema.users.status }).from(schema.users).where(eq(schema.users.id, input.assigneeId)).limit(1);
      if (!u || u.userType !== 'msp' || u.status !== 'active') throw new ValidationError('Assignee must be an active MSP user');
      if (values.assignedTeamId === undefined && !t.assignedTeamId) {
        const [m] = await ctx.tx.select({ teamId: schema.teamMembers.teamId }).from(schema.teamMembers).where(eq(schema.teamMembers.userId, input.assigneeId)).limit(1);
        if (m) values.assignedTeamId = m.teamId;
      }
    }
    values.assigneeId = input.assigneeId;
  }
  const teamChanged = values.assignedTeamId !== undefined && values.assignedTeamId !== t.assignedTeamId;
  const assigneeChanged = values.assigneeId !== undefined && values.assigneeId !== t.assigneeId;
  if (!teamChanged && !assigneeChanged) return t;
  const now = new Date();
  if (assigneeChanged && values.assigneeId && !t.acknowledgedAt) values.acknowledgedAt = now;
  await ctx.tx.update(schema.tickets).set(values).where(eq(schema.tickets.id, t.id));
  let updated = await reloadTicket(ctx.tx, t.id);
  const [team] = updated.assignedTeamId ? await ctx.tx.select({ name: schema.teams.name }).from(schema.teams).where(eq(schema.teams.id, updated.assignedTeamId)).limit(1) : [];
  const [user] = updated.assigneeId ? await ctx.tx.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, updated.assigneeId)).limit(1) : [];
  const target = [team?.name, user?.name].filter(Boolean).join(' / ') || 'Unassigned';
  await addActivity(ctx, t, { type: 'assignment', summary: `Assigned to ${target}${input.comment ? ` — ${input.comment}` : ''}`, data: { teamId: updated.assignedTeamId, assigneeId: updated.assigneeId, previousTeamId: t.assignedTeamId, previousAssigneeId: t.assigneeId }, customerVisible: true });
  await ctx.audit({ entityType: 'ticket', entityId: t.id, entityLabel: t.number, action: 'ticket.assign', customerId: t.customerId, changes: diffChanges(t as unknown as Record<string, unknown>, { assignedTeamId: updated.assignedTeamId, assigneeId: updated.assigneeId }) });
  if (assigneeChanged && values.assigneeId && !t.acknowledgedAt) await markAcknowledged(ctx.tx, updated, actorOf(ctx), now);
  if (assigneeChanged && updated.assigneeId) await notifyTicketEvent(ctx, 'ticket.assigned', updated, { comment: input.comment ?? null });
  if (input.autoProgress && updated.assigneeId) {
    const cur = await optionById(ctx.tx, updated.statusId);
    if (cur?.statusCategory === 'new') {
      const next = await optionByKey(ctx.tx, 'ticket_status', t.type === 'request' ? 'in_fulfilment' : t.type === 'problem' ? 'under_investigation' : 'in_progress');
      if (next && next.isActive && statusApplies(next, t.type)) updated = await changeStatusCore(ctx, updated, next, { action: 'status' });
    }
  }
  return reloadTicket(ctx.tx, t.id);
}

export async function escalateTicket(ctx: Ctx, id: string, input: { reason: string; notifyRoles?: string[] }) {
  const t = await loadTicket(ctx, id);
  requireAction(ctx, t, 'tickets:escalate');
  return escalateManually(ctx, t, input.reason, input.notifyRoles);
}

export async function setScope(ctx: Ctx, id: string, input: { scopeStatus: TicketRow['scopeStatus']; scopeNote?: string | null; scopeContractId?: string | null }) {
  const t = await loadTicket(ctx, id);
  requireAction(ctx, t, 'tickets:scope');
  if (input.scopeContractId) {
    const [c] = await ctx.tx.select({ customerId: schema.contracts.customerId }).from(schema.contracts).where(eq(schema.contracts.id, input.scopeContractId)).limit(1);
    if (!c || c.customerId !== t.customerId) throw new ValidationError('Contract does not belong to the customer');
  }
  const values = { scopeStatus: input.scopeStatus, scopeNote: input.scopeNote ?? null, scopeContractId: input.scopeContractId !== undefined ? input.scopeContractId : t.scopeContractId, scopeItemId: null, scopeClassifiedBy: userIdOf(ctx), scopeClassifiedAt: new Date(), updatedAt: new Date(), updatedBy: userIdOf(ctx), lastActivityAt: new Date() };
  await ctx.tx.update(schema.tickets).set(values).where(eq(schema.tickets.id, t.id));
  await addActivity(ctx, t, { type: 'scope', summary: `Scope set to ${input.scopeStatus.replace(/_/g, ' ')} by ${ctx.user.name}${input.scopeNote ? `: ${input.scopeNote}` : ''}`, data: { scopeStatus: input.scopeStatus, scopeNote: input.scopeNote ?? null, previous: t.scopeStatus, manual: true }, customerVisible: false });
  await ctx.audit({ entityType: 'ticket', entityId: t.id, entityLabel: t.number, action: 'ticket.scope', customerId: t.customerId, changes: diffChanges(t as unknown as Record<string, unknown>, { scopeStatus: input.scopeStatus, scopeNote: input.scopeNote ?? null, scopeContractId: values.scopeContractId }) });
  return reloadTicket(ctx.tx, t.id);
}

// ---------------------------------------------------------------- problem / change details

export async function updateProblemDetails(ctx: Ctx, id: string, patch: ProblemDetailsInput) {
  const t = await loadTicket(ctx, id);
  if (t.type !== 'problem') throw new ValidationError('Not a problem record');
  requireAction(ctx, t, 'problems:manage');
  const [before] = await ctx.tx.select().from(schema.problemDetails).where(eq(schema.problemDetails.ticketId, t.id)).limit(1);
  // The known-error lifecycle keys (status, fix change, customer wording) belong to a flagged problem only: refused on an
  // unflagged one, ignored when the same patch withdraws the flag.
  const keKeys = ['keStatus', 'fixChangeId', 'fixChangeNumber', 'customerSummary', 'customerWorkaround'] as const;
  const lifecycle = keKeys.some((k) => patch[k] !== undefined);
  const flagged = patch.isKnownError ?? before?.isKnownError ?? false;
  if (lifecycle && patch.isKnownError !== false && !flagged) throw new ValidationError('Flag the problem as a known error first');
  const values: Partial<typeof schema.problemDetails.$inferInsert> = {};
  for (const k of ['symptoms', 'investigation', 'rootCause', 'workaround', 'isKnownError', 'permanentFix', 'kbArticleId', 'impactSummary'] as const) if (patch[k] !== undefined) (values as Record<string, unknown>)[k] = patch[k];
  // Withdrawing the known-error flag also withdraws the entry from the customer portal.
  if (patch.isKnownError === false && before?.isKnownError) values.portalVisible = false;
  // Flagging a known error needs the root cause and the workaround (the same rules the move to Known Error meets), read over the patch and the stored row.
  // Once flagged, clearing either is refused the same way, so the flag and the Known Error status never stand without them.
  if ((patch.isKnownError && !before?.isKnownError) || (flagged && (patch.rootCause !== undefined || patch.workaround !== undefined))) refuseRules(knownErrorFlagMissing(await loadEnforcement(ctx.tx), { rootCause: values.rootCause !== undefined ? values.rootCause : (before?.rootCause ?? null), workaround: values.workaround !== undefined ? values.workaround : (before?.workaround ?? null) }), { number: t.number });
  values.updatedAt = new Date();
  let after;
  if (before) [after] = await ctx.tx.update(schema.problemDetails).set(values).where(eq(schema.problemDetails.ticketId, t.id)).returning();
  else [after] = await ctx.tx.insert(schema.problemDetails).values({ ticketId: t.id, customerId: t.customerId, ...values }).returning();
  const changes = diffChanges((before ?? {}) as Record<string, unknown>, values as Record<string, unknown>);
  if (Object.keys(changes).length) {
    await ctx.audit({ entityType: 'ticket', entityId: t.id, entityLabel: t.number, action: 'problem.update', customerId: t.customerId, changes });
    await addActivity(ctx, t, { type: 'update', summary: `Problem details updated (${Object.keys(changes).map((k) => k.replace(/([A-Z])/g, ' $1').toLowerCase()).join(', ')})`, data: { fields: Object.keys(changes) }, customerVisible: false });
    if (patch.isKnownError && !before?.isKnownError) {
      const ke = await optionByKey(ctx.tx, 'ticket_status', 'known_error');
      const cur = await optionById(ctx.tx, t.statusId);
      if (ke && ke.isActive && statusApplies(ke, t.type) && cur?.statusCategory && ['new', 'open'].includes(cur.statusCategory) && cur.id !== ke.id) await changeStatusCore(ctx, t, ke, { action: 'status' });
    }
  }
  // The known-error lifecycle is one audited path shared with the known error database (it stamps the identification date
  // when the flag is new); loaded dynamically because that module imports this one's helpers.
  if (flagged && ((patch.isKnownError && !before?.isKnownError) || lifecycle)) {
    const { updateKnownError } = await import('@/modules/known-errors/service');
    await updateKnownError(ctx, t.id, { keStatus: patch.keStatus, fixChangeId: patch.fixChangeId, fixChangeNumber: patch.fixChangeNumber, customerSummary: patch.customerSummary, customerWorkaround: patch.customerWorkaround });
    [after] = await ctx.tx.select().from(schema.problemDetails).where(eq(schema.problemDetails.ticketId, t.id)).limit(1);
  }
  return after;
}

export async function updateChangeDetails(ctx: Ctx, id: string, patch: ChangeDetailsInput) {
  const t = await loadTicket(ctx, id);
  if (t.type !== 'change') throw new ValidationError('Not a change record');
  requireAction(ctx, t, 'changes:manage');
  if (patch.riskId !== undefined) await requireOption(ctx.tx, 'change_risk', patch.riskId, 'risk');
  const [before] = await ctx.tx.select().from(schema.changeDetails).where(eq(schema.changeDetails.ticketId, t.id)).limit(1);
  const values: Partial<typeof schema.changeDetails.$inferInsert> = {};
  for (const k of ['changeType', 'riskId', 'riskAssessment', 'impactAssessment', 'justification', 'implementationPlan', 'testPlan', 'backoutPlan', 'communicationPlan', 'scheduledStart', 'scheduledEnd', 'actualStart', 'actualEnd', 'downtimeExpectedMinutes', 'cabNotes', 'implementationNotes', 'pirNotes', 'pirOutcome'] as const) if (patch[k] !== undefined) (values as Record<string, unknown>)[k] = patch[k];
  if (values.scheduledStart && values.scheduledEnd && values.scheduledEnd < values.scheduledStart) throw new ValidationError('Scheduled end must be after the start');
  if (['scheduledStart', 'scheduledEnd', 'changeType'].some((k) => k in values)) {
    const start = values.scheduledStart !== undefined ? values.scheduledStart : (before?.scheduledStart ?? null);
    if (start) await assertWindowAllowed(ctx, { ticketId: t.id, customerId: t.customerId, changeType: (values.changeType ?? before?.changeType ?? 'normal') as string, start, end: values.scheduledEnd !== undefined ? (values.scheduledEnd ?? null) : (before?.scheduledEnd ?? null) });
  }
  if (patch.pirNotes !== undefined || patch.pirOutcome !== undefined) values.reviewedAt = new Date();
  values.updatedAt = new Date();
  let after;
  if (before) [after] = await ctx.tx.update(schema.changeDetails).set(values).where(eq(schema.changeDetails.ticketId, t.id)).returning();
  else [after] = await ctx.tx.insert(schema.changeDetails).values({ ticketId: t.id, customerId: t.customerId, ...values }).returning();
  const changes = diffChanges((before ?? {}) as Record<string, unknown>, values as Record<string, unknown>, ['updatedAt', 'reviewedAt']);
  if (Object.keys(changes).length) {
    await ctx.audit({ entityType: 'ticket', entityId: t.id, entityLabel: t.number, action: 'change.update', customerId: t.customerId, changes });
    await addActivity(ctx, t, { type: 'update', summary: `Change details updated (${Object.keys(changes).map((k) => k.replace(/([A-Z])/g, ' $1').toLowerCase()).join(', ')})`, data: { fields: Object.keys(changes) }, customerVisible: Object.keys(changes).some((k) => k.startsWith('scheduled')) });
    if (['scheduledStart', 'scheduledEnd', 'changeType'].some((k) => k in changes)) await recordConflicts(ctx, t);
  }
  return after;
}

// ---------------------------------------------------------------- bulk

export async function bulkAction(ctx: Ctx, input: { ids: string[]; action: 'assign' | 'status' | 'priority'; payload: { teamId?: string | null; assigneeId?: string | null; statusId?: string; priorityId?: string; comment?: string | null; pendingReason?: string | null; waitingOn?: WaitingOn | null; expectedAt?: Date | null; pendingReference?: string | null; tellCustomer?: boolean } }) {
  const results: { id: string; ok: boolean; error?: string }[] = [];
  for (const id of input.ids) {
    // Savepoint per item so one failure does not poison the request transaction.
    await ctx.tx.execute(sql`SAVEPOINT bulk_item`);
    try {
      if (input.action === 'assign') await assignTicket(ctx, id, { teamId: input.payload.teamId, assigneeId: input.payload.assigneeId, comment: input.payload.comment });
      else if (input.action === 'status') {
        if (!input.payload.statusId) throw new ValidationError('statusId required');
        // One reason for the batch; a wait target without one fails per item with the service's message, as other item failures do.
        await changeStatus(ctx, id, { statusId: input.payload.statusId, comment: input.payload.comment, pendingReason: input.payload.pendingReason, waitingOn: input.payload.waitingOn, expectedAt: input.payload.expectedAt, pendingReference: input.payload.pendingReference, tellCustomer: input.payload.tellCustomer });
      } else {
        if (!input.payload.priorityId) throw new ValidationError('priorityId required');
        await updateTicket(ctx, id, { priorityId: input.payload.priorityId });
      }
      await ctx.tx.execute(sql`RELEASE SAVEPOINT bulk_item`);
      results.push({ id, ok: true });
    } catch (err) {
      await ctx.tx.execute(sql`ROLLBACK TO SAVEPOINT bulk_item`);
      results.push({ id, ok: false, error: (err as Error).message });
    }
  }
  return { results, succeeded: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
}

export type { TicketType };
