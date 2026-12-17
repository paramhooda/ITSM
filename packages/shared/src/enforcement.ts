import { PENDING_REASON_MODES, REJECTED_CHANGE_MODES, REJECTION_NOTE_MODES, TRANSITION_PROFILE_KEYS, type PendingReasonMode, type RejectedChangeMode, type RejectionNoteMode, type StatusCategory, type TicketType, type TransitionProfile } from './constants.js';

/**
 * The enforcement registry: every business rule the platform holds people to is
 * one `enforcement.*` setting, required by default and relaxable per installation
 * (never per customer). The API reads the registry once per request
 * (`loadEnforcement`) and refuses with a `ValidationError` whose message names the
 * missing fields and whose `details` carry `{ rule, missing, fields }`; the web
 * reads the same registry once per page (`useEnforcement`) and draws the required
 * mark, disables the submit with the missing line and greys a blocked status move
 * with the reason. Both sides compute from the pure functions below, so a script,
 * the assistant and the boards meet the refusal the form shows.
 *
 * A rule carries the commit that turns its checks on (`enforcedIn`); the seed, the
 * reset and the guard test read `ENFORCEMENT_SHIPPED_THROUGH`, so a rule of a later
 * commit is listed here, with its words, before any code enforces it.
 */

export const ENFORCEMENT_PREFIX = 'enforcement.';
export const ENFORCEMENT_KINDS = ['boolean', 'enum', 'list', 'number'] as const;
export type EnforcementKind = (typeof ENFORCEMENT_KINDS)[number];
export const ENFORCEMENT_GROUP_KEYS = ['tickets', 'changes', 'problems', 'approvals', 'configuration', 'onboarding'] as const;
export type EnforcementGroup = (typeof ENFORCEMENT_GROUP_KEYS)[number];
export type EnforcementCommit = 3 | 4 | 5 | 6 | 7;
export type EnforcementValue = boolean | string | readonly string[] | number;

/** The Settings sub-headings, in this order. */
export const ENFORCEMENT_GROUPS: { key: EnforcementGroup; label: string }[] = [
  { key: 'tickets', label: 'Tickets' },
  { key: 'changes', label: 'Changes' },
  { key: 'problems', label: 'Problems' },
  { key: 'approvals', label: 'Approvals' },
  { key: 'configuration', label: 'Configuration' },
  { key: 'onboarding', label: 'Onboarding' },
];

/** The last commit of the batch whose rules the API and the UI enforce; bumped by each commit's gate. */
export const ENFORCEMENT_SHIPPED_THROUGH = 6;

/** The variables a message template may use (`{what}` on a creation rule, which has no number yet). */
export const ENFORCEMENT_MESSAGE_VARS = ['what', 'number', 'name', 'count', 'fields', 'customer'] as const;

interface RuleDef {
  kind: EnforcementKind;
  /** The shipped value (enforced; an enum may ship a middle value). */
  default: EnforcementValue;
  /** false | 'none' | [] | 0 */
  relaxed: EnforcementValue;
  /** Enum members or the list vocabulary. */
  values?: readonly string[];
  min?: number;
  max?: number;
  /** The ticket types the rule reads (a creation or state rule scoped by type: part of the rule, not of the setting). */
  appliesTo?: readonly TicketType[];
  group: EnforcementGroup;
  /** The commit whose gate turns the API and UI assertions on. */
  enforcedIn: EnforcementCommit;
  /** The Settings row label. */
  label: string;
  /** Seeded into `system_settings.description`; shown under the row. */
  description: string;
  /** The refusal and tooltip template; empty on a companion key, which refuses nothing itself. */
  message: string;
  /** The record fields the rule reads (the "missing" vocabulary). */
  fields: readonly string[];
  apiPoint: string;
  uiPoint: string;
  /** In words, part of the rule not of the setting. */
  exemptions?: readonly string[];
  /** A companion carries a threshold or a vocabulary for another rule and has no refusal of its own. */
  companionOf?: string;
  /**
   * A list over the installation's own keys (the staff role keys of `msp_user_team_roles`): `values` are the built-in ones,
   * any key-shaped member is kept, and the API checks each against the roles table when the setting is written.
   */
  openList?: boolean;
}

const CREATION_TYPES: readonly TicketType[] = ['incident', 'request', 'problem', 'change'];

const RULES = {
  // ------------------------------------------------------------ tickets at creation (commit 3)
  'enforcement.ticket_classification_required': {
    kind: 'enum',
    values: ['none', 'category', 'leaf'],
    default: 'category',
    relaxed: 'none',
    appliesTo: CREATION_TYPES,
    group: 'tickets',
    enforcedIn: 3,
    label: 'Classification at creation',
    description: 'A staff-raised ticket must be classified before it is created: category (a category below the area; the area alone does not count) or leaf (the type or activity too, on an incident, a problem or a change; a request stops at the category, its leaf being the catalog item). A request takes its classification from the catalog item. The portal keeps its own rule (portal.issue_form.category_required); integrations and preventive-maintenance tickets are exempt and counted',
    message: 'Classify {what} before creating it: {fields}',
    fields: ['categoryId', 'subcategoryId'],
    apiPoint: 'createTicket after requireClassification; updateTicket refuses clearing',
    uiPoint: 'TicketCreatePage ClassificationPicker required; MissingLine under Create',
    exemptions: ['customer users (the portal keeps portal.issue_form.*)', 'a catalog item supplies the category', 'integrations', 'preventive-maintenance tickets'],
  },
  'enforcement.ticket_impact_urgency_required': {
    kind: 'enum',
    values: ['none', 'incidents', 'incidents_requests', 'all'],
    default: 'incidents_requests',
    relaxed: 'none',
    appliesTo: CREATION_TYPES,
    group: 'tickets',
    enforcedIn: 3,
    label: 'Impact and urgency',
    description: 'Which ticket types need an impact and an urgency at creation so the priority comes from the matrix: incidents, incidents and requests, or all. On an incident only the matrix satisfies it; on a request the catalog item\'s default priority or an explicit priority stands in. The portal keeps its own rule (portal.issue_form.impact_urgency_required); an integration that names a priority is exempt',
    message: 'Give the impact and urgency of {what}',
    fields: ['impactId', 'urgencyId'],
    apiPoint: 'createTicket before priorityFromMatrix; updateTicket refuses clearing',
    uiPoint: 'TicketCreatePage Impact and Urgency marked for the types the value names',
    exemptions: ['customer users', 'a request with a priority (the item\'s default or an explicit one)', 'integrations with a priority', 'preventive-maintenance tickets'],
  },
  'enforcement.ticket_requester_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: ['incident', 'request'],
    group: 'tickets',
    enforcedIn: 3,
    label: 'A requester on incidents and requests',
    description: 'An incident or request raised by staff must name who asked for it: a contact of the customer or one of its portal users (the desk may add a contact for a phone caller). Problems and changes are the provider\'s own records and show who raised them through the creator. A portal user is their own requester; preventive-maintenance tickets take the customer\'s primary contact; integrations are exempt',
    message: 'Name the requester of {what} (a contact or a portal user)',
    fields: ['requesterContactId', 'requesterUserId'],
    apiPoint: 'createTicket for incident and request; updateTicket refuses clearing',
    uiPoint: 'TicketCreatePage RequesterPicker, defaulted to the primary contact',
    exemptions: ['customer users (their own requester)', 'integrations', 'preventive-maintenance tickets (the primary contact)'],
  },
  'enforcement.ticket_description_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: CREATION_TYPES,
    group: 'tickets',
    enforcedIn: 3,
    label: 'A description',
    description: 'A staff-raised ticket must describe what happened (at least enforcement.ticket_description_min_chars characters). A request on a catalog item is satisfied by its form answers or its Details field. The portal keeps its own rule (portal.issue_form.details_required)',
    message: 'Describe the issue in {what}',
    fields: ['description'],
    apiPoint: 'createTicket (the catalog Details and the template description stand in); updateTicket refuses clearing',
    uiPoint: 'TicketCreatePage Description marked with the minimum as the hint',
    exemptions: ['customer users', 'a request whose catalog form is filled', 'preventive-maintenance tickets'],
  },
  'enforcement.security_severity_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: CREATION_TYPES,
    group: 'tickets',
    enforcedIn: 3,
    label: 'Security severity on SOC tickets',
    description: 'A ticket in the security domain (the classification\'s domain, else the chosen service\'s) must carry a security severity when it is created, so the SOC queue sorts on it from the first minute',
    message: 'Give the security severity of {what}',
    fields: ['securitySeverityId'],
    apiPoint: 'createTicket after the domain is derived',
    uiPoint: 'TicketCreatePage Security severity marked when the derived domain is soc',
    exemptions: ['customer users', 'preventive-maintenance tickets'],
  },
  'enforcement.ticket_description_min_chars': {
    kind: 'number',
    default: 10,
    relaxed: 0,
    min: 0,
    max: 1000,
    group: 'tickets',
    enforcedIn: 3,
    label: 'Minimum description length',
    description: 'The fewest characters a staff-raised ticket\'s description must have while a description is required (0 to 1000); the portal has its own minimum (portal.issue_form.details_min_chars)',
    message: '',
    fields: [],
    apiPoint: 'read by ticket_description_required',
    uiPoint: 'Settings number input; the hint under the Description field',
    companionOf: 'enforcement.ticket_description_required',
  },

  // ------------------------------------------------------------ mandatory fields per state (commit 4)
  'enforcement.team_before_work': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: CREATION_TYPES,
    group: 'tickets',
    enforcedIn: 4,
    label: 'A team before work starts',
    description: 'A ticket cannot move into work (In progress, In fulfilment, Under investigation, Implementing) until a team or an engineer owns it',
    message: 'Assign {number} to a team before starting work',
    fields: ['assignedTeamId'],
    apiPoint: 'assertStateRequirements on a move into a working status; creation with a working status checks it',
    uiPoint: 'StatusMenu blocking; banner Start work disabled with the reason',
  },
  'enforcement.resolution_code_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: ['incident', 'request', 'problem'],
    group: 'tickets',
    enforcedIn: 4,
    label: 'A resolution code',
    description: 'Resolving an incident, request or problem needs a resolution code chosen by the engineer (none is preselected). A change\'s outcome is its status, Implemented or Failed',
    message: 'Pick a resolution code to resolve {number}',
    fields: ['resolutionCodeId'],
    apiPoint: 'changeStatusCore into the resolved category; resolveTicket stops defaulting the code; into closed without resolving too',
    uiPoint: 'ActionDialogs Resolution code marked and not preselected; boards TerminalDropDialog the same',
  },
  'enforcement.resolution_notes_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: CREATION_TYPES,
    group: 'tickets',
    enforcedIn: 4,
    label: 'Resolution notes',
    description: 'Resolving a ticket needs written resolution notes (a comment stands in only when this is relaxed); on a change the implementation notes are the notes',
    message: 'Write the resolution notes of {number}',
    fields: ['resolutionNotes'],
    apiPoint: 'changeStatusCore for every path into the resolved category; into closed without resolving too',
    uiPoint: 'ActionDialogs notes marked; Assign to me and resolve on an unassigned ticket',
  },
  'enforcement.close_code_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: CREATION_TYPES,
    group: 'tickets',
    enforcedIn: 4,
    label: 'A closure code (staff)',
    description: 'Closing or cancelling a ticket by staff needs a closure code; automatic closure and the customer\'s confirm-close and cancel keep their own codes',
    message: 'Pick a closure code to close {number}',
    fields: ['closureCodeId'],
    apiPoint: 'changeStatusCore into closed or cancelled for staff actions',
    uiPoint: 'CommentDialog codes marked',
    exemptions: ['automatic closure', 'the customer\'s confirm-close and cancel'],
  },
  'enforcement.classification_before_resolve': {
    kind: 'enum',
    values: ['none', 'category', 'leaf'],
    default: 'category',
    relaxed: 'none',
    appliesTo: ['incident', 'request'],
    group: 'tickets',
    enforcedIn: 4,
    label: 'Classified before resolving',
    description: 'An incident or request must be classified below its area (category) or to the type (leaf) before it can be resolved; a ticket the portal left at the area alone ("Not sure") never counts',
    message: 'Classify {number} before resolving it',
    fields: ['categoryId', 'subcategoryId'],
    apiPoint: 'changeStatusCore into the resolved category for incident and request; into closed without resolving too',
    uiPoint: 'StatusMenu blocking; banner; ResolveDialog header line',
  },
  'enforcement.ci_before_resolve': {
    kind: 'enum',
    values: ['none', 'p1', 'p1_p2', 'all'],
    default: 'p1_p2',
    relaxed: 'none',
    appliesTo: ['incident'],
    group: 'tickets',
    enforcedIn: 4,
    label: 'A configuration item on high-priority incidents',
    description: 'An incident of the named priorities must link the affected configuration item or asset before it is resolved; a customer with no configuration items and no assets passes and is counted on Customers → Overview',
    message: 'Link the affected configuration item (or asset) to {number} before resolving it',
    fields: ['primaryCiId'],
    apiPoint: 'changeStatusCore into the resolved category for incidents by priority level; into closed without resolving too',
    uiPoint: 'StatusMenu blocking; the reason offers Link asset and Create CI',
    exemptions: ['a customer with no configuration items and no assets (counted)'],
  },
  'enforcement.assignee_before_resolve': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: ['incident', 'request', 'problem'],
    group: 'tickets',
    enforcedIn: 4,
    label: 'An engineer before resolving',
    description: 'An incident, request or problem needs a named engineer before it is resolved, so first-contact resolution is one step with Assign to me and resolve; a change\'s implementer is named in its plan',
    message: 'Assign an engineer to {number} before resolving it',
    fields: ['assigneeId'],
    apiPoint: 'changeStatusCore into the resolved category; into closed without resolving too',
    uiPoint: 'StatusMenu blocking; Assign to me in the reason',
  },
  'enforcement.open_tasks_block_resolve': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: CREATION_TYPES,
    group: 'tickets',
    enforcedIn: 4,
    label: 'No open tasks',
    description: 'A ticket with open or in-progress tasks cannot be resolved or closed until they are finished or cancelled; automatic closure skips such tickets and counts them',
    message: '{number} has {count} open tasks; finish or cancel them first',
    fields: ['tasks'],
    apiPoint: 'changeStatusCore into resolved and closed',
    uiPoint: 'StatusMenu blocking; TasksPanel link',
  },
  'enforcement.change_approval_before_scheduled': {
    kind: 'enum',
    values: ['none', 'normal', 'all'],
    default: 'normal',
    relaxed: 'none',
    appliesTo: ['change'],
    group: 'changes',
    enforcedIn: 4,
    label: 'Approved before Scheduled and Implementing',
    description: 'A change needs an approved (or not required) approval before it is scheduled or started: normal holds normal changes and lets an emergency change pass flagged "Approval after the fact"; all holds emergency changes too. A pre-approved standard change is not required to ask',
    message: '{number} needs approval before it is scheduled',
    fields: ['approvalStatus'],
    apiPoint: 'changeStatusCore into scheduled and implementing for changes',
    uiPoint: 'StatusMenu blocking; banner Request approval',
    exemptions: ['emergency changes under normal (flagged)', 'pre-approved standard changes'],
  },

  // ------------------------------------------------------------ changes, problems and approvals (commit 5)
  'enforcement.change_assessment_required': {
    kind: 'list',
    values: ['justification', 'riskAssessment', 'impactAssessment'],
    default: ['justification', 'riskAssessment', 'impactAssessment'],
    relaxed: [],
    appliesTo: ['change'],
    group: 'changes',
    enforcedIn: 5,
    label: 'Assessment texts before approval',
    description: 'The assessment texts a change must carry before approval is requested or it is put on a CAB agenda: the justification, the risk assessment and the impact assessment (untick one to relax it)',
    message: 'Complete the assessment of {number} before requesting approval: {fields}',
    fields: ['justification', 'riskAssessment', 'impactAssessment'],
    apiPoint: 'planApproval; changes addItem (CAB)',
    uiPoint: 'ChangeForm assessment group marked; RequestApprovalDialog disabled with MissingLine',
  },
  'enforcement.change_plans_required': {
    kind: 'list',
    values: ['implementationPlan', 'testPlan', 'backoutPlan', 'communicationPlan'],
    default: ['implementationPlan', 'testPlan', 'backoutPlan'],
    relaxed: [],
    appliesTo: ['change'],
    group: 'changes',
    enforcedIn: 5,
    label: 'Plans before approval and Scheduled',
    description: 'The plans a change must carry before approval is requested and before it is scheduled or started: implementation, test and backout by default, the communication plan optional. A template\'s plans count; a template missing them is asked at activation',
    message: 'Write the plans of {number}: {fields}',
    fields: ['implementationPlan', 'testPlan', 'backoutPlan', 'communicationPlan'],
    apiPoint: 'planApproval; changeStatusCore into scheduled and implementing',
    uiPoint: 'ChangeForm plans marked; StatusMenu blocking',
  },
  'enforcement.change_window_before_scheduled': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: ['change'],
    group: 'changes',
    enforcedIn: 5,
    label: 'A window before Scheduled',
    description: 'A change needs a planned start and end before it is scheduled or started',
    message: 'Set the window of {number} before scheduling it',
    fields: ['scheduledStart', 'scheduledEnd'],
    apiPoint: 'changeStatusCore into scheduled and implementing',
    uiPoint: 'ChangeForm window marked; StatusMenu blocking',
  },
  'enforcement.change_cab_before_implementing': {
    kind: 'enum',
    values: ['none', 'high_risk', 'all'],
    default: 'high_risk',
    relaxed: 'none',
    appliesTo: ['change'],
    group: 'changes',
    enforcedIn: 5,
    label: 'CAB decision before Implementing',
    description: 'A normal or emergency change of the named risk needs the CAB\'s approval on an agenda before it is started: high_risk holds high-risk changes, all holds every normal and emergency change',
    message: '{number} needs the CAB\'s decision before implementing',
    fields: ['cabMeetingId', 'cabDecision'],
    apiPoint: 'changeStatusCore into implementing for normal and emergency changes',
    uiPoint: 'StatusMenu blocking; Add to a CAB meeting',
  },
  'enforcement.change_implementation_notes_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: ['change'],
    group: 'changes',
    enforcedIn: 5,
    label: 'Implementation notes and actual times',
    description: 'Marking a change implemented or failed needs what was done and the actual start and end, given with the move',
    message: 'Record what was done in {number}: {fields}',
    fields: ['implementationNotes', 'actualStart', 'actualEnd'],
    apiPoint: 'changeStatusCore into the resolved category for changes; changeStatus takes the fields with the move',
    uiPoint: 'ResolveDialog variant Mark implemented gains the fields',
  },
  'enforcement.change_pir_required': {
    kind: 'enum',
    values: ['none', 'high_risk', 'all'],
    default: 'all',
    relaxed: 'none',
    appliesTo: ['change'],
    group: 'changes',
    enforcedIn: 5,
    label: 'Post-implementation review before closing',
    description: 'A change of the named risk needs its post-implementation review (outcome and notes) before it is closed; standard changes raised from a template are exempt. Automatic closure skips such changes and counts them',
    message: 'Complete the post-implementation review of {number} before closing it',
    fields: ['pirOutcome', 'pirNotes'],
    apiPoint: 'changeStatusCore into closed for changes',
    uiPoint: 'ChangeForm PIR marked; StatusMenu blocking',
    exemptions: ['standard (template) changes'],
  },
  'enforcement.problem_root_cause_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: ['problem'],
    group: 'problems',
    enforcedIn: 5,
    label: 'Root cause before Root Cause Identified and Known Error',
    description: 'A problem needs its root cause recorded before it moves to Root Cause Identified or is flagged a known error (the status sets the flag, so the two agree)',
    message: 'Record the root cause of {number} first',
    fields: ['rootCause'],
    apiPoint: 'updateProblemDetails (the flag); changeStatusCore into root_cause_identified and known_error',
    uiPoint: 'ProblemForm marked when the flag is ticked; StatusMenu blocking',
  },
  'enforcement.problem_workaround_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: ['problem'],
    group: 'problems',
    enforcedIn: 5,
    label: 'Workaround before Known Error',
    description: 'A problem needs a documented workaround before it is flagged a known error (by the flag or by the status)',
    message: 'Document the workaround of {number} before flagging it as a known error',
    fields: ['workaround'],
    apiPoint: 'updateProblemDetails (the flag); changeStatusCore into known_error',
    uiPoint: 'ProblemForm; the checkbox disabled with the reason',
  },
  'enforcement.problem_fix_before_resolve': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: ['problem'],
    group: 'problems',
    enforcedIn: 5,
    label: 'A permanent fix before resolving',
    description: 'A problem needs its permanent fix recorded, or a fix change linked, before it is resolved',
    message: 'Record the permanent fix (or link the fix change) of {number} before resolving it',
    fields: ['permanentFix', 'fixChangeId'],
    apiPoint: 'changeStatusCore into the resolved category for problems',
    uiPoint: 'StatusMenu blocking; ProblemForm link',
  },
  'enforcement.approval_purpose_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'approvals',
    enforcedIn: 5,
    label: 'A purpose on every request',
    description: 'Requesting an approval needs a written purpose: what the approver is deciding. Catalog auto-approvals keep the item\'s generated purpose',
    message: 'Say what needs approving on {number}',
    fields: ['purpose'],
    apiPoint: 'planApproval stops defaulting the purpose',
    uiPoint: 'RequestApprovalDialog (already marked)',
    exemptions: ['catalog auto-approvals (the item\'s purpose)'],
  },
  'enforcement.approval_customer_approver_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'approvals',
    enforcedIn: 5,
    label: 'An approver exists for a customer step',
    description: 'A staff request for a customer\'s approval is refused, with the remedy, when nobody at the organisation may approve; a request raised from the catalog keeps the fallback workflow with a note and the organisation is counted',
    message: '{customer} has no one who may approve; add a customer approver on Portal → Users or ask a role instead ({name} takes catalog requests in the meantime)',
    fields: ['organisationHasApprover'],
    apiPoint: 'planApproval where staff ask (the dialog, the API, the assistant)',
    uiPoint: 'RequestApprovalDialog shows the remedy; customer Setup strip',
    exemptions: ['creation-time catalog auto-approvals (the fallback workflow, noted and counted)'],
  },
  'enforcement.workflow_steps_complete': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'approvals',
    enforcedIn: 5,
    label: 'Complete workflow steps',
    description: 'An active approval workflow needs every step addressed to a role, a user or the customer; an inactive workflow may be saved half-built',
    message: 'Step {count} of the workflow needs a {fields}',
    fields: ['steps'],
    apiPoint: 'validateConfigInput(approval-workflows) on an active workflow',
    uiPoint: 'ApprovalsPage step editor marks',
  },
  'enforcement.approve_on_behalf_note_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'approvals',
    enforcedIn: 5,
    label: 'Approve on behalf is explicit',
    description: 'Staff deciding a step addressed to someone else do it as Approve on behalf, with a note; the record names the addressee and the decider',
    message: 'You are not the addressee of this step; approve on behalf with a note',
    fields: ['onBehalf', 'comment'],
    apiPoint: 'decide (staff branch) gains the addressee check and onBehalf',
    uiPoint: 'ApprovalCard Approve on behalf for changes:approve and requests:approve holders',
  },

  // ------------------------------------------------------------ configuration completeness (commit 6)
  'enforcement.catalog_item_team_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'configuration',
    enforcedIn: 6,
    label: 'Fulfilment team on active items',
    description: 'An active catalog item needs a fulfilment team; an inactive item may be saved without one and is counted',
    message: 'Give "{name}" a fulfilment team before activating it',
    fields: ['teamId'],
    apiPoint: 'catalog assertRefs on create, update and bulkSetActive',
    uiPoint: 'CatalogPage marked; attention catalog_items_without_team',
  },
  'enforcement.catalog_item_category_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'configuration',
    enforcedIn: 6,
    label: 'Ticket category on active items',
    description: 'An active catalog item needs a ticket category, which satisfies the classification rule for every request raised from it',
    message: 'Give "{name}" a ticket category',
    fields: ['ticketCategoryId'],
    apiPoint: 'catalog assertRefs on create, update and bulkSetActive',
    uiPoint: 'CatalogPage marked; attention catalog_items_without_category',
  },
  'enforcement.service_team_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'configuration',
    enforcedIn: 6,
    label: 'Default team on active services',
    description: 'An active service needs a default team so its tickets route somewhere other than the fallback',
    message: 'Give the service "{name}" a default team',
    fields: ['defaultTeamId'],
    apiPoint: 'services create and update',
    uiPoint: 'ServiceForm marked; attention services_without_team',
  },
  'enforcement.ci_owner_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'configuration',
    enforcedIn: 6,
    label: 'Owner team on hand-made CIs',
    description: 'A configuration item created by hand needs an owner team; discovered items are exempt and counted',
    message: 'Name the owner team of {name}',
    fields: ['ownerTeamId'],
    apiPoint: 'cmdb createCi and updateCi',
    uiPoint: 'CiForm marked; attention cis_without_owner',
    exemptions: ['discovered configuration items (counted)'],
  },
  'enforcement.visit_checklist_complete': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'configuration',
    enforcedIn: 6,
    label: 'Required checklist items before completing a visit',
    description: 'A visit cannot be completed while required checklist items are untouched; an item marked done, ok, issue or not applicable (with a note) counts as handled',
    message: '{count} required checklist items are untouched',
    fields: ['checklist'],
    apiPoint: 'completeVisit',
    uiPoint: 'CompleteVisitDialog Complete disabled with MissingLine; Mark not applicable inline',
  },
  'enforcement.pm_program_site_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'configuration',
    enforcedIn: 6,
    label: 'A site on programmes that visit',
    description: 'A preventive-maintenance programme that requires site visits needs the site the visits go to',
    message: 'Pick the site the maintenance visits go to',
    fields: ['siteId'],
    apiPoint: 'pm createProgram and updateProgram when requiresSiteVisit',
    uiPoint: 'ProgramForm marked when the switch is on',
  },
  'enforcement.major_commander_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: ['incident'],
    group: 'configuration',
    enforcedIn: 6,
    label: 'A named incident commander',
    description: 'Declaring a major incident from the panel needs a named commander; an incident flagged major at creation keeps its default commander and shows a chip to confirm',
    message: 'Name the incident commander of {number}',
    fields: ['commanderUserId'],
    apiPoint: 'declare and the major patch stop defaulting to the declarer',
    uiPoint: 'MajorIncidentPanel marked; declare disabled; the chip\'s Confirm',
    exemptions: ['the creation-time flag (the default commander with a confirm chip)'],
  },
  'enforcement.major_review_before_close': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    appliesTo: ['incident'],
    group: 'configuration',
    enforcedIn: 6,
    label: 'Review before closing a major incident',
    description: 'A major incident needs its post-incident review completed before it is closed; automatic closure skips it and counts it',
    message: 'Complete the post-incident review of {number} before closing it',
    fields: ['majorReview'],
    apiPoint: 'assertStateRequirements into closed when isMajor',
    uiPoint: 'StatusMenu blocking; banner links Incident command',
  },
  'enforcement.user_role_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'configuration',
    enforcedIn: 6,
    label: 'A role on active users',
    description: 'An active user needs at least one role; a role list cannot be emptied on an active user',
    message: 'Give {name} a role',
    fields: ['roles'],
    apiPoint: 'iam createUser; setUserRoles([]) on an active user',
    uiPoint: 'UsersPage Roles marked; attention users_without_role',
  },
  'enforcement.team_manager_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'configuration',
    enforcedIn: 6,
    label: 'A manager on active teams',
    description: 'A team needs a manager when it is created and whenever the manager is cleared; a seeded team without one is exempt until edited and counted',
    message: 'Name the manager of {name}',
    fields: ['managerUserId'],
    apiPoint: 'createTeam; updateTeam when the manager is cleared',
    uiPoint: 'TeamsPage marked; attention teams_without_manager',
    exemptions: ['seeded teams until edited (counted)', 'a rename'],
  },
  'enforcement.assignment_rule_team_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'configuration',
    enforcedIn: 6,
    label: 'A team on active rules',
    description: 'An active assignment rule needs a team (or an engineer under the user strategy); a disabled rule may be saved without one',
    message: 'Name where the rule "{name}" sends its tickets',
    fields: ['teamId', 'userId'],
    apiPoint: 'validateConfigInput(assignment-rules)',
    uiPoint: 'AssignmentRulesPage (already marked); attention assignment_rules_without_team',
  },
  'enforcement.msp_user_team_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'configuration',
    enforcedIn: 6,
    label: 'Staff in a team',
    description: 'A staff user whose role is in enforcement.msp_user_team_roles must belong to a team; administrators, account managers, management and auditors never need one',
    message: 'Put {name} in a team',
    fields: ['teams'],
    apiPoint: 'createUser, setUserRoles, setUserTeams([])',
    uiPoint: 'UsersPage Teams marked for those roles; attention staff_without_team',
  },
  'enforcement.msp_user_team_roles': {
    kind: 'list',
    values: ['itsm_admin', 'service_manager', 'engineer', 'service_desk', 'noc_engineer', 'noc_manager', 'soc_analyst', 'soc_manager', 'cmdb_admin', 'contract_admin'] as readonly string[],
    openList: true,
    default: ['engineer', 'service_desk', 'noc_engineer', 'noc_manager', 'soc_analyst', 'soc_manager'],
    relaxed: [],
    group: 'configuration',
    enforcedIn: 6,
    label: 'Roles that must be in a team',
    description: 'The staff roles enforcement.msp_user_team_required reaches (engineers, the service desk, NOC and SOC staff by default)',
    message: '',
    fields: [],
    apiPoint: 'read by msp_user_team_required',
    uiPoint: 'Settings MultiSelect over the staff roles of /iam/roles (roles an administrator adds included)',
    companionOf: 'enforcement.msp_user_team_required',
  },

  // ------------------------------------------------------------ customer onboarding (commit 7)
  'enforcement.customer_account_manager_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'onboarding',
    enforcedIn: 7,
    label: 'An account manager before go-live',
    description: 'A customer needs a named account manager before it goes live',
    message: 'Name the account manager of {name}',
    fields: ['accountManagerId'],
    apiPoint: 'completeOnboarding',
    uiPoint: 'stepper step 1 marked; Setup strip',
  },
  'enforcement.customer_site_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'onboarding',
    enforcedIn: 7,
    label: 'A site before go-live',
    description: 'A customer needs at least one active site before it goes live',
    message: '{name} needs an active site before going live',
    fields: ['sites'],
    apiPoint: 'completeOnboarding',
    uiPoint: 'stepper step 2; Setup strip',
  },
  'enforcement.customer_contact_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'onboarding',
    enforcedIn: 7,
    label: 'A primary contact before go-live',
    description: 'A customer needs a primary contact before it goes live (the requester the staff form defaults to)',
    message: '{name} needs a primary contact',
    fields: ['primaryContact'],
    apiPoint: 'completeOnboarding',
    uiPoint: 'stepper step 2; Setup strip',
  },
  'enforcement.customer_team_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'onboarding',
    enforcedIn: 7,
    label: 'A serving team before go-live',
    description: 'A customer needs at least one team serving it before it goes live: staff who see only their customers (the Engineer role today) find a customer through its teams. Relax it when every staff user holds tenant:all',
    message: '{name} needs at least one team serving it',
    fields: ['teams'],
    apiPoint: 'completeOnboarding',
    uiPoint: 'stepper step 1 (Teams, defaulted to the Service Desk); Setup strip',
  },
  'enforcement.customer_approver_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'onboarding',
    enforcedIn: 7,
    label: 'Someone who may approve, where the portal is used',
    description: 'A customer with portal users needs at least one who may approve before it goes live; a customer with no portal users passes (its approvals fall back to the staff workflow and are counted)',
    message: '{name} has portal users but none may approve',
    fields: ['approvers'],
    apiPoint: 'completeOnboarding when the customer has a portal user',
    uiPoint: 'stepper step 3; Setup strip',
    exemptions: ['a customer with no portal users (counted)'],
  },
  'enforcement.customer_live_before_tickets': {
    kind: 'enum',
    values: ['none', 'portal', 'all'],
    default: 'portal',
    relaxed: 'none',
    group: 'onboarding',
    enforcedIn: 7,
    label: 'Tickets only for live customers',
    description: 'What a customer still being set up (or a prospect) may raise: portal refuses the organisation\'s portal while staff may log the onboarding work, flagged and counted; all refuses staff too and hides the customer from the ticket picker; none refuses nothing. Integrations and preventive-maintenance tickets are exempt',
    message: '{name} is still being set up; finish its setup (or relax the rule) to raise tickets',
    fields: ['onboardingCompletedAt'],
    apiPoint: 'resolvePortalCustomer (portal, all); createTicket and the live=true picker filter (all)',
    uiPoint: 'the ticket form explains the customer\'s state with Continue setup; Setup strip',
    exemptions: ['integrations', 'preventive-maintenance tickets'],
  },
  'enforcement.customer_contract_before_tickets': {
    kind: 'enum',
    values: ['none', 'warn', 'refuse'],
    default: 'warn',
    relaxed: 'none',
    appliesTo: ['incident', 'request'],
    group: 'onboarding',
    enforcedIn: 7,
    label: 'A covering contract for incidents and requests',
    description: 'What happens when an incident or request is raised for a customer with no active contract: warn creates it with a "No covering contract" chip and counts it; refuse turns it away (naming the start date when the only active contract has not started). Logging the call is the obligation; the scope decision is chargeability',
    message: '{name} has no active contract; create one or relax the rule to raise tickets',
    fields: ['contract'],
    apiPoint: 'createTicket after contractForTicket for incident and request',
    uiPoint: 'scope preview explains before Create; Setup strip',
    exemptions: ['integrations (counted)', 'preventive-maintenance tickets'],
  },
  'enforcement.contract_services_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'onboarding',
    enforcedIn: 7,
    label: 'Services before a contract covers',
    description: 'A contract needs the services it covers before it is activated or created in a covering status; a live contract covering nothing would put every ticket out of scope',
    message: 'Add the services the contract covers before activating it',
    fields: ['services'],
    apiPoint: 'assertActivatable in activateContract and createContract with a covering status',
    uiPoint: 'ContractForm services marked; Activate disabled',
  },
  'enforcement.contract_sla_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'onboarding',
    enforcedIn: 7,
    label: 'An SLA policy before a contract covers',
    description: 'A contract needs an SLA policy (or one per covered service) before it is activated',
    message: 'Pick the SLA policy of the contract (or one per covered service)',
    fields: ['slaPolicyId'],
    apiPoint: 'assertActivatable',
    uiPoint: 'ContractForm SLA policy marked',
  },
  'enforcement.contract_support_hours_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'onboarding',
    enforcedIn: 7,
    label: 'Support hours under a business-hours policy',
    description: 'A contract whose SLA policy is not 24x7 needs its support hours named (prefilled from the policy\'s calendar) unless every covered service names its own; the portal and the scope line read them from the contract',
    message: 'Pick the support hours of the contract',
    fields: ['supportHoursCalendarId'],
    apiPoint: 'assertActivatable',
    uiPoint: 'ContractForm Support hours marked under a business-hours policy',
  },
  'enforcement.customer_contract_required': {
    kind: 'boolean',
    default: true,
    relaxed: false,
    group: 'onboarding',
    enforcedIn: 7,
    label: 'An active contract before go-live',
    description: 'A customer needs an active contract (a future start counts) before it goes live, or the draft the go-live names is activated; relax it for a time-and-materials customer',
    message: '{name} needs an active contract; activate the draft (or relax the rule for a time-and-materials customer)',
    fields: ['contract'],
    apiPoint: 'completeOnboarding',
    uiPoint: 'stepper step 4; Setup strip (amber when relaxed)',
  },
} as const satisfies Record<string, RuleDef>;

export type EnforcementKey = keyof typeof RULES;
export interface EnforcementRule extends RuleDef {
  key: EnforcementKey;
}
export const ENFORCEMENT_KEYS = Object.keys(RULES) as EnforcementKey[];
export const ENFORCEMENT_RULES = Object.fromEntries(ENFORCEMENT_KEYS.map((key) => [key, { key, ...(RULES[key] as RuleDef) }])) as Record<EnforcementKey, EnforcementRule>;
export const ENFORCEMENT_RULE_LIST: EnforcementRule[] = ENFORCEMENT_KEYS.map((k) => ENFORCEMENT_RULES[k]);

type RuleOf<K extends EnforcementKey> = (typeof RULES)[K];
/** The value type of one key: a boolean, the enum member, the list members or a number. */
export type EnforcementValueOf<K extends EnforcementKey> = K extends unknown ? (RuleOf<K> extends { kind: 'boolean' } ? boolean : RuleOf<K> extends { kind: 'number' } ? number : RuleOf<K> extends { kind: 'list'; values: readonly (infer V)[] } ? V[] : RuleOf<K> extends { kind: 'enum'; values: readonly (infer V)[] } ? V : never) : never;
export type Enforcement = { [K in EnforcementKey]: EnforcementValueOf<K> };

export const isEnforcementKey = (key: string): key is EnforcementKey => Object.prototype.hasOwnProperty.call(RULES, key);
/** The rules whose checks the current build enforces (`enforcedIn <= ENFORCEMENT_SHIPPED_THROUGH`). */
export const shippedEnforcementRules = (through: number = ENFORCEMENT_SHIPPED_THROUGH): EnforcementRule[] => ENFORCEMENT_RULE_LIST.filter((r) => r.enforcedIn <= through);

// ---------------------------------------------------------------- flipped existing keys

export type FlippedKind = 'boolean' | 'enum';
export interface FlippedDefault {
  key: string;
  kind: FlippedKind;
  values?: readonly string[];
  from: boolean | string;
  to: boolean | string;
  enforcedIn: EnforcementCommit;
  group: EnforcementGroup;
  label: string;
}

/**
 * Existing lifecycle and change settings whose shipped default this batch flips
 * to the strict value. They keep their names and their rows; `tickets.*` and
 * `approvals.*` flip in commit 3, the two `changes.*` keys in commit 5 with their
 * gates and forms. An upgraded installation keeps its stored values; the reset
 * button writes the shipped ones.
 */
export const ENFORCEMENT_FLIPPED_DEFAULTS: FlippedDefault[] = [
  { key: 'tickets.transition_rules', kind: 'enum', values: TRANSITION_PROFILE_KEYS, from: 'standard', to: 'strict', enforcedIn: 3, group: 'tickets', label: 'Status moves the menu offers' },
  { key: 'tickets.pending_reason_required', kind: 'enum', values: PENDING_REASON_MODES, from: 'customer', to: 'always', enforcedIn: 3, group: 'tickets', label: 'A reason on every hold' },
  { key: 'tickets.cancel_comment_required', kind: 'boolean', from: false, to: true, enforcedIn: 3, group: 'tickets', label: 'A comment to cancel' },
  { key: 'tickets.reopen_comment_required', kind: 'boolean', from: false, to: true, enforcedIn: 3, group: 'tickets', label: 'A comment to reopen' },
  { key: 'approvals.rejection_note_required', kind: 'enum', values: REJECTION_NOTE_MODES, from: 'portal', to: 'all', enforcedIn: 3, group: 'approvals', label: 'A note on every rejection' },
  { key: 'changes.require_assessment_for_approval', kind: 'boolean', from: false, to: true, enforcedIn: 5, group: 'changes', label: 'Risk assessed before approval' },
  { key: 'changes.block_blackout_scheduling', kind: 'boolean', from: false, to: true, enforcedIn: 5, group: 'changes', label: 'No window inside a blackout' },
];

/** Lifecycle keys the Settings validator also covers although their default does not flip. */
export const ENFORCEMENT_COMPANION_SPECS: { key: string; kind: FlippedKind; values?: readonly string[] }[] = [{ key: 'approvals.rejected_change', kind: 'enum', values: REJECTED_CHANGE_MODES }];

/** The portal issue form's keys, referenced by the registry and the Settings page, never duplicated (defined and validated in the portal module). */
export const ENFORCEMENT_PORTAL_KEYS: readonly string[] = [
  'portal.issue_form.area_required',
  'portal.issue_form.category_required',
  'portal.issue_form.details_required',
  'portal.issue_form.details_min_chars',
  'portal.issue_form.impact_urgency_required',
  'portal.issue_form.site_required',
  'portal.issue_form.device_required',
  'portal.issue_form.ask_affected_users',
  'portal.issue_form.ask_contact_phone',
  'portal.issue_form.show_out_of_scope',
];

/** Rules reserved for a later batch: named so the keys are spoken for, never seeded, never read. */
export const ENFORCEMENT_FOLLOW_UPS: { key: string; note: string }[] = [
  { key: 'enforcement.pending_expected_required', note: 'An expected end on every hold' },
  { key: 'enforcement.time_entry_before_resolve', note: 'At least one time entry before resolving' },
  { key: 'enforcement.customer_reply_before_resolve_customer_wait', note: 'A customer-visible reply before resolving from a customer wait' },
  { key: 'enforcement.major_comms_lead_required', note: 'A communications lead on major incidents' },
  { key: 'enforcement.change_template_plans_required', note: 'Plans on a template before activation' },
  { key: 'enforcement.cab_chair_required', note: 'A chair on every CAB meeting' },
  { key: 'enforcement.problem_symptoms_required', note: 'Symptoms on a problem at creation' },
  { key: 'enforcement.catalog_item_sla_required', note: 'An SLA policy or class on active items' },
  { key: 'enforcement.service_owner_required', note: 'An owner on active services' },
  { key: 'enforcement.contract_scope_required', note: 'Scope lines or an agreement on a covering contract (attention only)' },
  { key: 'enforcement.ci_site_required', note: 'A site on physical configuration items' },
  { key: 'enforcement.ci_services_required', note: 'A service on configuration items' },
  { key: 'enforcement.visit_engineer_before_schedule', note: 'An engineer before a visit is scheduled' },
  { key: 'enforcement.visit_checklist_required', note: 'A checklist on every visit' },
  { key: 'enforcement.priority_matrix_complete', note: 'Every impact and urgency cell filled' },
  { key: 'enforcement.article_category_required', note: 'A category on published articles' },
  { key: 'enforcement.article_body_required', note: 'A body on published articles' },
  { key: 'enforcement.rota_participants_required', note: 'Participants on an active on-call rota' },
  { key: 'enforcement.escalation_rule_action_required', note: 'An action on active escalation rules' },
  { key: 'enforcement.sla_policy_targets_required', note: 'Targets on active SLA policies (counter only)' },
  { key: 'enforcement.pm_program_team_required', note: 'A team on preventive-maintenance programmes' },
  { key: 'enforcement.pm_program_checklist_required', note: 'A checklist on preventive-maintenance programmes' },
  { key: 'enforcement.visit_site_required', note: 'A site on every visit' },
];

// ---------------------------------------------------------------- field labels and messages

/** The words of each field the rules read: the refusal, the missing line and the tooltip use the same ones. */
export const ENFORCEMENT_FIELD_LABELS: Record<string, string> = {
  categoryId: 'classification',
  subcategoryId: 'the type or activity',
  impactId: 'impact',
  urgencyId: 'urgency',
  requesterContactId: 'a requester',
  requesterUserId: 'a requester',
  description: 'a description',
  securitySeverityId: 'security severity',
  assignedTeamId: 'a team',
  assigneeId: 'an engineer',
  resolutionCodeId: 'a resolution code',
  resolutionNotes: 'resolution notes',
  closureCodeId: 'a closure code',
  primaryCiId: 'the affected configuration item',
  primaryAssetId: 'the affected asset',
  ciIds: 'the affected configuration items',
  tasks: 'open tasks',
  approvalStatus: 'approval',
  justification: 'the justification',
  riskAssessment: 'the risk assessment',
  impactAssessment: 'the impact assessment',
  implementationPlan: 'the implementation plan',
  testPlan: 'the test plan',
  backoutPlan: 'the backout plan',
  communicationPlan: 'the communication plan',
  scheduledStart: 'the planned start',
  scheduledEnd: 'the planned end',
  cabMeetingId: 'a CAB meeting',
  cabDecision: 'the CAB\'s decision',
  implementationNotes: 'implementation notes',
  actualStart: 'the actual start',
  actualEnd: 'the actual end',
  pirOutcome: 'the review outcome',
  pirNotes: 'the review notes',
  rootCause: 'the root cause',
  workaround: 'the workaround',
  permanentFix: 'the permanent fix',
  fixChangeId: 'the fix change',
  purpose: 'a purpose',
  organisationHasApprover: 'someone who may approve',
  steps: 'complete steps',
  onBehalf: 'approve on behalf',
  comment: 'a note',
  teamId: 'a team',
  ticketCategoryId: 'a ticket category',
  defaultTeamId: 'a default team',
  ownerTeamId: 'an owner team',
  checklist: 'the required checklist items',
  siteId: 'a site',
  commanderUserId: 'an incident commander',
  majorReview: 'the post-incident review',
  roles: 'a role',
  managerUserId: 'a manager',
  userId: 'an engineer',
  teams: 'a team',
  accountManagerId: 'an account manager',
  sites: 'a site',
  primaryContact: 'a primary contact',
  approvers: 'someone who may approve',
  onboardingCompletedAt: 'a completed setup',
  contract: 'an active contract',
  services: 'covered services',
  slaPolicyId: 'an SLA policy',
  supportHoursCalendarId: 'support hours',
};

export const enforcementFieldLabel = (field: string) => ENFORCEMENT_FIELD_LABELS[field] ?? field.replace(/Id$/, '').replace(/([A-Z])/g, ' $1').toLowerCase();
/** The labels of a field list, each word once ("a requester" twice for the two requester columns is one). */
export const enforcementFieldLabels = (fields: readonly string[]) => [...new Set(fields.map(enforcementFieldLabel))];

/** "Missing: classification, impact" (the line under a disabled submit and the refusal's second sentence). */
export const missingLine = (labels: readonly string[]) => `Missing: ${labels.join(', ')}`;

/** Fills a message template with the words of this case; a variable the caller did not give keeps its braces so the gap is visible. */
export function enforcementMessage(key: EnforcementKey, vars: Record<string, string | number> = {}): string {
  const rule = ENFORCEMENT_RULES[key];
  const filled: Record<string, string | number> = { fields: enforcementFieldLabels(rule.fields).join(', '), ...vars };
  return rule.message.replace(/\{(\w+)\}/g, (m, name: string) => (filled[name] !== undefined ? String(filled[name]) : m));
}

/** The message with example words, for the Settings row's "Refuses with …" (never the raw template). */
export function enforcementExample(key: EnforcementKey): string {
  const rule = ENFORCEMENT_RULES[key];
  if (!rule.message) return '';
  const what = rule.appliesTo?.length === 1 ? exampleWhat(rule.appliesTo[0]!) : 'this incident';
  const number = rule.appliesTo?.length === 1 ? exampleNumber(rule.appliesTo[0]!) : 'INC-000123';
  return enforcementMessage(key, { what, number, name: 'Acme Retail', count: 2, customer: 'Acme Retail' });
}
const exampleWhat = (type: TicketType) => (type === 'incident' ? 'this incident' : type === 'request' ? 'the request' : type === 'problem' ? 'the problem' : 'the change');
const exampleNumber = (type: TicketType) => (type === 'incident' ? 'INC-000123' : type === 'request' ? 'REQ-000123' : type === 'problem' ? 'PRB-000123' : 'CHG-000123');
/** "this incident", "the request": the `{what}` of a creation rule for a ticket type. */
export const creationWhat = (type: TicketType) => exampleWhat(type);

// ---------------------------------------------------------------- values: defaults, parsing, validation

/** A member of an open list: a key as the roles table spells one. */
const OPEN_LIST_MEMBER = /^[a-z0-9_]{1,64}$/;

const asBool = (v: unknown): boolean | null => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : null);

/** Why a written value does not fit the key's kind, or null when it does ("true or false", "Allowed values: …", "a whole number between 0 and 1000"). */
export function enforcementValueError(key: string, value: unknown): string | null {
  const rule = isEnforcementKey(key) ? ENFORCEMENT_RULES[key] : null;
  const spec: { kind: EnforcementKind; values?: readonly string[]; min?: number; max?: number } | null = rule ?? ENFORCEMENT_FLIPPED_DEFAULTS.find((f) => f.key === key) ?? ENFORCEMENT_COMPANION_SPECS.find((f) => f.key === key) ?? null;
  if (!spec) return null;
  switch (spec.kind) {
    case 'boolean':
      return typeof value === 'boolean' ? null : `${key} must be true or false`;
    case 'enum':
      return typeof value === 'string' && spec.values!.includes(value) ? null : `${key}: Allowed values: ${spec.values!.join(', ')}`;
    case 'list':
      if (rule?.openList) return Array.isArray(value) && value.every((v) => typeof v === 'string' && OPEN_LIST_MEMBER.test(v)) ? null : `${key} must be a list of role keys`;
      return Array.isArray(value) && value.every((v) => typeof v === 'string' && spec.values!.includes(v)) ? null : `${key} must be a list of: ${spec.values!.join(', ')}`;
    case 'number':
      return typeof value === 'number' && Number.isInteger(value) && value >= (spec.min ?? 0) && value <= (spec.max ?? Number.MAX_SAFE_INTEGER) ? null : `${key} must be a whole number between ${spec.min ?? 0} and ${spec.max ?? 'any'}`;
  }
}

/**
 * The tolerant reading of one stored value, or null when nothing can be made of it: a boolean accepts 'true'/'false', a number
 * (or a numeric string) rounds and clamps, a list drops unknown members. `enforcementValueOf` falls back to the default exactly
 * when this returns null, and `enforcementInvalid` flags exactly those rows, so the Settings page's "the default applies" is true.
 */
function enforcementParse(rule: EnforcementRule, raw: unknown): EnforcementValue | null {
  if (raw === undefined || raw === null) return null;
  switch (rule.kind) {
    case 'boolean':
      return asBool(raw);
    case 'enum':
      return typeof raw === 'string' && rule.values!.includes(raw) ? raw : null;
    case 'list':
      return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string' && (rule.openList ? OPEN_LIST_MEMBER.test(v) : rule.values!.includes(v))) : null;
    case 'number': {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
      return Number.isFinite(n) ? Math.min(rule.max ?? n, Math.max(rule.min ?? n, Math.round(n))) : null;
    }
  }
}

/** One key's stored value parsed tolerantly (see `enforcementParse`); a missing or unreadable value is the default. */
export function enforcementValueOf<K extends EnforcementKey>(key: K, raw: unknown): EnforcementValueOf<K> {
  const rule = ENFORCEMENT_RULES[key];
  return (enforcementParse(rule, raw) ?? defaultValue(rule)) as EnforcementValueOf<K>;
}

const isList = (v: EnforcementValue): v is readonly string[] => Array.isArray(v);
const defaultValue = (rule: EnforcementRule): EnforcementValue => (Array.isArray(rule.default) ? [...rule.default] : rule.default);
const relaxedValue = (rule: EnforcementRule): EnforcementValue => (Array.isArray(rule.relaxed) ? [...rule.relaxed] : rule.relaxed);
export const enforcementDefaultOf = <K extends EnforcementKey>(key: K) => defaultValue(ENFORCEMENT_RULES[key]) as EnforcementValueOf<K>;
export const enforcementRelaxedOf = <K extends EnforcementKey>(key: K) => relaxedValue(ENFORCEMENT_RULES[key]) as EnforcementValueOf<K>;

/** Every key at its shipped value. */
export function enforcementDefaults(): Enforcement {
  return Object.fromEntries(ENFORCEMENT_KEYS.map((k) => [k, defaultValue(ENFORCEMENT_RULES[k])])) as Enforcement;
}

/** The registry read over a settings map (the lookups' `settings` or the rows by key): a missing or malformed row reads as the default. */
export function enforcementOf(settings: Record<string, unknown> | undefined | null): Enforcement {
  return Object.fromEntries(ENFORCEMENT_KEYS.map((k) => [k, enforcementValueOf(k, settings?.[k])])) as unknown as Enforcement;
}

/** The keys whose stored value the parser rejects, so the default applies (the Settings page shows "Invalid value: the default applies"); the same reading `enforcementValueOf` makes. */
export function enforcementInvalid(settings: Record<string, unknown> | undefined | null): EnforcementKey[] {
  if (!settings) return [];
  return ENFORCEMENT_KEYS.filter((k) => settings[k] !== undefined && settings[k] !== null && enforcementParse(ENFORCEMENT_RULES[k], settings[k]) === null);
}

/** Whether a stored value equals the registry default (the Settings page's "changed" mark and the Overview's relaxed count read it). */
export function enforcementIsDefault(key: EnforcementKey, value: unknown): boolean {
  const v = enforcementValueOf(key, value) as EnforcementValue;
  const d = defaultValue(ENFORCEMENT_RULES[key]);
  return isList(v) && isList(d) ? v.length === d.length && [...v].sort().join('|') === [...d].sort().join('|') : v === d;
}
/** Whether a value is the relaxed one (false, none, [] or 0). */
export function enforcementIsRelaxed(key: EnforcementKey, value: unknown): boolean {
  const v = enforcementValueOf(key, value) as EnforcementValue;
  const r = relaxedValue(ENFORCEMENT_RULES[key]);
  return isList(v) && isList(r) ? v.length === r.length : v === r;
}

// ---------------------------------------------------------------- ticket creation rules (pure)

export type TicketCreationSource = 'ui' | 'api' | 'ai' | 'integration' | 'system';
export type TicketDomain = 'general' | 'noc' | 'soc' | 'amc' | 'service_desk';

/** What the form or the API call carries, after the catalog item and the template filled the gaps. */
export interface TicketCreationDraft {
  categoryId?: string | null;
  /** True when the chosen classification is a root (an area alone), which never counts as classified. */
  categoryIsRoot?: boolean;
  subcategoryId?: string | null;
  impactId?: string | null;
  urgencyId?: string | null;
  requesterContactId?: string | null;
  requesterUserId?: string | null;
  /** The effective description (the catalog Details or the template's text standing in). */
  description?: string | null;
  securitySeverityId?: string | null;
}

/** The facts the exemptions read; both sides derive them the same way. */
export interface TicketCreationContext {
  type: TicketType;
  source: TicketCreationSource;
  /** Set by the preventive-maintenance module; no job processor raises tickets. */
  raisedBy?: 'pm' | null;
  /** A customer user (the portal), governed by portal.issue_form.* and exempt from every creation rule. */
  isCustomer: boolean;
  /** The category's domain, else the chosen service's (`general` when neither says). */
  domain: TicketDomain | string;
  /** An explicit priority, or the catalog item's default priority. */
  priorityGiven: boolean;
  /** The catalog item's ticket category, which satisfies the classification rule for a request. */
  itemCategoryId: string | null;
  /** The request's catalog item has form answers or Details, which stand in for the description. */
  itemFormFilled?: boolean;
  /** enforcement.ticket_description_min_chars */
  descriptionMinChars: number;
}

export interface EnforcementMissing {
  rule: EnforcementKey;
  fields: string[];
  labels: string[];
}

/** The ticket types `enforcement.ticket_impact_urgency_required` reads under a value. */
export const impactUrgencyApplies = (value: Enforcement['enforcement.ticket_impact_urgency_required'], type: TicketType) => (value === 'incidents' ? type === 'incident' : value === 'incidents_requests' ? type === 'incident' || type === 'request' : value === 'all');

/**
 * Which creation rules a draft still fails, under the registry values and the
 * context. Exemptions live here, once, for both sides: a customer user keeps the
 * portal's rules; a preventive-maintenance ticket is exempt from every creation
 * rule; an integration is exempt from the classification and the requester and,
 * when it names a priority, from impact and urgency; a catalog item satisfies the
 * classification (its ticket category), impact and urgency (its default priority)
 * and the description (its form answers or Details) of a request; the requester
 * rule reads incidents and requests only; impact and urgency read the types its
 * value names, and on an incident only the matrix satisfies it.
 */
export function ticketCreationMissing(enf: Enforcement, draft: TicketCreationDraft, ctx: TicketCreationContext): EnforcementMissing[] {
  if (ctx.isCustomer || ctx.raisedBy === 'pm') return [];
  const integration = ctx.source === 'integration';
  const out: EnforcementMissing[] = [];
  const push = (rule: EnforcementKey, fields: string[]) => out.push({ rule, fields, labels: enforcementFieldLabels(fields) });

  // 1. Classification
  const cls = enf['enforcement.ticket_classification_required'];
  if (cls !== 'none' && !integration && ENFORCEMENT_RULES['enforcement.ticket_classification_required'].appliesTo!.includes(ctx.type)) {
    const itemSatisfies = ctx.type === 'request' && !!ctx.itemCategoryId;
    if (!itemSatisfies) {
      const hasCategory = !!draft.categoryId && !draft.categoryIsRoot;
      const missing: string[] = [];
      if (!hasCategory) missing.push('categoryId');
      // A request classifies to the category (its leaf is the catalog item, and the form offers no leaf column), so `leaf` reads the other types only.
      if (cls === 'leaf' && ctx.type !== 'request' && !draft.subcategoryId) missing.push('subcategoryId');
      if (missing.length) push('enforcement.ticket_classification_required', missing);
    }
  }

  // 2. Impact and urgency
  const iu = enf['enforcement.ticket_impact_urgency_required'];
  if (iu !== 'none' && impactUrgencyApplies(iu, ctx.type)) {
    const prioritySatisfies = ctx.type !== 'incident' && ctx.priorityGiven;
    const integrationExempt = integration && ctx.priorityGiven;
    if (!prioritySatisfies && !integrationExempt) {
      const missing: string[] = [];
      if (!draft.impactId) missing.push('impactId');
      if (!draft.urgencyId) missing.push('urgencyId');
      if (missing.length) push('enforcement.ticket_impact_urgency_required', missing);
    }
  }

  // 3. Requester
  if (enf['enforcement.ticket_requester_required'] && !integration && ENFORCEMENT_RULES['enforcement.ticket_requester_required'].appliesTo!.includes(ctx.type)) {
    if (!draft.requesterContactId && !draft.requesterUserId) push('enforcement.ticket_requester_required', ['requesterContactId', 'requesterUserId']);
  }

  // 4. Description
  if (enf['enforcement.ticket_description_required']) {
    const min = Math.max(1, ctx.descriptionMinChars);
    const text = (draft.description ?? '').trim();
    const formSatisfies = ctx.type === 'request' && !!ctx.itemFormFilled;
    if (text.length < min && !formSatisfies) push('enforcement.ticket_description_required', ['description']);
  }

  // 5. Security severity
  if (enf['enforcement.security_severity_required'] && ctx.domain === 'soc' && !draft.securitySeverityId) push('enforcement.security_severity_required', ['securitySeverityId']);

  return out;
}

/** The fields the creation rules mark required for this context (the form's marks), from the same function with an empty draft. */
export function ticketCreationRequiredFields(enf: Enforcement, ctx: TicketCreationContext): { rule: EnforcementKey; fields: string[] }[] {
  return ticketCreationMissing(enf, {}, ctx).map(({ rule, fields }) => ({ rule, fields }));
}

// ---------------------------------------------------------------- mandatory fields per state (pure)

/** The status keys that mean work has started (the API's `REOPEN_KEY` values, the web's `WORKING_KEY`). */
export const WORKING_STATUS_KEYS: readonly string[] = ['in_progress', 'in_fulfilment', 'under_investigation', 'implementing'];
/** The change statuses that need approval first under `enforcement.change_approval_before_scheduled`. */
export const CHANGE_APPROVAL_GATED_KEYS: readonly string[] = ['scheduled', 'implementing'];
/** The approval states that satisfy the change approval gate (a pre-approved standard change is `not_required`). */
export const APPROVAL_SATISFIED: readonly string[] = ['approved', 'not_required'];
/** The problem statuses that need the root cause first under `enforcement.problem_root_cause_required`. */
export const PROBLEM_ROOT_CAUSE_GATED_KEYS: readonly string[] = ['root_cause_identified', 'known_error'];
/** The problem status the known-error flag sets, and that needs the workaround under `enforcement.problem_workaround_required`. */
export const KNOWN_ERROR_STATUS_KEY = 'known_error';

/** What the per-state rules read of a ticket; the API loads it from the row and its children, the web from the detail payload. */
export interface TicketStateView {
  type: TicketType;
  assignedTeamId: string | null;
  assigneeId: string | null;
  categoryId: string | null;
  /** The classification stopped at an area (the portal's "Not sure"), which never counts as classified. */
  categoryIsRoot: boolean;
  subcategoryId: string | null;
  /** The priority's level (1 = P1); null when the ticket has none. */
  priorityLevel: number | null;
  primaryCiId: string | null;
  primaryAssetId: string | null;
  /** Linked configuration items and assets beyond the primary ones. */
  ciCount: number;
  assetCount: number;
  /** The customer has at least one configuration item or asset: the CI rule bites only where a register exists. */
  customerHasRegister: boolean;
  /** Tasks still open or in progress. */
  openTaskCount: number;
  approvalStatus: string | null;
  /** A change's type (standard, normal, emergency); null on the other types. */
  changeType: string | null;
  resolutionCodeId: string | null;
  resolutionNotes: string | null;
  /** A change's implementation notes stand in for the resolution notes. */
  implementationNotes: string | null;
  closureCodeId: string | null;
  // --- a change's record (the rows of commit 5 read these; null on the other types)
  /** The template a standard change was raised from: exempt from the CAB and the post-implementation review. */
  changeTemplateId: string | null;
  /** The questionnaire's level (low, medium, high) the CAB and review rules read under `high_risk`; null until the risk is assessed. */
  riskLevel: string | null;
  implementationPlan: string | null;
  testPlan: string | null;
  backoutPlan: string | null;
  communicationPlan: string | null;
  scheduledStart: string | Date | null;
  scheduledEnd: string | Date | null;
  cabMeetingId: string | null;
  /** The decision of the change's agenda item at that meeting (pending, approved, rejected, deferred); null without a meeting. */
  cabDecision: string | null;
  actualStart: string | Date | null;
  actualEnd: string | Date | null;
  pirOutcome: string | null;
  pirNotes: string | null;
  // --- a problem's record
  rootCause: string | null;
  workaround: string | null;
  permanentFix: string | null;
  fixChangeId: string | null;
  // --- a major incident's record (the row of commit 6; false on every other ticket)
  /** The ticket is flagged a major incident now (a demoted one is not). */
  isMajor: boolean;
  /** The post-incident review is complete (`major_incidents.status = 'review_done'`). */
  majorReviewDone: boolean;
}

/** The move the rules are checked for: the categories on both sides and the target's key. */
export interface StateMove {
  fromCategory: StatusCategory | null;
  toCategory: StatusCategory | null;
  toKey: string;
}

/** What the dialog gives with the move (the rules that ask the dialog read these before the ticket). */
export interface StateMoveInput {
  resolutionCodeId?: string | null;
  resolutionNotes?: string | null;
  closureCodeId?: string | null;
  /** What *Mark implemented* (or *Failed*) gives with a change's move: the notes and the actual times. */
  implementationNotes?: string | null;
  actualStart?: string | Date | null;
  actualEnd?: string | Date | null;
}

/** The paths exempt from the per-state rules: a customer user (the portal keeps its own rules) and a flow-set move; auto-close from the closure code rule alone. */
export interface StateMoveContext {
  isCustomer?: boolean;
  flowSet?: boolean;
  autoClose?: boolean;
}

export interface StateRule {
  key: EnforcementKey;
  /** Whether the rule reads this move (the target's category and key, the ticket's type). */
  applies(move: StateMove, ticket: Pick<TicketStateView, 'type'>): boolean;
  /** The fields the move still lacks under the registry value (empty when satisfied). */
  check(enf: Enforcement, ticket: TicketStateView, given: StateMoveInput): string[];
  /** The dialog asks for these fields with the move (a code, the notes): the web marks them required rather than greying the move. */
  dialog?: boolean;
  /** A rule whose message counts something ({count}). */
  count?(ticket: TicketStateView): number;
  /** Auto-close is exempt from this rule (the closure code: the job carries its own). */
  autoCloseExempt?: boolean;
}

export interface StateMissing extends EnforcementMissing {
  /** The number the message prints ({count}), when the rule counts. */
  count?: number;
  /** The dialog collects these fields with the move; the ticket itself must carry the others first. */
  dialog: boolean;
}

const typeApplies = (key: EnforcementKey, type: TicketType) => (ENFORCEMENT_RULES[key].appliesTo ?? []).includes(type);
const given = <T>(v: T | undefined, stored: T) => (v !== undefined ? v : stored);
const text = (v: string | null | undefined) => (typeof v === 'string' && v.trim().length > 0 ? v : null);
const present = (v: string | Date | null | undefined) => (v instanceof Date ? true : !!text(v));
/** A standard change: raised from a template or typed standard. Pre-approved, never on a CAB agenda, no post-implementation review. */
export const isStandardChange = (t: Pick<TicketStateView, 'type' | 'changeType' | 'changeTemplateId'>) => t.type === 'change' && (t.changeType === 'standard' || !!t.changeTemplateId);
/** Whether a `none | high_risk | all` value holds this change (the CAB and review rules). */
const riskGateBites = (value: 'none' | 'high_risk' | 'all', t: Pick<TicketStateView, 'riskLevel'>) => value === 'all' || (value === 'high_risk' && t.riskLevel === 'high');
const RESOLVED_TARGETS: readonly (StatusCategory | null)[] = ['resolved'];
/**
 * A move the resolve rules read: into a resolved status, or into Closed from anywhere but a resolved status (closing
 * without resolving needs what resolving needs, so Close is no door around the code, the notes, the classification,
 * the configuration item and the engineer).
 */
const closesUnresolved = (move: StateMove) => move.toCategory === 'closed' && move.fromCategory !== 'resolved';
const resolvesOrClosesUnresolved = (move: StateMove) => RESOLVED_TARGETS.includes(move.toCategory) || closesUnresolved(move);
const ENDED_TARGETS: readonly (StatusCategory | null)[] = ['closed', 'cancelled'];

/**
 * The mandatory fields per state, one row per rule, keyed by the move's target
 * and the ticket's type; read by the API (`assertStateRequirements`, the
 * auto-close job) and by the web (`stateRequirements`), so the greyed item, the
 * disabled button and the refusal agree word for word. Commit 5 added the change and problem rows, commit 6 the
 * major-incident row (40).
 */
export const STATE_RULES: readonly StateRule[] = [
  // 6. A team (or an engineer) before work starts.
  {
    key: 'enforcement.team_before_work',
    applies: (move, t) => WORKING_STATUS_KEYS.includes(move.toKey) && typeApplies('enforcement.team_before_work', t.type),
    check: (enf, t) => (enf['enforcement.team_before_work'] && !t.assignedTeamId && !t.assigneeId ? ['assignedTeamId'] : []),
  },
  // 7. A resolution code, chosen with the move (an incident, request or problem; a change's outcome is its status).
  {
    key: 'enforcement.resolution_code_required',
    dialog: true,
    applies: (move, t) => resolvesOrClosesUnresolved(move) && typeApplies('enforcement.resolution_code_required', t.type),
    check: (enf, t, g) => (enf['enforcement.resolution_code_required'] && !given(g.resolutionCodeId, t.resolutionCodeId) ? ['resolutionCodeId'] : []),
  },
  // 8. Resolution notes, written with the move (a change's implementation notes stand in).
  {
    key: 'enforcement.resolution_notes_required',
    dialog: true,
    applies: (move, t) => resolvesOrClosesUnresolved(move) && typeApplies('enforcement.resolution_notes_required', t.type),
    check: (enf, t, g) => (enf['enforcement.resolution_notes_required'] && !text(g.resolutionNotes) && !text(t.resolutionNotes) && !(t.type === 'change' && text(given(g.implementationNotes, t.implementationNotes))) ? ['resolutionNotes'] : []),
  },
  // 21. What was done and the actual times, given with a change's Mark implemented or Failed (or stored before it).
  {
    key: 'enforcement.change_implementation_notes_required',
    dialog: true,
    applies: (move, t) => resolvesOrClosesUnresolved(move) && typeApplies('enforcement.change_implementation_notes_required', t.type),
    check: (enf, t, g) => {
      if (!enf['enforcement.change_implementation_notes_required']) return [];
      const missing: string[] = [];
      if (!text(given(g.implementationNotes, t.implementationNotes))) missing.push('implementationNotes');
      if (!present(given(g.actualStart, t.actualStart))) missing.push('actualStart');
      if (!present(given(g.actualEnd, t.actualEnd))) missing.push('actualEnd');
      return missing;
    },
  },
  // 9. A closure code to close or cancel (staff; the customer paths and auto-close carry their own).
  {
    key: 'enforcement.close_code_required',
    dialog: true,
    autoCloseExempt: true,
    applies: (move, t) => ENDED_TARGETS.includes(move.toCategory) && typeApplies('enforcement.close_code_required', t.type),
    check: (enf, t, g) => (enf['enforcement.close_code_required'] && !given(g.closureCodeId, t.closureCodeId) ? ['closureCodeId'] : []),
  },
  // 10. Classified below the area before resolving (an incident or request; the area alone never counts).
  {
    key: 'enforcement.classification_before_resolve',
    applies: (move, t) => resolvesOrClosesUnresolved(move) && typeApplies('enforcement.classification_before_resolve', t.type),
    check: (enf, t) => {
      const v = enf['enforcement.classification_before_resolve'];
      if (v === 'none') return [];
      const missing: string[] = [];
      if (!t.categoryId || t.categoryIsRoot) missing.push('categoryId');
      // A request's leaf is its catalog item, so `leaf` reads the incident alone.
      if (v === 'leaf' && t.type !== 'request' && !t.subcategoryId) missing.push('subcategoryId');
      return missing;
    },
  },
  // 11. A configuration item or asset on high-priority incidents; a customer with no register passes (and is counted).
  {
    key: 'enforcement.ci_before_resolve',
    applies: (move, t) => resolvesOrClosesUnresolved(move) && typeApplies('enforcement.ci_before_resolve', t.type),
    check: (enf, t) => {
      const v = enf['enforcement.ci_before_resolve'];
      if (v === 'none' || !t.customerHasRegister) return [];
      const level = t.priorityLevel ?? Number.MAX_SAFE_INTEGER;
      const bites = v === 'all' || (v === 'p1' && level <= 1) || (v === 'p1_p2' && level <= 2);
      if (!bites) return [];
      return t.primaryCiId || t.primaryAssetId || t.ciCount > 0 || t.assetCount > 0 ? [] : ['primaryCiId'];
    },
  },
  // 12. An engineer before resolving (an incident, request or problem).
  {
    key: 'enforcement.assignee_before_resolve',
    applies: (move, t) => resolvesOrClosesUnresolved(move) && typeApplies('enforcement.assignee_before_resolve', t.type),
    check: (enf, t) => (enf['enforcement.assignee_before_resolve'] && !t.assigneeId ? ['assigneeId'] : []),
  },
  // 25. A permanent fix recorded, or a fix change linked, before a problem is resolved.
  {
    key: 'enforcement.problem_fix_before_resolve',
    applies: (move, t) => resolvesOrClosesUnresolved(move) && typeApplies('enforcement.problem_fix_before_resolve', t.type),
    check: (enf, t) => (enf['enforcement.problem_fix_before_resolve'] && !text(t.permanentFix) && !t.fixChangeId ? ['permanentFix'] : []),
  },
  // 13. No open tasks before resolving or closing.
  {
    key: 'enforcement.open_tasks_block_resolve',
    applies: (move, t) => (RESOLVED_TARGETS.includes(move.toCategory) || move.toCategory === 'closed') && typeApplies('enforcement.open_tasks_block_resolve', t.type),
    check: (enf, t) => (enf['enforcement.open_tasks_block_resolve'] && t.openTaskCount > 0 ? ['tasks'] : []),
    count: (t) => t.openTaskCount,
  },
  // 22. The post-implementation review before a change is closed; a standard (template) change is exempt, `high_risk` holds high-risk changes alone.
  {
    key: 'enforcement.change_pir_required',
    applies: (move, t) => move.toCategory === 'closed' && typeApplies('enforcement.change_pir_required', t.type),
    check: (enf, t) => {
      const v = enf['enforcement.change_pir_required'];
      if (v === 'none' || isStandardChange(t) || !riskGateBites(v, t)) return [];
      const missing: string[] = [];
      if (!text(t.pirOutcome)) missing.push('pirOutcome');
      if (!text(t.pirNotes)) missing.push('pirNotes');
      return missing;
    },
  },
  // 15. The plans before a change is scheduled or started (a template's plans count: they are copied onto the change).
  {
    key: 'enforcement.change_plans_required',
    applies: (move, t) => CHANGE_APPROVAL_GATED_KEYS.includes(move.toKey) && typeApplies('enforcement.change_plans_required', t.type),
    check: (enf, t) => enf['enforcement.change_plans_required'].filter((f) => !text(t[f as 'implementationPlan' | 'testPlan' | 'backoutPlan' | 'communicationPlan'])),
  },
  // 18. A planned start and end before a change is scheduled or started.
  {
    key: 'enforcement.change_window_before_scheduled',
    applies: (move, t) => CHANGE_APPROVAL_GATED_KEYS.includes(move.toKey) && typeApplies('enforcement.change_window_before_scheduled', t.type),
    check: (enf, t) => (enf['enforcement.change_window_before_scheduled'] ? (['scheduledStart', 'scheduledEnd'] as const).filter((f) => !present(t[f])) : []),
  },
  // 17. Approval before a change is scheduled or started; an emergency change passes under `normal` (flagged "Approval after the fact").
  {
    key: 'enforcement.change_approval_before_scheduled',
    applies: (move, t) => t.type === 'change' && CHANGE_APPROVAL_GATED_KEYS.includes(move.toKey),
    check: (enf, t) => {
      const v = enf['enforcement.change_approval_before_scheduled'];
      if (v === 'none') return [];
      if (v === 'normal' && t.changeType === 'emergency') return [];
      return APPROVAL_SATISFIED.includes(t.approvalStatus ?? '') ? [] : ['approvalStatus'];
    },
  },
  // 20. The CAB's approval on an agenda before a normal or emergency change is started; `high_risk` holds high-risk changes alone, a standard change never goes to the CAB.
  {
    key: 'enforcement.change_cab_before_implementing',
    applies: (move, t) => move.toKey === 'implementing' && typeApplies('enforcement.change_cab_before_implementing', t.type),
    check: (enf, t) => {
      const v = enf['enforcement.change_cab_before_implementing'];
      if (v === 'none' || isStandardChange(t) || !riskGateBites(v, t)) return [];
      if (!t.cabMeetingId) return ['cabMeetingId'];
      return t.cabDecision === 'approved' ? [] : ['cabDecision'];
    },
  },
  // 23. The root cause before a problem reaches Root Cause Identified or Known Error.
  {
    key: 'enforcement.problem_root_cause_required',
    applies: (move, t) => PROBLEM_ROOT_CAUSE_GATED_KEYS.includes(move.toKey) && typeApplies('enforcement.problem_root_cause_required', t.type),
    check: (enf, t) => (enf['enforcement.problem_root_cause_required'] && !text(t.rootCause) ? ['rootCause'] : []),
  },
  // 24. A documented workaround before a problem reaches Known Error (the flag sets the status, so the flag meets the same rule).
  {
    key: 'enforcement.problem_workaround_required',
    applies: (move, t) => move.toKey === KNOWN_ERROR_STATUS_KEY && typeApplies('enforcement.problem_workaround_required', t.type),
    check: (enf, t) => (enf['enforcement.problem_workaround_required'] && !text(t.workaround) ? ['workaround'] : []),
  },
  // 40. The post-incident review before a major incident is closed; auto-close meets it like a person (the job leaves such tickets out of its batch and counts them).
  {
    key: 'enforcement.major_review_before_close',
    applies: (move, t) => move.toCategory === 'closed' && typeApplies('enforcement.major_review_before_close', t.type),
    check: (enf, t) => (enf['enforcement.major_review_before_close'] && t.isMajor && !t.majorReviewDone ? ['majorReview'] : []),
  },
];

/** The state rules that read a move at all (before the values are applied): what the menu may have to grey. */
export const stateRulesFor = (move: StateMove, ticket: Pick<TicketStateView, 'type'>): StateRule[] => STATE_RULES.filter((r) => r.applies(move, ticket));

/**
 * Which per-state rules a move still fails, in table order, under the registry
 * values. Exemptions live here, once, for both sides: a customer user (the
 * portal's reopen, cancel and confirm-close keep the portal's own rules) and a
 * flow-set move (the approvals service, the customer's reply) pass everything;
 * auto-close passes the closure code rule alone and still meets the rest, so the
 * job skips what a person could not close. A move to the status the ticket is
 * already in (a wait rewritten, notes amended) fails nothing.
 */
export function stateMissing(enf: Enforcement, ticket: TicketStateView, move: StateMove, givenInput: StateMoveInput = {}, ctx: StateMoveContext = {}): StateMissing[] {
  if (ctx.isCustomer || ctx.flowSet) return [];
  const out: StateMissing[] = [];
  for (const rule of STATE_RULES) {
    if (!rule.applies(move, ticket)) continue;
    if (ctx.autoClose && rule.autoCloseExempt) continue;
    const fields = rule.check(enf, ticket, givenInput);
    if (!fields.length) continue;
    // The close dialog collects the closure code alone: a resolution code or notes asked by a close without a resolve must be on the ticket first (resolve it).
    const dialog = !!rule.dialog && !(closesUnresolved(move) && rule.key !== 'enforcement.close_code_required');
    out.push({ rule: rule.key, fields, labels: enforcementFieldLabels(fields), dialog, ...(rule.count ? { count: rule.count(ticket) } : {}) });
  }
  return out;
}

/** Whether an emergency change reaches Scheduled or Implementing on the emergency pass (the "Approval after the fact" chip). */
export const changeApprovalAfterTheFact = (enf: Enforcement, ticket: Pick<TicketStateView, 'type' | 'changeType' | 'approvalStatus'>) => ticket.type === 'change' && ticket.changeType === 'emergency' && enf['enforcement.change_approval_before_scheduled'] === 'normal' && !APPROVAL_SATISFIED.includes(ticket.approvalStatus ?? '');

/**
 * What flagging a problem a known error still lacks (23, the root cause; 24, the workaround): the same rules the move to
 * Known Error meets, so the flag and the status agree. Read by `updateProblemDetails` and the problem form's checkbox.
 */
export function knownErrorFlagMissing(enf: Enforcement, problem: Pick<TicketStateView, 'rootCause' | 'workaround'>): EnforcementMissing[] {
  const out: EnforcementMissing[] = [];
  if (enf['enforcement.problem_root_cause_required'] && !text(problem.rootCause)) out.push({ rule: 'enforcement.problem_root_cause_required', fields: ['rootCause'], labels: enforcementFieldLabels(['rootCause']) });
  if (enf['enforcement.problem_workaround_required'] && !text(problem.workaround)) out.push({ rule: 'enforcement.problem_workaround_required', fields: ['workaround'], labels: enforcementFieldLabels(['workaround']) });
  return out;
}

/** The assessment texts and plans of a change (the detail payload's `change`, the API's `change_details` row). */
export type ChangeApprovalView = Record<'justification' | 'riskAssessment' | 'impactAssessment' | 'implementationPlan' | 'testPlan' | 'backoutPlan' | 'communicationPlan', string | null | undefined>;

/**
 * What a change still lacks before approval is requested or it is put on a CAB agenda, under the two list rules (14, the
 * assessment texts; 15, the plans), in rule order; read by `planApproval`, the CAB's `addItem` and the request dialog.
 */
export function changeApprovalMissing(enf: Enforcement, change: ChangeApprovalView | null | undefined): EnforcementMissing[] {
  const out: EnforcementMissing[] = [];
  const lacking = (fields: readonly string[]) => fields.filter((f) => !text(change?.[f as keyof ChangeApprovalView]));
  const assessment = lacking(enf['enforcement.change_assessment_required']);
  if (assessment.length) out.push({ rule: 'enforcement.change_assessment_required', fields: assessment, labels: enforcementFieldLabels(assessment) });
  const plans = lacking(enf['enforcement.change_plans_required']);
  if (plans.length) out.push({ rule: 'enforcement.change_plans_required', fields: plans, labels: enforcementFieldLabels(plans) });
  return out;
}

// ---------------------------------------------------------------- lifecycle settings (shared types)

/** The six lifecycle keys the API loader and the web parser read. */
export const LIFECYCLE_SETTING_KEYS = {
  transitionRules: 'tickets.transition_rules',
  pendingReasonRequired: 'tickets.pending_reason_required',
  cancelCommentRequired: 'tickets.cancel_comment_required',
  reopenCommentRequired: 'tickets.reopen_comment_required',
  rejectedChange: 'approvals.rejected_change',
  rejectionNoteRequired: 'approvals.rejection_note_required',
} as const;

export interface LifecycleSettings {
  /** Which status moves the menu offers: strict (the shipped matrix), standard (the ServiceNow base), loose (only Closed is final). */
  transitionRules: TransitionProfile;
  /** When putting a ticket on hold needs a written reason: always (shipped), customer (only when the customer is waited on), never. */
  pendingReasonRequired: PendingReasonMode;
  /** Staff must give a reason to cancel a ticket. */
  cancelCommentRequired: boolean;
  /** Staff must give a reason to reopen a resolved, closed or cancelled ticket. */
  reopenCommentRequired: boolean;
  /** What a rejected change becomes: return (back to Draft with the note posted) or rejected (ends as Rejected). */
  rejectedChange: RejectedChangeMode;
  /** Who must give a note when rejecting an approval: all (shipped: staff too), portal (customer approvers), none. */
  rejectionNoteRequired: RejectionNoteMode;
}

/** The shipped values; what a missing row means (a database seeded before the keys existed, or before the first start after an upgrade). */
export const DEFAULT_LIFECYCLE_SETTINGS: LifecycleSettings = {
  transitionRules: 'strict',
  pendingReasonRequired: 'always',
  cancelCommentRequired: true,
  reopenCommentRequired: true,
  rejectedChange: 'return',
  rejectionNoteRequired: 'all',
};

const oneOf = <T extends string>(v: unknown, allowed: readonly T[], def: T): T => (typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : def);

/** The lifecycle settings read over a settings map; an unknown or malformed value falls back to the shipped default, a boolean accepts 'true'. */
export function lifecycleSettingsOf(settings: Record<string, unknown> | undefined | null): LifecycleSettings {
  const get = (k: string) => settings?.[k];
  const d = DEFAULT_LIFECYCLE_SETTINGS;
  return {
    transitionRules: oneOf(get(LIFECYCLE_SETTING_KEYS.transitionRules), TRANSITION_PROFILE_KEYS, d.transitionRules),
    pendingReasonRequired: oneOf(get(LIFECYCLE_SETTING_KEYS.pendingReasonRequired), PENDING_REASON_MODES, d.pendingReasonRequired),
    cancelCommentRequired: asBool(get(LIFECYCLE_SETTING_KEYS.cancelCommentRequired)) ?? d.cancelCommentRequired,
    reopenCommentRequired: asBool(get(LIFECYCLE_SETTING_KEYS.reopenCommentRequired)) ?? d.reopenCommentRequired,
    rejectedChange: oneOf(get(LIFECYCLE_SETTING_KEYS.rejectedChange), REJECTED_CHANGE_MODES, d.rejectedChange),
    rejectionNoteRequired: oneOf(get(LIFECYCLE_SETTING_KEYS.rejectionNoteRequired), REJECTION_NOTE_MODES, d.rejectionNoteRequired),
  };
}
