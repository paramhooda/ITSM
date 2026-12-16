import { sql, type AnyColumn } from 'drizzle-orm';
import type { Enforcement } from '@itsm/shared';

/**
 * The SQL twins of the two rules that hold a resolved ticket out of Closed for everyone, automatic closure included
 * (`enforcement.open_tasks_block_resolve`, `enforcement.change_pir_required`): the job leaves such tickets out of its
 * batch, Administration → Overview counts them and the ticket list filters on the same conditions (`openTasks`, `pirMissing`).
 */
export const openTasksSql = (ticketId: AnyColumn) => sql`EXISTS (SELECT 1 FROM ticket_tasks k WHERE k.ticket_id = ${ticketId} AND k.status IN ('open', 'in_progress'))`;
/** A change (not standard, not from a template) whose post-implementation review lacks its outcome or its notes. */
export const pirMissingSql = (ticketId: AnyColumn, type: AnyColumn) =>
  sql`(${type} = 'change' AND NOT EXISTS (SELECT 1 FROM change_details cd WHERE cd.ticket_id = ${ticketId} AND (cd.change_type = 'standard' OR cd.template_id IS NOT NULL OR (btrim(coalesce(cd.pir_outcome, '')) <> '' AND btrim(coalesce(cd.pir_notes, '')) <> ''))))`;
/** The review rule as SQL under its current value (`high_risk` holds high-risk changes alone); null while it is relaxed to `none`. */
export function pirHeldSql(enf: Enforcement, ticketId: AnyColumn, type: AnyColumn) {
  const v = enf['enforcement.change_pir_required'];
  if (v === 'none') return null;
  const base = pirMissingSql(ticketId, type);
  return v === 'high_risk' ? sql`(${base} AND EXISTS (SELECT 1 FROM change_details cr WHERE cr.ticket_id = ${ticketId} AND cr.risk_level = 'high'))` : base;
}
