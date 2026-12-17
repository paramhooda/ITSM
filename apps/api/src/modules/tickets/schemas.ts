import { z } from 'zod';
import { TICKET_TYPES, LINK_TYPES, CHANGE_TYPES, SCOPE_STATUSES, SLA_OUTCOMES, WAITING_ON } from '@itsm/shared';
import { paginationSchema, sortSchema } from '@/core/pagination';
import { knownErrorPatchSchema } from '@/modules/known-errors/schemas';
import { SLA_STATES } from '@/modules/sla/predicates';

const uuid = z.string().uuid();
const nullableUuid = uuid.nullable().optional();
const jsonRecord = z.record(z.string(), z.unknown());

/** Boolean query flags (`?mine=true`); `z.coerce.boolean()` would treat "false" as true. */
export const boolQ = z
  .enum(['true', 'false', '1', '0'])
  .optional()
  .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1'));

export const changeDetailsSchema = z.object({
  changeType: z.enum(CHANGE_TYPES).optional(),
  riskId: nullableUuid,
  riskAssessment: z.string().max(10000).nullable().optional(),
  impactAssessment: z.string().max(10000).nullable().optional(),
  justification: z.string().max(10000).nullable().optional(),
  implementationPlan: z.string().max(20000).nullable().optional(),
  testPlan: z.string().max(20000).nullable().optional(),
  backoutPlan: z.string().max(20000).nullable().optional(),
  communicationPlan: z.string().max(20000).nullable().optional(),
  scheduledStart: z.coerce.date().nullable().optional(),
  scheduledEnd: z.coerce.date().nullable().optional(),
  actualStart: z.coerce.date().nullable().optional(),
  actualEnd: z.coerce.date().nullable().optional(),
  downtimeExpectedMinutes: z.number().int().min(0).nullable().optional(),
  cabNotes: z.string().max(10000).nullable().optional(),
  implementationNotes: z.string().max(20000).nullable().optional(),
  pirNotes: z.string().max(20000).nullable().optional(),
  pirOutcome: z.string().max(200).nullable().optional(),
});
export type ChangeDetailsInput = z.infer<typeof changeDetailsSchema>;

export const problemDetailsSchema = z.object({
  symptoms: z.string().max(20000).nullable().optional(),
  investigation: z.string().max(20000).nullable().optional(),
  rootCause: z.string().max(20000).nullable().optional(),
  workaround: z.string().max(20000).nullable().optional(),
  isKnownError: z.boolean().optional(),
  permanentFix: z.string().max(20000).nullable().optional(),
  kbArticleId: nullableUuid,
  impactSummary: z.string().max(10000).nullable().optional(),
  // Known-error lifecycle fields (status, fix change, customer wording) share the problem patch so the ProblemForm saves everything at once.
}).extend(knownErrorPatchSchema.shape);
export type ProblemDetailsInput = z.infer<typeof problemDetailsSchema>;

export const createTicketSchema = z.object({
  type: z.enum(TICKET_TYPES),
  customerId: uuid,
  siteId: nullableUuid,
  serviceId: nullableUuid,
  contractId: nullableUuid,
  title: z.string().trim().min(3).max(300),
  description: z.string().max(50000).nullable().optional(),
  categoryId: nullableUuid,
  subcategoryId: nullableUuid,
  priorityId: nullableUuid,
  impactId: nullableUuid,
  urgencyId: nullableUuid,
  statusId: nullableUuid,
  sourceId: nullableUuid,
  assignedTeamId: nullableUuid,
  assigneeId: nullableUuid,
  requesterUserId: nullableUuid,
  requesterContactId: nullableUuid,
  primaryCiId: nullableUuid,
  primaryAssetId: nullableUuid,
  ciIds: z.array(uuid).max(100).optional(),
  assetIds: z.array(uuid).max(100).optional(),
  watcherIds: z.array(uuid).max(50).optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(30).optional(),
  customFields: jsonRecord.optional(),
  catalogItemId: nullableUuid,
  formData: jsonRecord.optional(),
  securitySeverityId: nullableUuid,
  isMajor: z.boolean().optional(),
  parentTicketId: nullableUuid,
  slaPolicyId: nullableUuid,
  externalRef: z.string().max(200).nullable().optional(),
  change: changeDetailsSchema.optional(),
  /** A standard change template to raise the change from (prefills the plans; a pre-approved template skips approval). */
  changeTemplateId: uuid.optional(),
  problem: problemDetailsSchema.optional(),
});
/**
 * The service's input: the route's body plus `raisedBy`, a service-level field the
 * preventive-maintenance module sets (the creation rules exempt such tickets and the
 * requester defaults to the primary contact). `POST /tickets` never carries it: the
 * body schema omits it and Zod strips unknown keys.
 */
export type CreateTicketInput = z.infer<typeof createTicketSchema> & { raisedBy?: 'pm' | null };

export const updateTicketSchema = z.object({
  title: z.string().trim().min(3).max(300).optional(),
  description: z.string().max(50000).nullable().optional(),
  siteId: nullableUuid,
  serviceId: nullableUuid,
  contractId: nullableUuid,
  categoryId: nullableUuid,
  subcategoryId: nullableUuid,
  priorityId: nullableUuid,
  impactId: nullableUuid,
  urgencyId: nullableUuid,
  sourceId: nullableUuid,
  requesterUserId: nullableUuid,
  requesterContactId: nullableUuid,
  primaryCiId: nullableUuid,
  primaryAssetId: nullableUuid,
  tags: z.array(z.string().trim().min(1).max(50)).max(30).optional(),
  customFields: jsonRecord.optional(),
  formData: jsonRecord.optional(),
  securitySeverityId: nullableUuid,
  isMajor: z.boolean().optional(),
  parentTicketId: nullableUuid,
  slaPolicyId: nullableUuid,
  externalRef: z.string().max(200).nullable().optional(),
  resolutionNotes: z.string().max(20000).nullable().optional(),
});
export type UpdateTicketInput = z.infer<typeof updateTicketSchema>;

/** Entering a wait: the reason (mandatory, enforced by the service), the party, the expected end, a reference, and whether the reason is a reply the customer reads. */
const pendingFields = {
  pendingReason: z.string().trim().max(2000).nullable().optional(),
  waitingOn: z.enum(WAITING_ON).nullable().optional(),
  expectedAt: z.coerce.date().nullable().optional(),
  pendingReference: z.string().trim().max(200).nullable().optional(),
  tellCustomer: z.boolean().optional(),
};

export const statusChangeSchema = z.object({
  statusId: uuid,
  resolutionCodeId: nullableUuid,
  resolutionNotes: z.string().max(20000).nullable().optional(),
  closureCodeId: nullableUuid,
  /** A change's Mark implemented or Failed: what was done and the actual times, given with the move (`enforcement.change_implementation_notes_required`). */
  implementationNotes: z.string().max(20000).nullable().optional(),
  actualStart: z.coerce.date().nullable().optional(),
  actualEnd: z.coerce.date().nullable().optional(),
  comment: z.string().max(20000).nullable().optional(),
  ...pendingFields,
});

export const resolveSchema = z.object({
  resolutionCodeId: nullableUuid,
  resolutionNotes: z.string().trim().min(1).max(20000),
  comment: z.string().max(20000).nullable().optional(),
});

export const closeSchema = z.object({ closureCodeId: nullableUuid, comment: z.string().max(20000).nullable().optional() });
export const reopenSchema = z.object({ comment: z.string().max(20000).nullable().optional() });
export const cancelSchema = z.object({ closureCodeId: nullableUuid, comment: z.string().max(20000).nullable().optional() });

export const assignSchema = z.object({
  teamId: nullableUuid,
  assigneeId: nullableUuid,
  autoProgress: z.boolean().optional(),
  comment: z.string().max(2000).nullable().optional(),
});

export const escalateSchema = z.object({ reason: z.string().trim().min(1).max(2000), notifyRoles: z.array(z.string()).optional() });

// ---- major incidents
const recipientFlagsSchema = z.object({
  requester: z.boolean().optional(),
  assignee: z.boolean().optional(),
  team: z.boolean().optional(),
  watchers: z.boolean().optional(),
  manager: z.boolean().optional(),
  customerContacts: z.boolean().optional(),
  approvers: z.boolean().optional(),
  accountManager: z.boolean().optional(),
  roles: z.array(z.string().max(64)).max(20).optional(),
  users: z.array(uuid).max(50).optional(),
  emails: z.array(z.string().email()).max(50).optional(),
});
const bridgeUrl = z.string().trim().max(500).refine((v) => !v || /^https?:\/\//i.test(v), 'Bridge link must start with http:// or https://').nullable().optional();
const pirAction = z.object({ id: z.string().max(64), text: z.string().trim().min(1).max(500), ownerId: nullableUuid, dueAt: z.string().datetime({ offset: true }).nullable().optional(), done: z.boolean().default(false) });
export const majorDeclareSchema = z.object({ reason: z.string().trim().max(2000).nullable().optional(), bridgeUrl, commanderUserId: nullableUuid, commsLeadUserId: nullableUuid, portalBanner: z.boolean().optional(), updateIntervalMinutes: z.number().int().min(5).max(1440).optional() });
export type MajorDeclareInput = z.infer<typeof majorDeclareSchema>;
export const majorDemoteSchema = z.object({ reason: z.string().trim().max(2000).nullable().optional() });
export const majorPatchSchema = z.object({
  bridgeUrl,
  bridgeNotes: z.string().max(4000).nullable().optional(),
  commanderUserId: nullableUuid,
  commsLeadUserId: nullableUuid,
  portalBanner: z.boolean().optional(),
  updateIntervalMinutes: z.number().int().min(5).max(1440).optional(),
  pirWhatHappened: z.string().max(8000).nullable().optional(),
  pirImpact: z.string().max(8000).nullable().optional(),
  pirRootCause: z.string().max(8000).nullable().optional(),
  pirActions: z.array(pirAction).max(50).optional(),
  status: z.enum(['active', 'resolved', 'review_done']).optional(),
});
export type MajorPatchInput = z.infer<typeof majorPatchSchema>;
export const majorUpdateSchema = z.object({ body: z.string().trim().min(1).max(8000), kind: z.enum(['stakeholder', 'internal']).default('stakeholder'), audience: recipientFlagsSchema.optional(), channels: z.array(z.enum(['email', 'in_app', 'whatsapp'])).max(3).optional(), portalBanner: z.boolean().optional() });
export type MajorUpdateInput = z.infer<typeof majorUpdateSchema>;
export const majorChildSchema = z.object({ ticketId: uuid.optional(), number: z.string().trim().max(40).optional() }).refine((v) => !!v.ticketId || !!v.number, { message: 'Give a ticket id or number' });
export const majorListQuerySchema = z.object({ status: z.enum(['active', 'resolved', 'review_done', 'demoted', 'all']).optional(), customerId: uuid.optional(), q: z.string().max(200).optional(), page: z.coerce.number().int().min(1).optional(), pageSize: z.coerce.number().int().min(1).max(100).optional() });
export type MajorListQuery = z.infer<typeof majorListQuerySchema>;

export const scopeOverrideSchema = z.object({ scopeStatus: z.enum(SCOPE_STATUSES), scopeNote: z.string().max(2000).nullable().optional(), scopeContractId: nullableUuid });

/** `type` decides whether the contract rule (incidents and requests) applies to the preview's explanation; default incident. */
export const scopePreviewSchema = z.object({ customerId: uuid, serviceId: nullableUuid, siteId: nullableUuid, ticketCategoryId: nullableUuid, primaryCiId: nullableUuid, type: z.enum(TICKET_TYPES).optional() });
/** The new-ticket form's routing preview (what the routing would decide for the ticket being typed, shown under the Team field before Create); `sourceId` defaults to the `engineer` source as a staff ticket does on Create. */
export const assignmentPreviewSchema = z.object({ ticketType: z.enum(TICKET_TYPES), customerId: uuid, categoryId: nullableUuid, subcategoryId: nullableUuid, serviceId: nullableUuid, siteId: nullableUuid, priorityId: nullableUuid, sourceId: nullableUuid });
export type AssignmentPreviewInput = z.infer<typeof assignmentPreviewSchema>;

export const commentSchema = z.object({
  kind: z.enum(['comment', 'work_note', 'resolution']).default('comment'),
  body: z.string().trim().min(1).max(50000),
  minutesSpent: z.number().int().min(1).max(24 * 60).nullable().optional(),
  workType: z.string().max(40).optional(),
  billable: z.boolean().optional(),
  /** Reply and wait: the status the ticket moves to after the comment, which becomes the reason (staff only). */
  then: z.object({ statusId: uuid, expectedAt: z.coerce.date().nullable().optional(), pendingReference: z.string().trim().max(200).nullable().optional(), waitingOn: z.enum(WAITING_ON).nullable().optional() }).nullable().optional(),
});

export const commentEditSchema = z.object({ body: z.string().trim().min(1).max(50000) });

export const linkSchema = z.object({ targetTicketId: uuid.optional(), targetNumber: z.string().trim().max(40).optional(), linkType: z.enum(LINK_TYPES).default('related') }).refine((v) => v.targetTicketId || v.targetNumber, { message: 'targetTicketId or targetNumber is required' });

export const idsSchema = z.object({ ids: z.array(uuid).max(200) });

export const taskSchema = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().max(10000).nullable().optional(),
  status: z.enum(['open', 'in_progress', 'done', 'cancelled']).optional(),
  assigneeId: nullableUuid,
  teamId: nullableUuid,
  dueAt: z.coerce.date().nullable().optional(),
  sortOrder: z.number().int().optional(),
});
export const taskPatchSchema = taskSchema.partial();

export const timeEntrySchema = z.object({
  minutes: z.number().int().min(1).max(24 * 60 * 7),
  description: z.string().max(2000).nullable().optional(),
  workType: z.enum(['remote', 'onsite', 'travel', 'other']).default('remote'),
  billable: z.boolean().optional(),
  startedAt: z.coerce.date().nullable().optional(),
  entitlementId: nullableUuid,
  userId: nullableUuid,
});

export const watcherSchema = z.object({ userId: uuid.optional() });

/** `onBehalf`: staff deciding a step addressed to someone else say so (`enforcement.approve_on_behalf_note_required` asks it with a note). */
export const decideSchema = z.object({ decision: z.enum(['approved', 'rejected']), comment: z.string().max(5000).nullable().optional(), onBehalf: z.boolean().optional() });
/**
 * Who is asked to approve when no catalog workflow applies: `customer` is anyone who may approve for the ticket's
 * organisation (the holders of `portal:approve`: its administrators and its customer approvers), or one of them by user
 * id (`customer_admin` is kept as an alias of `customer`); `user` a staff user or an approver of the organisation by id;
 * `role` an internal role by key (a customer role key is the organisation step); `team` a team by id. At most one of
 * `approver` and `approvalWorkflowId` (the service refuses both); neither falls back to the catalog item's workflow,
 * then the "CAB approval" / "Customer approval" workflow, then the first active one.
 */
export const approverSchema = z.object({ kind: z.enum(['customer', 'customer_admin', 'user', 'role', 'team']), ref: z.string().max(200).nullable().optional() });
export const requestApprovalSchema = z.object({
  approvalWorkflowId: nullableUuid,
  approver: approverSchema.nullable().optional(),
  /** What needs approving, shown to the approver and to the requester; required under `enforcement.approval_purpose_required`, else defaults to "Approval for <title>". */
  purpose: z.string().trim().min(3).max(2000).optional(),
  dueAt: z.coerce.date().nullable().optional(),
});
export type RequestApprovalInput = z.infer<typeof requestApprovalSchema>;
export const withdrawApprovalSchema = z.object({ reason: z.string().max(2000).nullable().optional() });

export const bulkSchema = z.object({
  ids: z.array(uuid).min(1).max(200),
  action: z.enum(['assign', 'status', 'priority']),
  payload: z.object({ teamId: nullableUuid, assigneeId: nullableUuid, statusId: uuid.optional(), priorityId: uuid.optional(), comment: z.string().max(2000).nullable().optional(), ...pendingFields }).default({}),
});

/** A comma-separated list (`?priorityId=a,b`): every element must satisfy `item`; the raw string is kept so `csv()` splits it once in `buildWhere`. */
export const csvOf = (item: z.ZodType<string>, max = 800) => z.string().max(max).refine((v) => v.split(',').map((x) => x.trim()).filter(Boolean).every((x) => item.safeParse(x).success), 'Invalid list value');
export const dateParam = z.string().max(40).refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid date');

export const listQuerySchema = paginationSchema.merge(sortSchema).extend({
  q: z.string().max(200).optional(),
  type: z.enum(TICKET_TYPES).optional(),
  customerId: uuid.optional(),
  siteId: uuid.optional(),
  serviceId: uuid.optional(),
  statusId: csvOf(uuid).optional(),
  statusCategory: z.string().optional(),
  /** Who the ticket waits on (`pending_waiting_on`), a comma list of customer, vendor, change, agreement, internal; `customer` is the one word for "waiting on the customer" on every surface. */
  waitingOn: csvOf(z.enum(WAITING_ON), 80).optional(),
  /** Comma lists: a dashboard breakdown ("P1 and P2", "breached or at risk", "every domain but security") opens the list with exactly its predicate. */
  priorityId: csvOf(uuid).optional(),
  assigneeId: uuid.optional(),
  teamId: csvOf(uuid).optional(),
  /** A node of the classification tree at any level: a root id matches every category under it, a category itself, a leaf the subcategory. */
  categoryId: uuid.optional(),
  /** Only tickets whose leaf is a catalog's `Other` (the taxonomy review loop). */
  other: boolQ,
  /** Only tickets classified to an area alone (`category_id` names a classification root: the requester knew the area, not the catalog). */
  areaOnly: boolQ,
  domain: csvOf(z.string().max(40)).optional(),
  scopeStatus: z.enum(SCOPE_STATUSES).optional(),
  slaState: csvOf(z.enum(SLA_STATES), 40).optional(),
  breachRisk: z.enum(['high', 'medium', 'low']).optional(),
  sentiment: z.enum(['unhappy', 'angry', 'negative', 'neutral', 'positive']).optional(),
  /** Date ranges: a date-only value covers the whole day (`createdTo=2026-10-06` includes that day); a timestamp is exact. */
  createdFrom: dateParam.optional(),
  createdTo: dateParam.optional(),
  resolvedFrom: dateParam.optional(),
  resolvedTo: dateParam.optional(),
  /** The resolution clock's outcome (met or breached) and the day window it ended in (the SLA compliance donut's doors); the window needs the outcome, `buildWhere` refuses it alone. */
  slaOutcome: z.enum(SLA_OUTCOMES).optional(),
  slaEndedFrom: dateParam.optional(),
  slaEndedTo: dateParam.optional(),
  unassigned: boolQ,
  mine: boolQ,
  watching: boolQ,
  isMajor: boolQ,
  open: boolQ,
  tags: z.string().optional(),
  primaryCiId: uuid.optional(),
  assetId: uuid.optional(),
  catalogItemId: uuid.optional(),
  securitySeverityId: csvOf(uuid).optional(),
  requesterUserId: uuid.optional(),
  parentTicketId: uuid.optional(),
  /** Change filters (type, risk level with `none` = not assessed, window start between two dates). */
  changeType: z.enum(CHANGE_TYPES).optional(),
  riskLevel: z.enum(['low', 'medium', 'high', 'none']).optional(),
  scheduledFrom: dateParam.optional(),
  scheduledTo: dateParam.optional(),
  /** Problems flagged as known errors (true) or not (false). */
  knownError: boolQ,
  /** Only tickets with open or in-progress tasks (the door of "Resolved tickets automatic closure cannot close" on Administration → Overview). */
  openTasks: boolQ,
  /** Only changes (not standard) whose post-implementation review lacks its outcome or notes (the door of "Changes automatic closure cannot close" on Administration → Overview). */
  pirMissing: boolQ,
  /** Only major incidents whose post-incident review is not complete (the door of "Major incidents automatic closure cannot close" on Administration → Overview). */
  majorReviewMissing: boolQ,
  /** Only tickets with no classification or an area alone (with `sourceId`, the door of "Alert tickets without a classification"). */
  unclassified: boolQ,
  /** Only tickets raised for a customer that was still being set up (`customFields.onboarding`; the door of "Tickets on customers still being set up" on Administration → Overview). */
  onboarding: boolQ,
  /** Only incidents and requests created with no covering contract (`customFields.noCoveringContract`; the door of "Tickets with no covering contract"). */
  noCoveringContract: boolQ,
  /** The ticket source (a comma list of `ticket_source` option ids: monitoring, SIEM, the API). */
  sourceId: csvOf(uuid).optional(),
  /** Customer satisfaction: rated, low (at or below the low-rating threshold), pending (survey awaiting an answer), unrated (ended without a rating). */
  csat: z.enum(['rated', 'low', 'pending', 'unrated']).optional(),
  fields: z.enum(['min', 'full']).optional(),
});
export type ListQuery = z.infer<typeof listQuerySchema>;

/** Stats accept every list filter (the paging/sort/projection fields are meaningless for aggregates). */
export const statsQuerySchema = listQuerySchema.omit({ page: true, pageSize: true, sort: true, order: true, fields: true });
/** The list filters alone (every key optional): what `buildWhere`/`ticketStats` consume; callers may pass a subset. */
export type StatsQuery = Partial<z.infer<typeof statsQuerySchema>>;

export const savedViewSchema = z.object({
  name: z.string().trim().min(1).max(100),
  entity: z.string().max(40).default('ticket'),
  filters: jsonRecord.default({}),
  columns: z.array(z.string()).default([]),
  sort: z.string().max(60).nullable().optional(),
  isShared: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});
export type SavedViewInput = z.infer<typeof savedViewSchema>;
