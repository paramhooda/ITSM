/** Ticket types supported by the unified ticket model. */
export const TICKET_TYPES = ['incident', 'request', 'problem', 'change'] as const;
export type TicketType = (typeof TICKET_TYPES)[number];

export const TICKET_PREFIX: Record<TicketType, string> = {
  incident: 'INC',
  request: 'REQ',
  problem: 'PRB',
  change: 'CHG',
};

/**
 * Status categories: every configurable status maps to one of these so that
 * SLA clocks, dashboards and reports can reason about any custom status.
 */
export const STATUS_CATEGORIES = ['new', 'open', 'pending', 'resolved', 'closed', 'cancelled'] as const;
export type StatusCategory = (typeof STATUS_CATEGORIES)[number];

/**
 * The party a ticket in a wait is waiting on. A wait is a pending-category
 * status whose option metadata does not say `wait: false`; every ticket in a
 * wait carries a reason and one of these. Only waits outside the provider's
 * control (customer, supplier, change, agreed) stop the resolution and
 * restoration clocks; an internal hold keeps every clock running.
 */
export const WAITING_ON = ['customer', 'vendor', 'change', 'agreement', 'internal'] as const;
export type WaitingOn = (typeof WAITING_ON)[number];

/**
 * One table for the words of a wait: `staff` is what the service desk reads,
 * `customer` what the portal, the notifications and the assistant say to the
 * customer. An internal hold is never shown to the customer (they read the
 * type's working status), so its customer wording is neutral.
 */
export function waitingOnLabels(waitingOn: WaitingOn, opts: { approval?: boolean; canApprove?: boolean } = {}): { staff: string; customer: string } {
  switch (waitingOn) {
    case 'customer':
      if (opts.approval) return { staff: "Awaiting the customer's approval", customer: opts.canApprove ? 'Your approval is needed' : "Your organisation's approval is needed" };
      return { staff: 'Waiting on the customer', customer: 'We need something from you' };
    case 'vendor':
      return { staff: 'Waiting on a supplier or third party', customer: 'Waiting on a supplier or third party' };
    case 'change':
      return { staff: 'Waiting for a scheduled change', customer: 'Waiting for a scheduled change' };
    case 'agreement':
      return { staff: 'On hold as agreed with the customer', customer: 'On hold as agreed with you' };
    case 'internal':
    default:
      return { staff: opts.approval ? 'Awaiting internal approval' : 'On hold (internal)', customer: 'With the service desk' };
  }
}

/**
 * The transitions the lifecycle allows, by status category and by profile
 * (`tickets.transition_rules`). `strict` is the shipped matrix (ITIL: work moves
 * forward through pending into an end state, an ended ticket reopens into work,
 * nothing jumps from new to closed; a ticket in work with no fix to record may
 * close straight away, and a resolved ticket raised in error may still be
 * cancelled before it closes). `standard`, the default, is the ServiceNow base:
 * any move among new, open, pending and resolved; closed and cancelled tickets
 * come back to work through a reopen. `loose` keeps only Closed final. Closed
 * is final in every profile; Awaiting Approval is always reached through
 * Request approval (a rule of the transition core, not of the table). Applied
 * inside the one status transition of the API and read by the web to build its
 * status menus.
 */
export const TRANSITION_PROFILE_KEYS = ['strict', 'standard', 'loose'] as const;
export type TransitionProfile = (typeof TRANSITION_PROFILE_KEYS)[number];

/**
 * How a request raised from a catalog item is routed (`tickets.request_routing`): `item_team_first` applies the item's
 * fulfilment team before the assignment rules; `rules_first` evaluates the rules first and uses the item's team only
 * when none matches. Read by the ticket service and offered as a select on the Settings page.
 */
export const REQUEST_ROUTING_MODES = ['item_team_first', 'rules_first'] as const;
export type RequestRouting = (typeof REQUEST_ROUTING_MODES)[number];
const ALL_CATEGORIES: StatusCategory[] = ['new', 'open', 'pending', 'resolved', 'closed', 'cancelled'];
const WORK_AND_ENDED: StatusCategory[] = ['new', 'open', 'pending', 'resolved', 'closed', 'cancelled'];
export const TRANSITION_PROFILES: Record<TransitionProfile, Record<StatusCategory, StatusCategory[]>> = {
  strict: {
    new: ['open', 'pending', 'resolved', 'cancelled'],
    open: ['open', 'pending', 'resolved', 'closed', 'cancelled'],
    pending: ['open', 'pending', 'resolved', 'cancelled'],
    resolved: ['resolved', 'closed', 'open', 'new', 'cancelled'],
    closed: ['open', 'new'],
    cancelled: ['open', 'new'],
  },
  standard: {
    new: [...WORK_AND_ENDED],
    open: [...WORK_AND_ENDED],
    pending: [...WORK_AND_ENDED],
    resolved: [...WORK_AND_ENDED],
    closed: ['open', 'new'],
    cancelled: ['open', 'new'],
  },
  loose: {
    new: [...ALL_CATEGORIES],
    open: [...ALL_CATEGORIES],
    pending: [...ALL_CATEGORIES],
    resolved: [...ALL_CATEGORIES],
    closed: ['open', 'new'],
    cancelled: [...ALL_CATEGORIES],
  },
};
/** The shipped matrix, kept under its old name as the `strict` profile; read by nothing but `TRANSITION_PROFILES`. */
export const TICKET_TRANSITIONS: Record<StatusCategory, StatusCategory[]> = TRANSITION_PROFILES.strict;
/** The transition table of a profile; an unknown or missing value is the shipped default (`strict`). */
export function transitionsFor(profile: string | null | undefined): Record<StatusCategory, StatusCategory[]> {
  return TRANSITION_PROFILES[(profile ?? 'strict') as TransitionProfile] ?? TRANSITION_PROFILES.strict;
}

/** When putting a ticket on hold needs a written reason (`tickets.pending_reason_required`): only for a customer wait, always, or never. */
export const PENDING_REASON_MODES = ['customer', 'always', 'never'] as const;
export type PendingReasonMode = (typeof PENDING_REASON_MODES)[number];
/** Who must give a note when rejecting an approval (`approvals.rejection_note_required`). */
export const REJECTION_NOTE_MODES = ['none', 'portal', 'all'] as const;
export type RejectionNoteMode = (typeof REJECTION_NOTE_MODES)[number];
/** What a rejected change becomes (`approvals.rejected_change`): back to Draft to be revised, or ended as Rejected. */
export const REJECTED_CHANGE_MODES = ['return', 'rejected'] as const;
export type RejectedChangeMode = (typeof REJECTED_CHANGE_MODES)[number];

/** Scope classification of a ticket relative to the customer's contracts. Never a blocker. */
export const SCOPE_STATUSES = ['in_scope', 'out_of_scope', 'unknown'] as const;
export type ScopeStatus = (typeof SCOPE_STATUSES)[number];

export const SLA_METRICS = ['acknowledgement', 'response', 'restoration', 'resolution'] as const;
export type SlaMetric = (typeof SLA_METRICS)[number];

export const SLA_STATES = ['running', 'paused', 'met', 'breached', 'cancelled'] as const;
export type SlaState = (typeof SLA_STATES)[number];

/** Operational domains used to tag categories/defaults (NOC / SOC / AMC / Service Desk). */
export const DOMAINS = ['general', 'noc', 'soc', 'amc', 'service_desk'] as const;
export type Domain = (typeof DOMAINS)[number];

/** Configurable option lists (picklists) managed in Administration. */
export const OPTION_TYPES = [
  // The classification trees: root (service area or activity main) -> category (incident catalog or activity sub) -> leaf (incident type or change activity).
  'ticket_service_area',
  'ticket_category',
  'ticket_subcategory',
  'ticket_priority',
  'ticket_impact',
  'ticket_urgency',
  'ticket_status',
  'ticket_source',
  'resolution_code',
  'closure_code',
  'customer_type',
  'customer_status',
  'customer_industry',
  'site_type',
  'contract_type',
  'contract_status',
  'entitlement_type',
  'scope_header',
  'scope_category',
  'scope_type',
  'scope_status',
  'service_category',
  'service_subcategory',
  'service_status',
  'asset_category',
  'asset_status',
  'software_category',
  'field_visit_type',
  'field_visit_status',
  'pm_frequency',
  'change_type',
  'change_risk',
  'security_severity',
  'kb_type',
  'team_type',
  /** F1 to F4: the request fulfilment target a catalog item carries (hours and days in `metadata`); rows load in the SLA commit. */
  'fulfilment_class',
] as const;
export type OptionType = (typeof OPTION_TYPES)[number];

/**
 * Option types that hang off a parent type: a `parentId`, when sent, must reference an option of the parent type.
 * The ticket classification is a three-level chain: ticket_service_area (roots) -> ticket_category -> ticket_subcategory.
 */
export const OPTION_PARENT_TYPES: Partial<Record<OptionType, OptionType>> = {
  ticket_category: 'ticket_service_area',
  ticket_subcategory: 'ticket_category',
  service_subcategory: 'service_category',
};

/**
 * Child types whose parent is optional: an administrator may still create a flat category without inventing a root
 * (the picker shows parentless categories under a virtual "Uncategorised" group). A leaf always needs its category.
 */
export const OPTIONAL_PARENT_TYPES: readonly OptionType[] = ['ticket_category'];

/**
 * Option types too large for `/config/lookups` (the 1,467 classification leaves): served by the children, search and
 * `:id` routes and cached per parent in the web instead of travelling with every page load.
 */
export const HEAVY_OPTION_TYPES = ['ticket_subcategory'] as const;

/**
 * What `/config/lookups` serves a customer principal: the option lists the portal pages read (labels of the ticket
 * vocabulary and the asset categories the portal inventory filters by) and the settings under these prefixes; never
 * the teams, the services, the SLA policies, the calendars, the CI type schemas or any other setting. A portal page
 * that needs more reads `/portal/options`; a further type is added here, never served ad hoc.
 */
export const PORTAL_LOOKUP_OPTION_TYPES = ['ticket_status', 'ticket_priority', 'ticket_impact', 'ticket_urgency', 'closure_code', 'asset_category'] as const;
export const PORTAL_LOOKUP_SETTING_PREFIXES = ['platform.', 'portal.'] as const;
/** `portal.issue_form.site_required`: ask for the site only when the organisation has more than one, always, or never (both portal paths). */
export const PORTAL_SITE_REQUIRED_MODES = ['multi', 'always', 'never'] as const;
export type PortalSiteRequiredMode = (typeof PORTAL_SITE_REQUIRED_MODES)[number];

export const CHANGE_TYPES = ['standard', 'normal', 'emergency'] as const;
export const LINK_TYPES = ['related', 'duplicate_of', 'caused_by', 'blocks', 'child_of', 'problem_of', 'change_for', 'resolved_by'] as const;
export const ENTITLEMENT_UNITS = ['visits', 'hours', 'count', 'incidents'] as const;
export const ENTITLEMENT_PERIODS = ['contract', 'yearly', 'half_yearly', 'quarterly', 'monthly'] as const;
export const PM_STATUSES = ['planned', 'scheduled', 'completed', 'missed', 'rescheduled', 'cancelled'] as const;
export const FIELD_VISIT_STATUSES = ['requested', 'scheduled', 'in_progress', 'completed', 'cancelled'] as const;
export const CI_STATUSES = ['planned', 'active', 'inactive', 'maintenance', 'retired'] as const;
/**
 * How a failure travels along a CI relationship (source → target):
 * downstream = the SOURCE is impacted when the TARGET fails (depends_on, runs_on, ...),
 * upstream   = the TARGET is impacted when the SOURCE fails (supports, manages),
 * none       = no impact propagation (connected_to, located_at, ...).
 */
export const IMPACT_DIRECTIONS = ['downstream', 'upstream', 'none'] as const;
export type ImpactDirection = (typeof IMPACT_DIRECTIONS)[number];
export const ASSET_LIFECYCLE = ['ordered', 'in_stock', 'deployed', 'in_repair', 'retired', 'disposed'] as const;
export const KB_VISIBILITY = ['internal', 'customer', 'public'] as const;
/** When the satisfaction survey goes out: on resolution (the customer may still reopen) or on closure. */
export const SURVEY_SEND_ON = ['resolved', 'closed'] as const;
export type SurveySendOn = (typeof SURVEY_SEND_ON)[number];
/** How a survey answer reached us: the one-click email link, the portal card or the assistant. */
export const SURVEY_CHANNELS = ['email', 'portal', 'assistant'] as const;
export type SurveyChannel = (typeof SURVEY_CHANNELS)[number];
/** Known error lifecycle carried on a problem record flagged as a known error. */
export const KNOWN_ERROR_STATUSES = ['open', 'fix_in_progress', 'resolved', 'retired'] as const;
export type KnownErrorStatus = (typeof KNOWN_ERROR_STATUSES)[number];
export const KNOWN_ERROR_STATUS_LABELS: Record<KnownErrorStatus, string> = { open: 'Open known error', fix_in_progress: 'Fix in progress', resolved: 'Resolved', retired: 'Retired' };
/** How a publisher sells a software title (the default metric and term of its licences follow from it). */
export const LICENCE_MODELS = ['per_device', 'per_user', 'per_core', 'subscription', 'perpetual'] as const;
export type LicenceModel = (typeof LICENCE_MODELS)[number];
/** What a licence counts: devices, named users, processor cores, or a site licence (unlimited). */
export const LICENCE_METRICS = ['per_device', 'per_user', 'per_core', 'site'] as const;
export type LicenceMetric = (typeof LICENCE_METRICS)[number];
export const LICENCE_TERMS = ['subscription', 'perpetual'] as const;
export type LicenceTerm = (typeof LICENCE_TERMS)[number];
/** How a software installation was recorded. */
export const INSTALL_SOURCES = ['manual', 'csv', 'discovery', 'agent'] as const;
export type InstallSource = (typeof INSTALL_SOURCES)[number];
/** The licence position of one title at one customer: installed against entitled. */
export const COMPLIANCE_POSITIONS = ['compliant', 'under_deployed', 'over_deployed', 'unlicensed', 'unlimited'] as const;
export type CompliancePosition = (typeof COMPLIANCE_POSITIONS)[number];
/** The live state of a licence term, computed from its dates (never stored). */
export const LICENCE_STATUSES = ['active', 'expiring', 'expired', 'future', 'renewed', 'inactive'] as const;
export type LicenceStatus = (typeof LICENCE_STATUSES)[number];
export const NOTIFICATION_EVENTS = [
  'ticket.created', 'ticket.assigned', 'ticket.status_changed', 'ticket.customer_comment', 'ticket.engineer_comment',
  'ticket.resolved', 'ticket.closed', 'ticket.escalated', 'sla.warning', 'sla.breached',
  'ticket.pending', 'ticket.resumed',
  'change.approval_requested', 'change.approved', 'change.rejected', 'request.approval_requested', 'request.approved', 'request.rejected',
  'approval.requested', 'approval.reminder', 'approval.approved', 'approval.rejected', 'approval.withdrawn', 'approval.expired',
  'contract.expiring', 'contract.expired', 'contract.renewal_due', 'contract.missing_documents',
  'entitlement.threshold', 'entitlement.exhausted',
  'pm.scheduled', 'pm.due', 'pm.missed', 'field_visit.scheduled', 'field_visit.completed',
  'report.delivered', 'user.password_reset', 'user.welcome',
  'incident.major_declared', 'incident.major_update', 'incident.major_resolved', 'incident.major_update_due',
  'page.sent', 'page.acknowledged', 'page.expired',
  'ticket.sentiment_negative',
  'change.window_reminder',
  'change.cab_decision',
  'handover.published',
  'briefing.daily',
  'change.cab_scheduled',
  'known_error.published',
  'ticket.survey_requested',
  'ticket.survey_low_rating',
  'licence.expiring',
  'licence.expired',
  'software.over_deployed',
  'user.phone_verification',
] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

/**
 * Notification categories: the rows of a person's preference matrix and of the
 * administrator's defaults page. Each event belongs to at most one category;
 * the three account messages (welcome, password reset, verification code)
 * belong to none and are always sent. Labels, audience and seed defaults live
 * here so the web and the API share one list; the notification_categories
 * table holds only what the administrator may change (defaults and locks).
 */
export type NotificationCategoryAudience = 'staff' | 'customer' | 'both';
export interface NotificationCategoryDef {
  key: string;
  /** Row label for staff. */
  label: string;
  /** Row label for customer users (defaults to `label`). */
  customerLabel?: string;
  description: string;
  /** Description for customer users when the staff one names events they never receive (defaults to `description`). */
  customerDescription?: string;
  audience: NotificationCategoryAudience;
  events: NotificationEvent[];
  /** Seed values of the notification_categories row; the administrator may change them afterwards. */
  seed: { emailDefault: boolean; emailLocked: boolean; whatsappDefault: boolean; whatsappLocked: boolean };
  /** WhatsApp cell offered at all (false: email-only category). */
  whatsapp: boolean;
}
export const NOTIFICATION_CATEGORIES: NotificationCategoryDef[] = [
  { key: 'tickets', label: 'Assignments and ticket updates', customerLabel: 'Ticket updates', description: 'A ticket is logged, assigned, changes status, waits on something or comes back to the desk; a customer sounds unhappy.', customerDescription: 'Your ticket is logged, assigned, changes status, needs something from you or is back with the service desk.', audience: 'both', events: ['ticket.created', 'ticket.assigned', 'ticket.status_changed', 'ticket.pending', 'ticket.resumed', 'ticket.sentiment_negative'], seed: { emailDefault: true, emailLocked: false, whatsappDefault: true, whatsappLocked: false }, whatsapp: true },
  { key: 'replies', label: 'Comments and replies', customerLabel: 'Replies from the service desk', description: 'A customer comments on a ticket; the service desk replies.', customerDescription: 'The service desk replies on your ticket.', audience: 'both', events: ['ticket.customer_comment', 'ticket.engineer_comment'], seed: { emailDefault: true, emailLocked: false, whatsappDefault: true, whatsappLocked: false }, whatsapp: true },
  { key: 'closure', label: 'Resolution and closure', description: 'A ticket is resolved or closed.', audience: 'both', events: ['ticket.resolved', 'ticket.closed'], seed: { emailDefault: true, emailLocked: false, whatsappDefault: true, whatsappLocked: false }, whatsapp: true },
  { key: 'sla', label: 'SLA warnings and breaches', description: 'An SLA clock is about to run out or has run out.', audience: 'staff', events: ['sla.warning', 'sla.breached'], seed: { emailDefault: true, emailLocked: true, whatsappDefault: true, whatsappLocked: false }, whatsapp: true },
  { key: 'escalations', label: 'Escalations and major incidents', customerLabel: 'Major incident updates', description: 'A ticket is escalated; a major incident is declared, updated, resolved or its update is overdue.', customerDescription: 'A major incident affecting your services is updated or resolved.', audience: 'both', events: ['ticket.escalated', 'incident.major_declared', 'incident.major_update', 'incident.major_resolved', 'incident.major_update_due'], seed: { emailDefault: true, emailLocked: true, whatsappDefault: true, whatsappLocked: false }, whatsapp: true },
  { key: 'paging', label: 'On-call pages', description: 'You are paged, a page is acknowledged, a page expired unanswered.', audience: 'staff', events: ['page.sent', 'page.acknowledged', 'page.expired'], seed: { emailDefault: true, emailLocked: true, whatsappDefault: true, whatsappLocked: true }, whatsapp: true },
  { key: 'approvals', label: 'Approval requests and decisions', customerLabel: 'Approvals', description: 'Your approval is requested or reminded; a ticket you raised is approved, rejected, or its approval is withdrawn or expired.', audience: 'both', events: ['approval.requested', 'approval.reminder', 'approval.approved', 'approval.rejected', 'approval.withdrawn', 'approval.expired', 'change.approval_requested', 'request.approval_requested', 'change.approved', 'change.rejected', 'request.approved', 'request.rejected'], seed: { emailDefault: true, emailLocked: true, whatsappDefault: true, whatsappLocked: false }, whatsapp: true },
  { key: 'changes', label: 'Changes and CAB', customerLabel: 'Planned changes', description: 'A change window opens soon; a change is put on a CAB agenda or decided.', customerDescription: 'A planned change on your services is put on a CAB agenda or decided.', audience: 'both', events: ['change.window_reminder', 'change.cab_scheduled', 'change.cab_decision'], seed: { emailDefault: true, emailLocked: false, whatsappDefault: true, whatsappLocked: false }, whatsapp: true },
  { key: 'field', label: 'Field visits and maintenance', customerLabel: 'Visits and maintenance', description: 'A site visit is scheduled or completed; preventive maintenance is scheduled, due or missed.', customerDescription: 'A site visit or preventive maintenance at your sites is scheduled or completed.', audience: 'both', events: ['field_visit.scheduled', 'field_visit.completed', 'pm.scheduled', 'pm.due', 'pm.missed'], seed: { emailDefault: true, emailLocked: false, whatsappDefault: true, whatsappLocked: false }, whatsapp: true },
  { key: 'handover', label: 'Shift handover', description: 'The outgoing shift published its handover to you.', audience: 'staff', events: ['handover.published'], seed: { emailDefault: true, emailLocked: false, whatsappDefault: true, whatsappLocked: false }, whatsapp: true },
  { key: 'briefing', label: 'Daily briefing', description: 'Your morning briefing (switched on and timed on your profile).', audience: 'staff', events: ['briefing.daily'], seed: { emailDefault: true, emailLocked: false, whatsappDefault: false, whatsappLocked: false }, whatsapp: false },
  { key: 'contracts', label: 'Contracts and licences', description: 'Contracts ending or missing documents, entitlements running out, software licences ending, titles over-deployed.', audience: 'staff', events: ['contract.expiring', 'contract.expired', 'contract.renewal_due', 'contract.missing_documents', 'entitlement.threshold', 'entitlement.exhausted', 'licence.expiring', 'licence.expired', 'software.over_deployed'], seed: { emailDefault: true, emailLocked: false, whatsappDefault: true, whatsappLocked: false }, whatsapp: true },
  { key: 'feedback', label: 'Customer feedback', customerLabel: 'Satisfaction surveys', description: 'A satisfaction survey for a ticket that ended; a poor rating on a ticket you handled.', customerDescription: 'A short satisfaction survey when your ticket is resolved or closed.', audience: 'both', events: ['ticket.survey_requested', 'ticket.survey_low_rating'], seed: { emailDefault: true, emailLocked: false, whatsappDefault: true, whatsappLocked: false }, whatsapp: true },
  { key: 'knowledge', label: 'Known issues', description: 'A known issue with a workaround is published for your organisation.', audience: 'customer', events: ['known_error.published'], seed: { emailDefault: true, emailLocked: false, whatsappDefault: true, whatsappLocked: false }, whatsapp: true },
  { key: 'reports', label: 'Scheduled reports', description: 'A scheduled report you are a recipient of is delivered.', audience: 'both', events: ['report.delivered'], seed: { emailDefault: true, emailLocked: false, whatsappDefault: false, whatsappLocked: false }, whatsapp: false },
];
export const NOTIFICATION_CATEGORY_KEYS = NOTIFICATION_CATEGORIES.map((c) => c.key) as [string, ...string[]];
export type NotificationCategoryKey = (typeof NOTIFICATION_CATEGORIES)[number]['key'];
/** Account messages that never consult a preference. */
export const ALWAYS_SENT_EVENTS: NotificationEvent[] = ['user.welcome', 'user.password_reset', 'user.phone_verification'];
const CATEGORY_BY_EVENT = new Map(NOTIFICATION_CATEGORIES.flatMap((c) => c.events.map((e) => [e, c.key] as const)));
/** The category an event belongs to, or null for the always-sent account messages. */
export const notificationCategoryOf = (event: string): string | null => CATEGORY_BY_EVENT.get(event as NotificationEvent) ?? null;

/**
 * Navigation areas of the MSP workspace. A role lists the areas its holders
 * work in; the sidebar shows only those (administrators see everything).
 * Permissions still guard every route and API call.
 */
export const NAV_AREAS = {
  tickets: 'Tickets',
  operations: 'Operations',
  customers: 'Customers',
  contracts: 'Contracts & scope',
  catalog: 'Service catalog',
  teams: 'Teams',
  assets: 'Assets',
  cmdb: 'CMDB',
  discovery: 'Discovery',
  monitoring: 'Monitoring & SIEM',
  field: 'Field service',
  maintenance: 'Preventive maintenance',
  knowledge: 'Knowledge',
  reports: 'Reports',
} as const;
export type NavArea = keyof typeof NAV_AREAS;
export const ALL_NAV_AREAS = Object.keys(NAV_AREAS) as NavArea[];
