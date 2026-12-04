/**
 * N17: generic request forms for the service request catalog. The masters carry
 * no forms, so the platform adds a small set of form schemas keyed by the kind
 * of activity (an account creation, a password reset, a review deliverable, a
 * restore, ...) and applies one wherever the activity name says what the request
 * is. Every other item, and any item whose form an administrator empties, shows
 * one required *Details* field on the portal and the staff form, so no request
 * arrives with only a summary (the implicit field lives in
 * `apps/api/src/modules/catalog/service.ts`, not here).
 *
 * The forms are platform content: the generator writes the kind onto each item
 * (`formKind`) and the kinds' fields into `request-items.json` (`forms`), the
 * seed copies the fields onto `catalog_items.form_schema`, and an administrator
 * edits them per item on Administration → Service request catalog afterwards.
 * `report.json` lists the items per kind under `request.formsApplied`.
 *
 * Field shape: `{ key, label, type, required, options?, helpText? }` with the
 * types the catalog service accepts (text, textarea, number, select, date,
 * boolean, email); keys start with a letter. UK spelling in labels.
 */

const text = (key, label, extra = {}) => ({ key, label, type: 'text', required: true, ...extra });
const area = (key, label, extra = {}) => ({ key, label, type: 'textarea', required: true, ...extra });
const select = (key, label, options, extra = {}) => ({ key, label, type: 'select', required: true, options, ...extra });

/** Form kind -> { title, fields }. The title is what the report prints; the fields are what the seed stores. */
export const FORM_KINDS = {
  account_creation: {
    title: 'Account creation',
    fields: [
      text('accountHolder', 'Account holder', { helpText: 'Who the account is for: name and email, or the service that will use it' }),
      select('accessLevel', 'Access level', ['Read-only', 'Operator', 'Administrator']),
      area('justification', 'Business justification'),
    ],
  },
  permission_change: {
    title: 'Permission or account change',
    fields: [
      text('account', 'Account', { helpText: 'The user or service account to change' }),
      area('changeRequested', 'Change requested', { helpText: 'The permissions, roles or settings to add, change or remove' }),
      area('justification', 'Business justification'),
    ],
  },
  password_reset: {
    title: 'Password or credential reset',
    fields: [
      text('account', 'Account', { helpText: 'The user or service account whose credential is reset' }),
      text('contact', 'Contact for the new credential', { helpText: 'Who receives the new credential, and how (phone or email)' }),
    ],
  },
  account_disablement: {
    title: 'Account disablement or removal',
    fields: [
      text('account', 'Account', { helpText: 'The user or service account to disable or remove' }),
      { key: 'effectiveDate', label: 'Effective date', type: 'date', required: false, helpText: 'Leave empty for as soon as possible' },
      area('reason', 'Reason', { helpText: 'Leaver, role change, security event, no longer needed' }),
    ],
  },
  review_report: {
    title: 'Review or report deliverable',
    fields: [
      text('period', 'Period', { helpText: 'The period the review or report covers, for example last quarter or October' }),
      area('scope', 'Scope', { helpText: 'Which systems, sites, accounts or services' }),
      select('deliveryFormat', 'Delivery format', ['PDF document', 'Spreadsheet', 'Portal document', 'Presentation']),
    ],
  },
  capacity: {
    title: 'Capacity assessment',
    fields: [
      area('scope', 'Scope', { helpText: 'The platform, sites or workloads to assess' }),
      select('horizon', 'Planning horizon', ['3 months', '6 months', '12 months', '24 months']),
    ],
  },
  user_creation: {
    title: 'User creation',
    fields: [
      text('fullName', 'Full name'),
      { key: 'email', label: 'Email address', type: 'email', required: true },
      text('roleOrLicence', 'Role or licence', { helpText: 'The role, group membership or licence the user needs' }),
      { key: 'startDate', label: 'Start date', type: 'date', required: true },
    ],
  },
  access_change: {
    title: 'Access grant or revocation',
    fields: [
      text('account', 'Account', { helpText: 'The user or group whose access changes' }),
      text('resource', 'Resource', { helpText: 'The system, share, mailbox, site, subscription or role' }),
      select('duration', 'Duration', ['Permanent', '30 days', '90 days', 'Until a date given in the details']),
    ],
  },
  restore: {
    title: 'Restore',
    fields: [
      area('what', 'What to restore', { helpText: 'Files, folders, mailbox items, a database or a virtual machine' }),
      text('pointInTime', 'Point in time', { helpText: 'The date and time, or the backup, to restore from' }),
      text('target', 'Restore to', { required: false, helpText: 'Original location unless another is named' }),
    ],
  },
};

/** Exact activity names that take a kind although no pattern below names them. */
const BY_NAME = {
  'Create Local Account': 'account_creation',
  'Create Admin Account': 'account_creation',
  'Create MFT Account': 'account_creation',
  'Create IAM User / Role': 'account_creation',
  'User Creation': 'account_creation',
  'Monitoring Access': 'account_creation',
  'Create M365 User': 'user_creation',
  'Create AD Account': 'user_creation',
  'Create SAP User': 'user_creation',
  'Create ITSM User': 'user_creation',
  'Create Portal User': 'user_creation',
  'Add Guest User': 'user_creation',
  'Permission Change': 'permission_change',
  'Modify IAM Permissions': 'permission_change',
  'Modify Azure Permissions': 'permission_change',
  'Modify ITSM Role': 'permission_change',
  'Modify Account': 'permission_change',
  'Modify AD Account': 'permission_change',
  'Modify MFT Account': 'permission_change',
  'Modify M365 User': 'permission_change',
  'Modify SAP User': 'permission_change',
  'Reset Password': 'password_reset',
  'Reset AD Password': 'password_reset',
  'Reset M365 Password': 'password_reset',
  'Reset MFA': 'password_reset',
  'Reset MFT Password': 'password_reset',
  'Reset SAP Password': 'password_reset',
  'Reset IAM Password / MFA': 'password_reset',
  'Reset ITSM Password': 'password_reset',
  'Credential Reset': 'password_reset',
  'Disable Account': 'account_disablement',
  'Delete Account': 'account_disablement',
  'Disable AD Account': 'account_disablement',
  'Disable MFT Account': 'account_disablement',
  'Delete MFT Account': 'account_disablement',
  'Disable M365 User': 'account_disablement',
  'Delete M365 User': 'account_disablement',
  'Disable IAM User': 'account_disablement',
  'Disable ITSM User': 'account_disablement',
  'Lock SAP User': 'account_disablement',
  'Delete SAP User': 'account_disablement',
  'User Revocation': 'account_disablement',
  'Monitoring Access Removal': 'account_disablement',
  'Assign SAP Role': 'access_change',
  'Remove SAP Role': 'access_change',
  'Assign BTP Role Collection': 'access_change',
  'Revoke BTP Role Collection': 'access_change',
  'Activate Firefighter ID': 'access_change',
  'Deactivate Firefighter ID': 'access_change',
  'Guest Access': 'access_change',
  'Test Restore': 'restore',
  'Test Database Restore': 'restore',
  'Space & Cooling Assessment': 'capacity',
  'Monitoring Audit Evidence': 'review_report',
};

/** Name patterns, first match wins; checked after BY_NAME. */
const BY_PATTERN = [
  [/ Account Creation$/, 'account_creation'],
  [/ Permission Change$/, 'permission_change'],
  [/ Password Reset$/, 'password_reset'],
  [/ Account Disablement$/, 'account_disablement'],
  [/Capacity (Assessment|Review|Report)$/, 'capacity'],
  [/^(Grant|Revoke) /, 'access_change'],
  [/^Restore /, 'restore'],
  // Deliverables: anything that ends in Report or Review, except the creation or modification of a report or dashboard definition.
  [/^(?!Create |Modify )(.+ )?(Report|Review)$/, 'review_report'],
];

/** The form kind for an activity name, or null when the item shows the platform's required Details field instead. */
export function formKindFor(activityName) {
  const byName = BY_NAME[activityName];
  if (byName) return byName;
  for (const [re, kind] of BY_PATTERN) if (re.test(activityName)) return kind;
  return null;
}

/** The form schema for an activity name (a copy), or null. */
export function formFor(activityName) {
  const kind = formKindFor(activityName);
  return kind ? FORM_KINDS[kind].fields.map((f) => ({ ...f, ...(f.options ? { options: [...f.options] } : {}) })) : null;
}

/** Kind -> fields, for the data file. */
export const FORMS = Object.fromEntries(Object.entries(FORM_KINDS).map(([kind, def]) => [kind, def.fields]));
