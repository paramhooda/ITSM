/**
 * N17: generic request forms keyed by the repeated activity names of the
 * service request catalog (`Admin Account Creation`, `Compliance Report`,
 * `Create M365 User`, ...). The masters carry no forms; these are platform
 * content applied when the request catalog items load (commit 4) and
 * recorded in report.json under `formsApplied`.
 *
 * Commit 1 ships the module as a stub so the generator's structure is final:
 * `formFor(activityName)` returns the form schema for a name or null, and
 * `FORMS` is the table the report renders. Commit 4 fills the table.
 */

/** Activity name (after N5) -> form schema ([{ key, label, type, required, options?, helpText? }]). Empty until commit 4. */
export const FORMS = {};

/** The form for an activity name, or null when the item shows the platform's required Details field instead. */
export function formFor(activityName) {
  return FORMS[activityName] ?? null;
}
