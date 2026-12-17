import { z } from 'zod';

export const uuid = z.string().uuid();
const addr = z.record(z.string(), z.string().max(300));
const tz = z.string().max(64);

export const customerCreate = z.object({
  code: z.string().min(1).max(32).regex(/^[A-Za-z0-9._-]+$/, 'Letters, digits, dot, dash and underscore only').optional(),
  name: z.string().min(1).max(200),
  legalName: z.string().max(300).nullable().optional(),
  industryId: uuid.nullable().optional(),
  typeId: uuid.nullable().optional(),
  statusId: uuid.nullable().optional(),
  accountManagerId: uuid.nullable().optional(),
  website: z.string().max(300).nullable().optional(),
  phone: z.string().max(50).nullable().optional(),
  email: z.string().max(200).nullable().optional(),
  address: addr.optional(),
  timezone: tz.optional(),
  notes: z.string().max(8000).nullable().optional(),
  tags: z.array(z.string().max(50)).max(50).optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  isActive: z.boolean().optional(),
  /**
   * `start` (the default): the customer begins its guided setup (status Onboarding, `onboarding_completed_at` null; a
   * given `statusId` other than `prospect` is refused). `skip`: created live with the given or default status and the
   * stamp written (imports, scripts and the demo's live customers; audited `onboarding.skip`).
   */
  onboarding: z.enum(['start', 'skip']).optional(),
});
export type CustomerCreate = z.infer<typeof customerCreate>;
export const customerPatch = customerCreate.omit({ onboarding: true }).partial();
export type CustomerPatch = z.infer<typeof customerPatch>;

export const customerListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
  sort: z.enum(['name', 'code', 'createdAt', 'status', 'openTickets', 'activeContracts']).optional(),
  order: z.enum(['asc', 'desc']).optional(),
  q: z.string().max(200).optional(),
  statusId: uuid.optional(),
  typeId: uuid.optional(),
  industryId: uuid.optional(),
  accountManagerId: uuid.optional(),
  tag: z.string().max(50).optional(),
  isActive: z.enum(['true', 'false', 'all']).optional(),
  /** `none`: customers with no configuration item and no asset (the door of the CI rule's exemption count on Administration → Overview); `any`: the rest. */
  cmdb: z.enum(['none', 'any']).optional(),
  /** `none`: customers with nobody who may approve (the door of the approver count on Administration → Overview; the same predicate as `canApproveFor`); `any`: the rest. */
  approver: z.enum(['none', 'any']).optional(),
  /** `none`: customers with no live contract (a covering status whose end date is today or later; the door of "Live customers with no active contract" on Administration → Overview); `any`: the rest. */
  contract: z.enum(['none', 'any']).optional(),
  /** `complete`: live customers; `incomplete`: still being set up (stamp null, not a prospect); `prospect`: parked prospects; `all` (the default): everyone. */
  onboarding: z.enum(['complete', 'incomplete', 'prospect', 'all']).optional(),
  /** `true`: live customers only (set up or skipped, not a prospect); passed by the ticket picker alone while `customer_live_before_tickets` is `all`. */
  live: z.enum(['true', 'false']).optional(),
  fields: z.enum(['min', 'full']).optional(),
});
export type CustomerListQuery = z.infer<typeof customerListQuery>;

/** GET /customers/summary: the list filters without paging/sort/projection. */
export const customerSummaryQuery = customerListQuery.omit({ page: true, pageSize: true, sort: true, order: true, fields: true });
export type CustomerSummaryQuery = z.infer<typeof customerSummaryQuery>;

export const siteInput = z.object({
  code: z.string().min(1).max(32).regex(/^[A-Za-z0-9._-]+$/, 'Letters, digits, dot, dash and underscore only').optional(),
  name: z.string().min(1).max(200),
  typeId: uuid.nullable().optional(),
  address: addr.optional(),
  timezone: tz.nullable().optional(),
  phone: z.string().max(50).nullable().optional(),
  isPrimary: z.boolean().optional(),
  isActive: z.boolean().optional(),
  businessHoursCalendarId: uuid.nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
});
export type SiteInput = z.infer<typeof siteInput>;

export const contactInput = z.object({
  name: z.string().min(1).max(200),
  siteId: uuid.nullable().optional(),
  userId: uuid.nullable().optional(),
  email: z.string().email().max(200).nullable().optional().or(z.literal('')),
  phone: z.string().max(50).nullable().optional(),
  mobile: z.string().max(50).nullable().optional(),
  title: z.string().max(120).nullable().optional(),
  department: z.string().max(120).nullable().optional(),
  isPrimary: z.boolean().optional(),
  isEscalation: z.boolean().optional(),
  escalationLevel: z.coerce.number().int().min(1).max(20).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  isActive: z.boolean().optional(),
  whatsappOptIn: z.boolean().optional(),
});
export type ContactInput = z.infer<typeof contactInput>;

/** POST /customers/:id/onboarding/complete: the go-live body. */
export const onboardingCompleteBody = z.object({
  /** The draft to activate (or the covering contract to keep) when the customer has more than one choice. */
  contractId: uuid.optional(),
  /** Stamp the customer live without the checks (imports and migrations; audited). */
  skip: z.boolean().optional(),
});
export type OnboardingCompleteBody = z.infer<typeof onboardingCompleteBody>;

/** POST /customers/:id/users: a portal user of the customer, created by `customers:manage` (the stepper's step 3 and the record's Users tab). */
export const customerUserCreate = z.object({
  name: z.string().min(1).max(200),
  email: z.string().email().max(200),
  phone: z.string().max(50).nullable().optional(),
  title: z.string().max(100).nullable().optional(),
  /** The portal role: `customer_user` (the default) or `customer_admin` (who approves by role). */
  role: z.enum(['customer_user', 'customer_admin']).optional(),
  /** Give a plain user the approval right (the Customer approver role beside the base role). */
  canApprove: z.boolean().optional(),
  /** Link the user to one of the customer's contacts (`contacts.userId`). */
  contactId: uuid.nullable().optional(),
  timezone: tz.optional(),
});
export type CustomerUserCreate = z.infer<typeof customerUserCreate>;
