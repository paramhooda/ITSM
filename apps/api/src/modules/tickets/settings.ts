import { eq, inArray } from 'drizzle-orm';
import { DEFAULT_LIFECYCLE_SETTINGS, LIFECYCLE_SETTING_KEYS, REQUEST_ROUTING_MODES, lifecycleSettingsOf, type LifecycleSettings, type RequestRouting } from '@itsm/shared';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';

/**
 * The lifecycle rules an administrator may change (the six `tickets.*` and
 * `approvals.*` settings). The types, the keys, the shipped defaults and the
 * tolerant parser live in `@itsm/shared` (`enforcement.ts`) so the API and the web
 * read one copy; the shipped defaults are the strict values (the status matrix,
 * a reason on every hold, a comment to cancel or reopen, a note on every
 * rejection) and an unknown or malformed value falls back to them. `PUT
 * /config/settings` refuses a value outside the kind (`validateEnforcementSetting`),
 * so the fallback only matters before the first start after an upgrade. This
 * file imports nothing from the ticket services: `status.ts`, `service.ts`,
 * `approvals.ts`, the CAB and the assistant's tools all read it.
 */

export { DEFAULT_LIFECYCLE_SETTINGS, LIFECYCLE_SETTING_KEYS, lifecycleSettingsOf, type LifecycleSettings };

/** The six lifecycle settings with their defaults (one select; an unset or malformed value falls back). */
export async function loadLifecycleSettings(tx: Tx): Promise<LifecycleSettings> {
  const rows = await tx.select({ key: schema.systemSettings.key, value: schema.systemSettings.value }).from(schema.systemSettings).where(inArray(schema.systemSettings.key, Object.values(LIFECYCLE_SETTING_KEYS)));
  return lifecycleSettingsOf(Object.fromEntries(rows.map((r) => [r.key, r.value])));
}

/** Whether a wait on `waitingOn` needs a written reason under the setting (a customer wait: the reason is the message the customer reads). */
export function reasonRequired(settings: Pick<LifecycleSettings, 'pendingReasonRequired'>, waitingOn: string | null | undefined): boolean {
  switch (settings.pendingReasonRequired) {
    case 'always':
      return true;
    case 'never':
      return false;
    default:
      return waitingOn === 'customer';
  }
}

/** Whether this decider must give a note to reject (the portal: the note is the reply the requester reads; `all` holds staff to it too). */
export function rejectionNoteRequired(settings: Pick<LifecycleSettings, 'rejectionNoteRequired'>, customerUser: boolean): boolean {
  switch (settings.rejectionNoteRequired) {
    case 'none':
      return false;
    case 'all':
      return true;
    default:
      return customerUser;
  }
}

/** The two ways a request raised from a catalog item is routed (`tickets.request_routing`); the list lives in the shared package so the Settings page offers the same choices. */
export { REQUEST_ROUTING_MODES, type RequestRouting } from '@itsm/shared';
export const REQUEST_ROUTING_KEY = 'tickets.request_routing';

/** `item_team_first` (the default): the item's fulfilment team before the assignment rules; `rules_first`: the rules first, the item's team when none matches. */
export async function loadRequestRouting(tx: Tx): Promise<RequestRouting> {
  const [row] = await tx.select({ value: schema.systemSettings.value }).from(schema.systemSettings).where(eq(schema.systemSettings.key, REQUEST_ROUTING_KEY)).limit(1);
  const v = row?.value;
  return typeof v === 'string' && (REQUEST_ROUTING_MODES as readonly string[]).includes(v) ? (v as RequestRouting) : 'item_team_first';
}
