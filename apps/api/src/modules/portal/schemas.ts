import { z } from 'zod';
import { ASSET_LIFECYCLE, LICENCE_STATUSES, SLA_OUTCOMES, STATUS_CATEGORIES, TICKET_TYPES } from '@itsm/shared';
import { paginationSchema } from '@/core/pagination';
import { boolQ, csvOf, dateParam } from '@/modules/tickets/schemas';
import { SLA_STATES } from '@/modules/sla/predicates';
import { answerBody } from '@/modules/surveys/schemas';

const uuid = z.string().uuid();
const parts = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);
const nullableUuid = uuid.nullable().optional();

/** `?customerId=` is only honoured for MSP users previewing a customer's portal (see service `resolvePortalCustomer`). */
export const previewQuery = z.object({ customerId: uuid.optional() });

export const PORTAL_STATUS_CHIPS = ['open', 'awaiting', 'resolved', 'closed', 'rate', 'all'] as const;
export type PortalStatusChip = (typeof PORTAL_STATUS_CHIPS)[number];

/**
 * The portal ticket list on the staff list's vocabulary (`statusCategory`,
 * `statusId`, `waitingOn` (customer only), `priorityId`, `serviceId`, `slaState`, `csat`, the created and
 * resolved ranges, the SLA outcome with its window), so a dashboard number links into it with exactly the
 * predicate it was counted with. The portal's own chip (`status`) and priority
 * key (`priority`) stay as aliases; the service maps them (`portalListParams`).
 * Without any status key the open categories apply; `statusCategory=any`
 * lifts the status filter. Every staff-only key (customer, assignee, team,
 * domain, risk, major, known error) is unknown here and stripped by the route.
 * Kept unrefined: `portalTicketStatsQuery` derives from it with `.omit()`.
 */
export const ticketListQuery = paginationSchema.extend({
  customerId: uuid.optional(),
  /** The portal status chip (alias): open, awaiting (= `waitingOn=customer` on the open categories), resolved, closed, rate (resolved or closed with a live survey) or all. */
  status: z.enum(PORTAL_STATUS_CHIPS).optional(),
  /** What waits on the organisation (`pending_waiting_on = 'customer'`: a reply or an approval); the only value a customer may ask for, every other party is the desk's business (422). */
  waitingOn: z.literal('customer').optional(),
  /** Every ticket type: the organisation sees its problems and changes as well, so the list's type pills (and the home's open-by-type slices) cover all four. */
  type: z.enum(TICKET_TYPES).optional(),
  q: z.string().max(200).optional(),
  siteId: uuid.optional(),
  /** Priority key (p1..p5) or id (alias), as the portal home's "by priority" bars linked to it. */
  priority: z.string().max(40).optional(),
  mine: boolQ.optional(),
  /** Comma list of status categories; `any` lifts the status filter and stands alone (an unknown category is refused rather than an empty list). */
  statusCategory: csvOf(z.enum([...STATUS_CATEGORIES, 'any']), 120)
    .refine((v) => !(parts(v).includes('any') && parts(v).length > 1), '"any" lifts the status filter and cannot be combined with a category')
    .optional(),
  statusId: csvOf(uuid).optional(),
  priorityId: csvOf(uuid).optional(),
  serviceId: uuid.optional(),
  slaState: csvOf(z.enum(SLA_STATES), 40).optional(),
  /** `pending`: the tickets still to rate (a live survey on a resolved or closed ticket). */
  csat: z.enum(['pending']).optional(),
  /** Date ranges: a date-only value covers the whole day; a timestamp is exact. */
  createdFrom: dateParam.optional(),
  createdTo: dateParam.optional(),
  resolvedFrom: dateParam.optional(),
  resolvedTo: dateParam.optional(),
  /** The resolution clock's outcome and the day window it ended in: the home's SLA compliance doors (the window needs the outcome, the service refuses it alone). */
  slaOutcome: z.enum(SLA_OUTCOMES).optional(),
  slaEndedFrom: dateParam.optional(),
  slaEndedTo: dateParam.optional(),
  sort: z.enum(['createdAt', 'updatedAt', 'lastActivityAt', 'dueAt', 'priority', 'number', 'status']).optional(),
  order: z.enum(['asc', 'desc']).optional(),
});
export type TicketListQuery = z.infer<typeof ticketListQuery>;

/** `GET /portal/tickets/stats` takes every list filter (paging and sort are meaningless for aggregates). */
export const portalTicketStatsQuery = ticketListQuery.omit({ page: true, pageSize: true, sort: true, order: true });
export type PortalTicketStatsQuery = z.infer<typeof portalTicketStatsQuery>;

/**
 * `POST /portal/tickets`. Every field stays optional in the schema: which ones an
 * incident needs is decided at runtime by the `portal.issue_form.*` settings
 * (`createPortalTicket` refuses with `{ missing }`), so an administrator's change
 * applies without a deployment. `categoryId` is a root or a category of the list
 * `GET /portal/classification` serves (a root alone when the requester is not sure
 * of the category); `areaOther` with no `categoryId` is "Something else" (the desk
 * classifies). `affectedUsers` and `contactPhone` land in the ticket's custom fields.
 */
export const createTicketBody = z.object({
  type: z.enum(['incident', 'request']),
  title: z.string().trim().min(3).max(300),
  description: z.string().max(50000).nullable().optional(),
  siteId: nullableUuid,
  serviceId: nullableUuid,
  catalogItemId: nullableUuid,
  formData: z.record(z.string(), z.unknown()).optional(),
  categoryId: nullableUuid,
  areaOther: z.boolean().optional(),
  impactId: nullableUuid,
  urgencyId: nullableUuid,
  ciId: nullableUuid,
  assetId: nullableUuid,
  affectedUsers: z.number().int().min(1).max(100000).nullable().optional(),
  contactPhone: z.string().trim().max(50).nullable().optional(),
});
export type CreateTicketBody = z.infer<typeof createTicketBody>;

/** `GET /portal/classification`: the customer-safe areas and categories for one ticket type (incidents for now). */
export const classificationQuery = previewQuery.extend({ type: z.enum(['incident']).default('incident') });
export type ClassificationQuery = z.infer<typeof classificationQuery>;

/**
 * `POST /portal/tickets/preview`: what the issue form shows before submitting (the
 * priority from the matrix, the scope, the contract and its targets in words, the
 * team) and which required fields are still missing. Every field is optional: the
 * form calls it as the requester picks; the summary and the details travel only so
 * the missing line (and the assistant's preview) can name them.
 */
export const previewBody = z.object({
  title: z.string().trim().max(300).nullable().optional(),
  description: z.string().max(50000).nullable().optional(),
  siteId: nullableUuid,
  serviceId: nullableUuid,
  categoryId: nullableUuid,
  areaOther: z.boolean().optional(),
  impactId: nullableUuid,
  urgencyId: nullableUuid,
  ciId: nullableUuid,
  assetId: nullableUuid,
});
export type PreviewBody = z.infer<typeof previewBody>;

export const commentBody = z.object({ body: z.string().trim().min(1).max(50000) });
export const reopenBody = z.object({ reason: z.string().trim().min(1).max(20000) });
export const closeConfirmBody = z.object({ comment: z.string().trim().max(20000).nullable().optional() }).optional();

/** The customer's rating of a resolved or closed ticket. */
export const surveyAnswerBody = answerBody;
export type SurveyAnswerBody = z.infer<typeof surveyAnswerBody>;

export const decideBody = z.object({ decision: z.enum(['approved', 'rejected']), comment: z.string().max(5000).nullable().optional() });

export const slaQuery = previewQuery.extend({ days: z.coerce.number().int().min(1).max(365).default(30) });

export const PORTAL_ASSET_EXPIRING = ['warranty30', 'warranty90', 'amc30', 'amc90', 'expired'] as const;

export const assetListQuery = paginationSchema.extend({
  customerId: uuid.optional(),
  q: z.string().max(200).optional(),
  siteId: uuid.optional(),
  categoryId: uuid.optional(),
  lifecycleStage: z.enum(ASSET_LIFECYCLE).optional(),
  /** Coverage chips of the portal assets page: ends within 30 / 90 days, or already lapsed (warranty or AMC). */
  expiring: z.enum(PORTAL_ASSET_EXPIRING).optional(),
  sort: z.enum(['tag', 'name', 'warrantyEnd', 'amcEnd', 'createdAt', 'updatedAt']).optional(),
  order: z.enum(['asc', 'desc']).optional(),
});
export type AssetListQuery = z.infer<typeof assetListQuery>;

export const ciListQuery = paginationSchema.extend({
  customerId: uuid.optional(),
  q: z.string().max(200).optional(),
  siteId: uuid.optional(),
  typeId: uuid.optional(),
  status: z.string().max(32).optional(),
  criticality: z.string().max(32).optional(),
  sort: z.enum(['name', 'hostname', 'ipAddress', 'typeName', 'updatedAt', 'criticality']).optional(),
  order: z.enum(['asc', 'desc']).optional(),
});
export type CiListQuery = z.infer<typeof ciListQuery>;

/** The organisation's software licences (never the cost, the key or the paperwork) and installations. */
export const portalLicenceQuery = paginationSchema.extend({ customerId: uuid.optional(), q: z.string().max(200).optional(), status: z.enum(LICENCE_STATUSES).optional(), productId: uuid.optional() });
export type PortalLicenceQuery = z.infer<typeof portalLicenceQuery>;
export const portalInstallationQuery = paginationSchema.extend({ customerId: uuid.optional(), q: z.string().max(200).optional(), productId: uuid.optional() });
export type PortalInstallationQuery = z.infer<typeof portalInstallationQuery>;

/** Planned changes on the organisation's services: upcoming by default, or in progress, past (implemented or cancelled) or everything. */
export const plannedChangesQuery = previewQuery.extend({ state: z.enum(['upcoming', 'in_progress', 'past', 'all']).default('upcoming'), serviceId: uuid.optional() });
export type PlannedChangesQuery = z.infer<typeof plannedChangesQuery>;

export const maintenanceQuery = previewQuery.extend({ pastDays: z.coerce.number().int().min(1).max(365).default(90), futureDays: z.coerce.number().int().min(1).max(365).default(90) });

export const acknowledgeBody = z.object({
  name: z.string().trim().min(1).max(200),
  title: z.string().trim().max(120).nullable().optional(),
  notes: z.string().trim().max(5000).nullable().optional(),
  rating: z.number().int().min(1).max(5).nullable().optional(),
});
export type AcknowledgeBody = z.infer<typeof acknowledgeBody>;

/** The base portal roles (one per user). The approval right travels beside the base role as `canApprove` (the `customer_approver` role). */
export const PORTAL_ROLE_KEYS = ['customer_user', 'customer_admin'] as const;
export type PortalRoleKey = (typeof PORTAL_ROLE_KEYS)[number];
export const APPROVER_ROLE_KEY = 'customer_approver';

export const userListQuery = paginationSchema.extend({ customerId: uuid.optional(), q: z.string().max(200).optional(), status: z.enum(['active', 'disabled']).optional() });
export type UserListQuery = z.infer<typeof userListQuery>;

export const createUserBody = z.object({
  email: z.string().trim().email().max(200),
  name: z.string().trim().min(1).max(200),
  phone: z.string().trim().max(50).nullable().optional(),
  title: z.string().trim().max(100).nullable().optional(),
  role: z.enum(PORTAL_ROLE_KEYS).default('customer_user'),
  /** May approve on behalf of the organisation (an administrator holds the right by role; the flag is a no-op for one). */
  canApprove: z.boolean().optional(),
});
export type CreateUserBody = z.infer<typeof createUserBody>;

export const updateUserBody = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  phone: z.string().trim().max(50).nullable().optional(),
  title: z.string().trim().max(100).nullable().optional(),
  status: z.enum(['active', 'disabled']).optional(),
  role: z.enum(PORTAL_ROLE_KEYS).optional(),
  /** Grant or remove the approval right (written with the base role as one full role list). */
  canApprove: z.boolean().optional(),
  whatsappOptIn: z.boolean().optional(),
});
export type UpdateUserBody = z.infer<typeof updateUserBody>;
