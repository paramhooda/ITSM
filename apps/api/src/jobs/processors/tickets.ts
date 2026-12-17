import { eq, and, lt, inArray, not } from 'drizzle-orm';
import { stateMissing } from '@itsm/shared';
import { withSystem, schema } from '@/db/client';
import { logger } from '@/core/logger';
import { loadEnforcement } from '@/modules/config/enforcement';
import { systemCtx, optionByKey, reloadTicket } from '@/modules/tickets/common';
import { changeStatusCore, loadTicketStateView } from '@/modules/tickets/status';
import { openTasksSql, pirHeldSql, majorReviewHeldSql } from '@/modules/tickets/closable';

/**
 * Auto-closes tickets that have been in a `resolved` status for longer than
 * `tickets.auto_close_days` (closure code `resolved_auto`). Runs as the system
 * actor; each ticket gets its own transaction with activity, audit and the
 * ticket.closed notification. Scheduled from processors/sla.ts (single
 * dispatcher for the sla queue).
 *
 * The job is exempt from the closure code rule alone (it carries its own code)
 * and meets the other per-state rules like a person would: a ticket a person
 * could not close (open tasks, a change without its post-implementation
 * review, a major incident without its post-incident review) is left out of the
 * batch in SQL and counted (`resolved_not_closable`, `resolved_pir_missing` and
 * `resolved_major_review_missing` on Administration → Overview), never thrown at
 * on every run; any other refusal is skipped with one log line.
 */
export async function autoCloseResolved(now = new Date()) {
  const settings = await withSystem(async (tx) => {
    const [row] = await tx.select({ value: schema.systemSettings.value }).from(schema.systemSettings).where(eq(schema.systemSettings.key, 'tickets.auto_close_days')).limit(1);
    return { days: Number(row?.value ?? 5), enforcement: await loadEnforcement(tx) };
  });
  if (!settings.days || settings.days <= 0) return { closed: 0, skipped: 0 };
  const cutoff = new Date(now.getTime() - settings.days * 86_400_000);
  const candidates = await withSystem(async (tx) => {
    const resolvedStatuses = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, 'ticket_status'), eq(schema.configOptions.statusCategory, 'resolved')));
    if (!resolvedStatuses.length) return [];
    const enf = settings.enforcement;
    const pir = pirHeldSql(enf, schema.tickets.id, schema.tickets.type);
    const review = majorReviewHeldSql(enf, schema.tickets.id, schema.tickets.isMajor);
    const held = [enf['enforcement.open_tasks_block_resolve'] ? not(openTasksSql(schema.tickets.id)) : null, pir ? not(pir) : null, review ? not(review) : null].filter((c): c is NonNullable<typeof c> => !!c);
    return tx
      .select({ id: schema.tickets.id })
      .from(schema.tickets)
      // Tickets the rules hold for everyone (open tasks, a change or a major incident without its review) stay out of the batch, so they never
      // fill it and stall the closure of the rest; Administration → Overview counts them. The check below stays as the backstop.
      .where(and(inArray(schema.tickets.statusId, resolvedStatuses.map((s) => s.id)), lt(schema.tickets.resolvedAt, cutoff), ...held))
      .orderBy(schema.tickets.resolvedAt)
      .limit(500);
  });
  let closed = 0;
  let skipped = 0;
  for (const { id } of candidates) {
    try {
      await withSystem(async (tx) => {
        const ctx = systemCtx(tx, 'auto-close');
        const ticket = await reloadTicket(tx, id);
        const current = await tx.select({ statusCategory: schema.configOptions.statusCategory }).from(schema.configOptions).where(eq(schema.configOptions.id, ticket.statusId)).limit(1);
        if (current[0]?.statusCategory !== 'resolved' || !ticket.resolvedAt || ticket.resolvedAt > cutoff) return;
        const closedStatus = await optionByKey(tx, 'ticket_status', 'closed');
        if (!closedStatus) throw new Error('No "closed" status configured');
        const code = await optionByKey(tx, 'closure_code', 'resolved_auto');
        const view = await loadTicketStateView(tx, ticket);
        const missing = stateMissing(settings.enforcement, view, { fromCategory: 'resolved', toCategory: 'closed', toKey: closedStatus.key }, { closureCodeId: code?.id ?? null }, { autoClose: true });
        if (missing.length) {
          logger.info({ ticketId: id, number: ticket.number, rules: missing.map((m) => m.rule), missing: missing.flatMap((m) => m.labels) }, 'auto-close skipped: a person could not close this ticket yet');
          skipped++;
          return;
        }
        await changeStatusCore(ctx, ticket, closedStatus, { closureCodeId: code?.id ?? null, action: 'auto_close', enforcement: settings.enforcement });
        closed++;
      });
    } catch (err) {
      logger.error({ err, ticketId: id }, 'auto-close failed');
    }
  }
  if (closed || skipped) logger.info({ closed, skipped, days: settings.days }, 'auto-closed resolved tickets');
  return { closed, skipped };
}
