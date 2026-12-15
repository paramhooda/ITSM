import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { withSystem, closeDb, schema, type Tx } from '../src/db/client';
import { runAs, type Ctx } from '../src/core/context';
import { loadPrincipal, type Principal } from '../src/core/principal';
import { createTicket } from '../src/modules/tickets/service';
import { timeline } from '../src/modules/tickets/activity';
import { slaSummary, calendarOf, loadFulfilmentClass, fulfilmentMinutes } from '../src/modules/sla/engine';
import * as policies from '../src/modules/sla/policies';
import { slaTick } from '../src/jobs/processors/sla';
import { addWorkingMinutes, workingMinutesBetween, isWorkingTime, workingDayMinutes, formatTarget } from '../src/lib/calendar';
import { relaxCreationRules } from './_settings';

// The creation rules (Administration → Settings → Enforcement) are relaxed for this file alone: it builds bare tickets to test something else; tickets.test.ts and enforcement-registry.test.ts test the rules.
// The restore hook sits at the end of the file so it runs before the file's own afterAll closes the pool (after hooks run in reverse order).
let restoreCreationRules: () => Promise<void> = async () => undefined;
beforeAll(async () => {
  restoreCreationRules = await relaxCreationRules();
});


/**
 * The request fulfilment class as the resolution clock (plan section 3.2): a
 * request raised from a catalog item carrying F1 to F4 takes the class as its
 * resolution target inside the customer's policy, inheriting the 24x7 flag of the
 * policy's request resolution row and the working day of the calendar that flag
 * resolves to. Standard 9x5 with a business support calendar: F2 = 2 × 540 =
 * 1,080 working minutes; Silver 24x7 with the same support calendar: 2 × 1,440 =
 * 2,880 elapsed minutes; Extended Hours: 2 × 720 = 1,440; F1 = 240 anywhere; no
 * class: the policy's row. The preview reads the class too, and the processor's
 * warning follows the threshold of a five-business-day target.
 * Run with the dev environment sourced: npx vitest run test/sla-fulfilment.test.ts
 */

const S = Math.random().toString(36).slice(2, 8);
const ids = { customer: '', site: '', service: '', contract: '', admin: '', p3: '', workplace: '', standard: '', silver: '', calBusiness: '', calExtended: '', f1: '', f2: '', f3: '', itemF1: '', itemF2: '', itemF3: '', itemPlain: '' };
let admin: Principal;
const tickets: string[] = [];
const items: string[] = [];
const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, { requestId: `test-fulfilment-${S}` }, fn);

async function optionId(tx: Tx, type: string, key: string) {
  const [row] = await tx.select({ id: schema.configOptions.id }).from(schema.configOptions).where(and(eq(schema.configOptions.type, type), eq(schema.configOptions.key, key))).limit(1);
  if (!row) throw new Error(`option ${type}:${key} missing (seed not applied?)`);
  return row.id;
}
async function policyId(tx: Tx, key: string) {
  const [row] = await tx.select({ id: schema.slaPolicies.id }).from(schema.slaPolicies).where(eq(schema.slaPolicies.key, key)).limit(1);
  if (!row) throw new Error(`policy ${key} missing (seed not applied?)`);
  return row.id;
}
async function calendarId(tx: Tx, key: string) {
  const [row] = await tx.select({ id: schema.businessCalendars.id }).from(schema.businessCalendars).where(eq(schema.businessCalendars.key, key)).limit(1);
  if (!row) throw new Error(`calendar ${key} missing (seed not applied?)`);
  return row.id;
}
const setContract = (patch: Partial<typeof schema.contracts.$inferInsert>) => withSystem((tx) => tx.update(schema.contracts).set(patch).where(eq(schema.contracts.id, ids.contract)));
const rowsOf = (ticketId: string) => withSystem((tx) => tx.select().from(schema.ticketSlas).where(eq(schema.ticketSlas.ticketId, ticketId)));
const eventsOf = (slaId: string) => withSystem((tx) => tx.select().from(schema.ticketSlaEvents).where(eq(schema.ticketSlaEvents.ticketSlaId, slaId)));

async function request(itemId: string, title: string) {
  const t = await asAdmin((ctx) => createTicket(ctx, { type: 'request', customerId: ids.customer, siteId: ids.site, serviceId: ids.service, catalogItemId: itemId, title: `${title} ${S}`, description: 'fulfilment class test', formData: { details: 'fulfilment class test' } }));
  tickets.push(t.id);
  return t;
}

beforeAll(async () => {
  await withSystem(async (tx) => {
    const [adminUser] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@msp.local')).limit(1);
    if (!adminUser) throw new Error('admin user missing (seed not applied?)');
    ids.admin = adminUser.id;
    ids.p3 = await optionId(tx, 'ticket_priority', 'p3');
    ids.workplace = await optionId(tx, 'ticket_category', 'end_user_computing__workplace');
    ids.f1 = await optionId(tx, 'fulfilment_class', 'f1');
    ids.f2 = await optionId(tx, 'fulfilment_class', 'f2');
    ids.f3 = await optionId(tx, 'fulfilment_class', 'f3');
    ids.standard = await policyId(tx, 'standard_9x5');
    ids.silver = await policyId(tx, 'silver_24x7');
    ids.calBusiness = await calendarId(tx, 'cal_business_9x5');
    ids.calExtended = await calendarId(tx, 'cal_extended');
    const [customer] = await tx.insert(schema.customers).values({ code: `FC${S}`.toUpperCase(), name: `Fulfilment Customer ${S}`, timezone: 'Asia/Kolkata' }).returning();
    ids.customer = customer.id;
    const [site] = await tx.insert(schema.sites).values({ customerId: customer.id, code: 'HQ', name: 'HQ', isPrimary: true }).returning();
    ids.site = site.id;
    const [service] = await tx.insert(schema.services).values({ key: `fc_svc_${S}`, name: `Fulfilment Service ${S}`, domain: 'service_desk' }).returning();
    ids.service = service.id;
    const d = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const [contract] = await tx.insert(schema.contracts).values({ customerId: customer.id, number: `FC-${S}`, name: `Fulfilment contract ${S}`, status: 'active', startDate: d(-10), endDate: d(355), slaPolicyId: ids.standard, supportHoursCalendarId: ids.calBusiness }).returning();
    ids.contract = contract.id;
    await tx.insert(schema.contractServices).values({ contractId: contract.id, customerId: customer.id, serviceId: service.id });
    // Catalog items with a class: inserted directly (the catalog API gains the field in the catalog stage); `metadata.system` is absent so they read as an administrator's own.
    const item = async (key: string, name: string, fulfilmentClassId: string | null) => {
      const [row] = await tx.insert(schema.catalogItems).values({ key: `${key}_${S}`, name, ticketCategoryId: ids.workplace, defaultPriorityId: ids.p3, fulfilmentClassId, formSchema: [] }).returning({ id: schema.catalogItems.id });
      items.push(row.id);
      return row.id;
    };
    ids.itemF1 = await item('ful_f1', 'Password reset (F1)', ids.f1);
    ids.itemF2 = await item('ful_f2', 'Mailbox permission (F2)', ids.f2);
    ids.itemF3 = await item('ful_f3', 'New distribution list (F3)', ids.f3);
    ids.itemPlain = await item('ful_plain', 'No class', null);
  });
  const p = await loadPrincipal(ids.admin);
  if (!p) throw new Error('could not load admin principal');
  admin = p;
});

afterAll(async () => {
  await withSystem(async (tx) => {
    if (tickets.length) await tx.delete(schema.tickets).where(inArray(schema.tickets.id, tickets));
    if (tickets.length) await tx.delete(schema.ticketSlas).where(inArray(schema.ticketSlas.ticketId, tickets));
    if (items.length) await tx.delete(schema.catalogItems).where(inArray(schema.catalogItems.id, items));
    if (ids.customer) await tx.delete(schema.customers).where(eq(schema.customers.id, ids.customer));
    if (ids.service) await tx.delete(schema.services).where(eq(schema.services.id, ids.service));
  });
  await closeDb();
});

describe('the fulfilment class as the request resolution clock', () => {
  it('reads the class from the catalog item: hours and days from metadata, minutes per day length', async () => {
    const f2 = await withSystem((tx) => loadFulfilmentClass(tx, ids.itemF2));
    expect(f2).toMatchObject({ key: 'f2', hours: 0, days: 2, agreedDate: false });
    expect(fulfilmentMinutes(f2!, 540)).toBe(1080);
    expect(fulfilmentMinutes(f2!, 1440)).toBe(2880);
    expect(fulfilmentMinutes(f2!, 720)).toBe(1440);
    const f1 = await withSystem((tx) => loadFulfilmentClass(tx, ids.itemF1));
    expect(fulfilmentMinutes(f1!, 540)).toBe(240);
    expect(fulfilmentMinutes(f1!, 1440)).toBe(240);
    expect(await withSystem((tx) => loadFulfilmentClass(tx, ids.itemPlain))).toBeNull();
  });

  it('Standard 9x5 with a business support calendar: an F2 request resolves in 1,080 working minutes, due on the right business day; response stays with the policy', async () => {
    const t = await request(ids.itemF2, 'Mailbox permission');
    const slas = await withSystem((tx) => slaSummary(tx, t.id));
    expect(slas.map((s) => s.metric).sort()).toEqual(['resolution', 'response']);
    const resolution = slas.find((s) => s.metric === 'resolution')!;
    expect(resolution.targetMinutes).toBe(1080);
    expect(resolution.calendarTime).toBe(false);
    expect(resolution.warnPct).toBe(75);
    const [row] = (await rowsOf(t.id)).filter((r) => r.metric === 'resolution');
    const cal = calendarOf(row!);
    expect(cal.is24x7).toBe(false);
    expect(workingDayMinutes(cal)).toBe(540);
    // Two working days of the snapshot calendar from the ticket's creation, nights, weekends and holidays skipped.
    expect(resolution.dueAt.getTime()).toBe(addWorkingMinutes(t.createdAt, 1080, cal).getTime());
    expect(workingMinutesBetween(t.createdAt, resolution.dueAt, cal)).toBe(1080);
    const response = slas.find((s) => s.metric === 'response')!;
    expect(response.targetMinutes).toBe(60);
    expect(response.calendarTime).toBe(false);
    // The event says where the target came from.
    const events = await eventsOf(row!.id);
    expect(events.find((e) => e.eventType === 'started')?.details).toMatchObject({ source: 'fulfilment_class', classKey: 'f2', dayMinutes: 540, targetMinutes: 1080 });
    const responseRow = (await rowsOf(t.id)).find((r) => r.metric === 'response')!;
    expect((await eventsOf(responseRow.id)).find((e) => e.eventType === 'started')?.details).toMatchObject({ source: 'contract' });
    // The timeline prints the targets in the units of the calendar: a business hour and two business days.
    const tl = await asAdmin((ctx) => timeline(ctx, t.id));
    const applied = tl.items.find((i) => i.kind === 'activity' && i.type === 'sla' && /SLA applied/.test(i.summary ?? ''));
    expect(applied?.summary).toBe('SLA applied (Standard 9x5): Respond 1 bh, Resolve 2 bd');
    expect(t.dueAt?.getTime()).toBe(resolution.dueAt.getTime());
  });

  it('Silver 24x7 with the same business support calendar: the same F2 item resolves in 2,880 elapsed minutes on calendar time', async () => {
    await setContract({ slaPolicyId: ids.silver });
    try {
      const t = await request(ids.itemF2, 'Mailbox permission (silver)');
      const slas = await withSystem((tx) => slaSummary(tx, t.id));
      const resolution = slas.find((s) => s.metric === 'resolution')!;
      expect(resolution.targetMinutes).toBe(2880);
      expect(resolution.calendarTime).toBe(true);
      expect(resolution.dueAt.getTime()).toBe(t.createdAt.getTime() + 2880 * 60_000);
      const response = slas.find((s) => s.metric === 'response')!;
      expect(response).toMatchObject({ targetMinutes: 240, calendarTime: true });
      const [row] = (await rowsOf(t.id)).filter((r) => r.metric === 'resolution');
      expect((await eventsOf(row!.id)).find((e) => e.eventType === 'started')?.details).toMatchObject({ source: 'fulfilment_class', classKey: 'f2', dayMinutes: 1440 });
      const tl = await asAdmin((ctx) => timeline(ctx, t.id));
      expect(tl.items.find((i) => i.kind === 'activity' && i.type === 'sla' && /SLA applied/.test(i.summary ?? ''))?.summary).toBe('SLA applied (Silver 24x7): Respond 4h, Resolve 2 days');
    } finally {
      await setContract({ slaPolicyId: ids.standard });
    }
  });

  it('Standard 9x5 with the Extended Hours contract calendar: F2 is 2 × 720 = 1,440 working minutes', async () => {
    await setContract({ supportHoursCalendarId: ids.calExtended });
    try {
      const t = await request(ids.itemF2, 'Mailbox permission (extended)');
      const resolution = (await withSystem((tx) => slaSummary(tx, t.id))).find((s) => s.metric === 'resolution')!;
      expect(resolution.targetMinutes).toBe(1440);
      expect(resolution.calendarTime).toBe(false);
      const [row] = (await rowsOf(t.id)).filter((r) => r.metric === 'resolution');
      expect(workingDayMinutes(calendarOf(row!))).toBe(720);
      expect((await eventsOf(row!.id)).find((e) => e.eventType === 'started')?.details).toMatchObject({ dayMinutes: 720 });
    } finally {
      await setContract({ supportHoursCalendarId: ids.calBusiness });
    }
  });

  it('F1 is four hours on any calendar; an item without a class takes the policy row (Standard 9x5: 5 business days)', async () => {
    const f1 = await request(ids.itemF1, 'Password reset');
    const f1Resolution = (await withSystem((tx) => slaSummary(tx, f1.id))).find((s) => s.metric === 'resolution')!;
    expect(f1Resolution.targetMinutes).toBe(240);
    expect(f1Resolution.calendarTime).toBe(false);
    const plain = await request(ids.itemPlain, 'No class');
    const plainResolution = (await withSystem((tx) => slaSummary(tx, plain.id))).find((s) => s.metric === 'resolution')!;
    expect(plainResolution.targetMinutes).toBe(2700);
    const [row] = (await rowsOf(plain.id)).filter((r) => r.metric === 'resolution');
    expect((await eventsOf(row!.id)).find((e) => e.eventType === 'started')?.details).toMatchObject({ source: 'contract' });
  });

  it('preview with catalogItemId applies the class the way the engine does, on the policy calendar, and labels the figures', async () => {
    const start = '2026-10-01T05:00:00.000Z'; // Thursday 10:30 IST, a working instant
    const onStandard = await asAdmin((ctx) => policies.preview(ctx, { policyId: ids.standard, ticketType: 'request', priorityId: ids.p3, start, catalogItemId: ids.itemF2 }));
    const res = onStandard.metrics.find((m) => m.metric === 'resolution')!;
    expect(res).toMatchObject({ minutes: 1080, label: '2 bd', dayMinutes: 540, source: 'fulfilment_class', calendarTime: false, fulfilment: { classKey: 'f2', dayMinutes: 540, agreedDate: false } });
    expect(onStandard.metrics.find((m) => m.metric === 'response')).toMatchObject({ minutes: 60, label: '1 bh', source: 'policy' });
    expect(onStandard.calendar.dayMinutes).toBe(540);
    // 1,080 working minutes from Thursday 10:30: Thu 7.5 h, Fri 2 Oct is a holiday, Mon 9 h, Tue 1.5 h -> Tuesday 6 Oct 10:30 IST.
    expect(res.dueAt).toBe('2026-10-06T05:00:00.000Z');
    const onSilver = await asAdmin((ctx) => policies.preview(ctx, { policyId: ids.silver, ticketType: 'request', priorityId: ids.p3, start, catalogItemId: ids.itemF2 }));
    expect(onSilver.metrics.find((m) => m.metric === 'resolution')).toMatchObject({ minutes: 2880, label: '2 days', dayMinutes: 1440, calendarTime: true, source: 'fulfilment_class' });
    expect(onSilver.metrics.find((m) => m.metric === 'resolution')?.dueAt).toBe('2026-10-03T05:00:00.000Z');
    // Without an item, or with an item carrying no class, the policy's own request row.
    const plain = await asAdmin((ctx) => policies.preview(ctx, { policyId: ids.standard, ticketType: 'request', priorityId: ids.p3, start, catalogItemId: ids.itemPlain }));
    expect(plain.metrics.find((m) => m.metric === 'resolution')).toMatchObject({ minutes: 2700, label: '5 bd', source: 'policy' });
    const none = await asAdmin((ctx) => policies.preview(ctx, { policyId: ids.standard, ticketType: 'request', priorityId: ids.p3, start }));
    expect(none.metrics.find((m) => m.metric === 'resolution')?.minutes).toBe(2700);
    // The class never touches an incident.
    const incident = await asAdmin((ctx) => policies.preview(ctx, { policyId: ids.standard, ticketType: 'incident', priorityId: ids.p3, start, catalogItemId: ids.itemF2 }));
    expect(incident.metrics.find((m) => m.metric === 'resolution')).toMatchObject({ minutes: 2700, source: 'policy' });
  });

  it('the processor warns a five-business-day F3 clock at 75 % of its working minutes, not two days before due', async () => {
    const t = await request(ids.itemF3, 'New distribution list');
    const [row] = (await rowsOf(t.id)).filter((r) => r.metric === 'resolution');
    expect(row!.targetMinutes).toBe(2700);
    const cal = calendarOf(row!);
    // The tick runs at the most recent working instant from which the clock's remaining quarter ends within two days (never in the future,
    // so nothing else on the database is judged earlier than the real sweep would judge it).
    const consumed = Math.round(2700 * 0.76);
    const remaining = 2700 - consumed;
    let tickNow = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    for (let i = 0; i < 10 * 24 * 4; i++) {
      if (isWorkingTime(tickNow, cal) && addWorkingMinutes(tickNow, remaining, cal).getTime() - tickNow.getTime() <= 48 * 3_600_000) break;
      tickNow = new Date(tickNow.getTime() - 15 * 60_000);
    }
    expect(isWorkingTime(tickNow, cal)).toBe(true);
    let startedAt = tickNow;
    for (let i = 0; i < 30 * 24 * 4 && workingMinutesBetween(startedAt, tickNow, cal) < consumed; i++) startedAt = new Date(startedAt.getTime() - 15 * 60_000);
    const dueAt = addWorkingMinutes(startedAt, 2700, cal);
    const pct = (workingMinutesBetween(startedAt, tickNow, cal) / 2700) * 100;
    expect(pct).toBeGreaterThanOrEqual(75);
    expect(pct).toBeLessThan(80);
    await withSystem((tx) => tx.update(schema.ticketSlas).set({ startedAt, dueAt, state: 'running', warnedAt: null }).where(eq(schema.ticketSlas.id, row!.id)));
    await withSystem((tx) => tx.update(schema.tickets).set({ createdAt: startedAt }).where(eq(schema.tickets.id, t.id)));
    const result = await slaTick(tickNow);
    expect(result.warned).toBeGreaterThanOrEqual(1);
    const [after] = await withSystem((tx) => tx.select().from(schema.ticketSlas).where(eq(schema.ticketSlas.id, row!.id)));
    expect(after!.warnedAt).not.toBeNull();
    expect(after!.state).toBe('running');
    const warning = (await eventsOf(row!.id)).find((e) => e.eventType === 'warning');
    expect(warning).toBeTruthy();
    expect((warning!.details as { pct: number }).pct).toBeGreaterThanOrEqual(75);
    expect(formatTarget(after!.targetMinutes, workingDayMinutes(cal), after!.calendarTime)).toBe('5 bd');
  });
});

afterAll(() => restoreCreationRules());
