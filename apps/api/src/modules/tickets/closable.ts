import { sql, type AnyColumn } from 'drizzle-orm';
import type { Enforcement } from '@itsm/shared';

/**
 * The SQL twins of the three rules that hold a resolved ticket out of Closed for everyone, automatic closure included
 * (`enforcement.open_tasks_block_resolve`, `enforcement.change_pir_required`, `enforcement.major_review_before_close`): the
 * job leaves such tickets out of its batch, Administration → Overview counts them and the ticket list filters on the same
 * conditions (`openTasks`, `pirMissing`, `majorReviewMissing`).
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

/** A major incident (the flag is on) whose post-incident review is not complete (`major_incidents.status <> 'review_done'`). */
export const majorReviewMissingSql = (ticketId: AnyColumn, isMajor: AnyColumn) =>
  sql`(${isMajor} = true AND NOT EXISTS (SELECT 1 FROM major_incidents mi WHERE mi.ticket_id = ${ticketId} AND mi.status = 'review_done'))`;
/** The review rule as SQL; null while it is relaxed. */
export const majorReviewHeldSql = (enf: Enforcement, ticketId: AnyColumn, isMajor: AnyColumn) => (enf['enforcement.major_review_before_close'] ? majorReviewMissingSql(ticketId, isMajor) : null);
