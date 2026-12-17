import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { withSystem, closeDb, schema, type Tx } from '../src/db/client';
import { runAs, type Ctx } from '../src/core/context';
import { loadPrincipal, invalidatePrincipal, type Principal } from '../src/core/principal';
import { ValidationError } from '../src/core/errors';
import * as catalog from '../src/modules/catalog/service';
import * as portal from '../src/modules/portal/service';
import * as config from '../src/modules/config/service';
import { createTicket, getTicket } from '../src/modules/tickets/service';
import { relaxCreationRules, relaxConfigRules } from './_settings';

// The creation rules (Administration → Settings → Enforcement) are relaxed for this file alone: it builds bare tickets to test something else; tickets.test.ts and enforcement-registry.test.ts test the rules.
// The restore hook sits at the end of the file so it runs before the file's own afterAll closes the pool (after hooks run in reverse order).
let restoreCreationRules: () => Promise<void> = async () => undefined;
// The configuration completeness rules (commit 6) are relaxed for this file alone: it builds bare services, items, configuration items or teams to test something else; the per-module tests and enforcement-registry.test.ts test the rules.
let restoreConfigRules: () => Promise<void> = async () => undefined;
beforeAll(async () => {
  restoreCreationRules = await relaxCreationRules();
  restoreConfigRules = await relaxConfigRules();
});


/**
 * The fulfilment class on the catalog API and in the projections the web reads
 * (plan section 3.2, commit 2): `fulfilmentClassId` validated against the
 * `fulfilment_class` option type and labelled in list and detail; `metadata`
 * accepted as a small record whose `system` flag belongs to the seed and never
 * to a client; the portal catalog's target for the viewer's organisation (1,080
 * working minutes on Standard 9x5 with a business support calendar, 2,880
 * elapsed on Silver 24x7); the request ticket's `fulfilment` block (staff and
 * portal); the calendar day lengths the drawer converts "2bd" with.
 * Run with the dev environment sourced: npx vitest run test/catalog-fulfilment.test.ts
 */

const S = Math.random().toString(36).slice(2, 8);
const ids = { customer: '', site: '', service: '', contract: '', admin: '', portalUser: '', p3: '', workplace: '', standard: '', silver: '', calBusiness: '', f2: '', f4: '' };
let admin: Principal;
let portalUser: Principal;
const items: string[] = [];
const tickets: string[] = [];
const asAdmin = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(admin, { requestId: `test-catalog-fulfilment-${S}` }, fn);
const asPortal = <T>(fn: (ctx: Ctx) => Promise<T>) => runAs(portalUser, { requestId: `test-catalog-fulfilment-portal-${S}` }, fn);
/** The staff projection carries `metadata`; the customer projection does not, so the union type hides it and the test reads it through this. */
const metaOf = (row: unknown) => (row as { metadata?: Record<string, unknown> }).metadata;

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
const setContract = (patch: Partial<typeof schema.contracts.$inferInsert>) => withSystem((tx) => tx.update(schema.contracts).set(patch).where(eq(schema.contracts.id, ids.contract)));

beforeAll(async () => {
  await withSystem(async (tx) => {
    const [adminUser] = await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@msp.local')).limit(1);
    if (!adminUser) throw new Error('admin user missing (seed not applied?)');
    ids.admin = adminUser.id;
    ids.p3 = await optionId(tx, 'ticket_priority', 'p3');
    ids.workplace = await optionId(tx, 'ticket_category', 'end_user_computing__workplace');
    ids.f2 = await optionId(tx, 'fulfilment_class', 'f2');
    ids.f4 = await optionId(tx, 'fulfilment_class', 'f4');
    ids.standard = await policyId(tx, 'standard_9x5');
    ids.silver = await policyId(tx, 'silver_24x7');
    const [cal] = await tx.select({ id: schema.businessCalendars.id }).from(schema.businessCalendars).where(eq(schema.businessCalendars.key, 'cal_business_9x5')).limit(1);
    ids.calBusiness = cal!.id;
    const [customer] = await tx.insert(schema.customers).values({ code: `CF${S}`.toUpperCase(), name: `Catalog Fulfilment ${S}`, timezone: 'Asia/Kolkata' }).returning();
    ids.customer = customer.id;
    const [site] = await tx.insert(schema.sites).values({ customerId: customer.id, code: 'HQ', name: 'HQ', isPrimary: true }).returning();
    ids.site = site.id;
    const [service] = await tx.insert(schema.services).values({ key: `cf_svc_${S}`, name: `Catalog Fulfilment Service ${S}`, domain: 'service_desk' }).returning();
    ids.service = service.id;
    const d = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const [contract] = await tx.insert(schema.contracts).values({ customerId: customer.id, number: `CF-${S}`, name: `Catalog fulfilment contract ${S}`, status: 'active', startDate: d(-10), endDate: d(355), slaPolicyId: ids.standard, supportHoursCalendarId: ids.calBusiness }).returning();
    ids.contract = contract.id;
    await tx.insert(schema.contractServices).values({ contractId: contract.id, customerId: customer.id, serviceId: service.id });
    const [role] = await tx.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.key, 'customer_user')).limit(1);
    const [user] = await tx.insert(schema.users).values({ email: `cf-portal-${S}@example.test`, name: 'Portal Requester', userType: 'customer', customerId: customer.id, status: 'active' }).returning();
    await tx.insert(schema.userRoles).values({ userId: user.id, roleId: role!.id, customerId: customer.id });
    invalidatePrincipal(user.id);
    ids.portalUser = user.id;
  });
  admin = (await loadPrincipal(ids.admin))!;
  portalUser = (await loadPrincipal(ids.portalUser))!;
  expect(portalUser.userType).toBe('customer');
});

afterAll(async () => {
  await withSystem(async (tx) => {
    if (tickets.length) await tx.delete(schema.tickets).where(inArray(schema.tickets.id, tickets));
    if (items.length) await tx.delete(schema.catalogItems).where(inArray(schema.catalogItems.id, items));
    if (ids.portalUser) await tx.delete(schema.users).where(eq(schema.users.id, ids.portalUser));
    if (ids.customer) await tx.delete(schema.customers).where(eq(schema.customers.id, ids.customer));
    if (ids.service) await tx.delete(schema.services).where(eq(schema.services.id, ids.service));
  });
  await closeDb();
});

describe('the fulfilment class on the catalog API', () => {
  it('stores and labels the class; rejects an option of another type', async () => {
    const item = await asAdmin((ctx) => catalog.createItem(ctx, { key: `cf_f2_${S}`, name: `Mailbox permission ${S}`, ticketCategoryId: ids.workplace, defaultPriorityId: ids.p3, fulfilmentClassId: ids.f2 }));
    items.push(item.id);
    expect(item.fulfilmentClassId).toBe(ids.f2);
    expect(item.fulfilmentClassLabel).toBe('F2 · 2 business days');
    const listed = (await asAdmin((ctx) => catalog.listItems(ctx))).items.find((i) => i.id === item.id)!;
    expect(listed.fulfilmentClassLabel).toBe('F2 · 2 business days');
    await expect(asAdmin((ctx) => catalog.createItem(ctx, { key: `cf_bad_${S}`, name: 'Bad class', fulfilmentClassId: ids.p3 }))).rejects.toBeInstanceOf(ValidationError);
    await expect(asAdmin((ctx) => catalog.updateItem(ctx, item.id, { fulfilmentClassId: ids.workplace }))).rejects.toBeInstanceOf(ValidationError);
    // Cleared: the policy's own request row applies again.
    const cleared = await asAdmin((ctx) => catalog.updateItem(ctx, item.id, { fulfilmentClassId: null }));
    expect(cleared.fulfilmentClassId).toBeNull();
    expect(cleared.fulfilmentClassLabel).toBeNull();
    await asAdmin((ctx) => catalog.updateItem(ctx, item.id, { fulfilmentClassId: ids.f2 }));
  });

  it('accepts metadata up to 4 KB and keeps `system` the seed\'s: never set by a client, never cleared by one', async () => {
    const own = await asAdmin((ctx) => catalog.createItem(ctx, { key: `cf_meta_${S}`, name: `Own item ${S}`, metadata: { sourceId: 'X-0001', system: true } }));
    items.push(own.id);
    expect(metaOf(own)).toEqual({ sourceId: 'X-0001' });
    const patched = await asAdmin((ctx) => catalog.updateItem(ctx, own.id, { metadata: { note: 'moved to the SOC', system: true } }));
    expect(metaOf(patched)).toEqual({ note: 'moved to the SOC' });
    // A loaded default (the seed writes `system: true`) keeps the lock through an administrator's metadata edit.
    await withSystem((tx) => tx.update(schema.catalogItems).set({ metadata: { system: true, sourceId: 'N-0001', assignmentGroup: 'Network Operations Team' } }).where(eq(schema.catalogItems.id, own.id)));
    const kept = await asAdmin((ctx) => catalog.updateItem(ctx, own.id, { metadata: { sourceId: 'N-0001', assignmentGroup: 'Wireless Team' } }));
    expect(metaOf(kept)).toEqual({ system: true, sourceId: 'N-0001', assignmentGroup: 'Wireless Team' });
    // Untouched when the patch does not mention it.
    const renamed = await asAdmin((ctx) => catalog.updateItem(ctx, own.id, { name: `Own item renamed ${S}` }));
    expect(metaOf(renamed)).toEqual({ system: true, sourceId: 'N-0001', assignmentGroup: 'Wireless Team' });
    await expect(asAdmin((ctx) => catalog.updateItem(ctx, own.id, { metadata: { blob: 'x'.repeat(catalog.METADATA_MAX_BYTES) } }))).rejects.toBeInstanceOf(ValidationError);
    expect(catalog.mergeMetadata(undefined, { system: true })).toBeUndefined();
    expect(catalog.mergeMetadata({}, null)).toEqual({});
  });

  it('a customer user reads the class label but neither the provenance notes nor the fulfilment instructions', async () => {
    const [f2] = (await asPortal((ctx) => catalog.listItems(ctx))).items.filter((i) => i.key === `cf_f2_${S}`);
    expect(f2).toBeTruthy();
    expect((f2 as { fulfilmentClassLabel?: string }).fulfilmentClassLabel).toBe('F2 · 2 business days');
    expect('metadata' in f2!).toBe(false);
    expect('fulfilmentInstructions' in f2!).toBe(false);
    const one = await asPortal((ctx) => catalog.getItem(ctx, f2!.id));
    expect('metadata' in one).toBe(false);
  });

  it('the portal catalog prints the target a request would start for the organisation: 2 bd on Standard 9x5, 2 days on Silver 24x7', async () => {
    const f4 = await asAdmin((ctx) => catalog.createItem(ctx, { key: `cf_f4_${S}`, name: `Site survey ${S}`, ticketCategoryId: ids.workplace, defaultPriorityId: ids.p3, fulfilmentClassId: ids.f4 }));
    const plain = await asAdmin((ctx) => catalog.createItem(ctx, { key: `cf_plain_${S}`, name: `No class ${S}`, ticketCategoryId: ids.workplace, defaultPriorityId: ids.p3 }));
    items.push(f4.id, plain.id);
    const onStandard = await asPortal((ctx) => portal.portalCatalog(ctx));
    const byKey = (res: typeof onStandard, key: string) => res.items.find((i) => i.key === `${key}_${S}`)!;
    expect(byKey(onStandard, 'cf_f2').fulfilmentTarget).toEqual({ classKey: 'f2', classLabel: 'F2 · 2 business days', minutes: 1080, calendarTime: false, dayMinutes: 540, label: '2 bd', words: '2 business days', agreedDate: false });
    expect(byKey(onStandard, 'cf_f4').fulfilmentTarget).toMatchObject({ classKey: 'f4', minutes: 5400, label: '10 bd', words: '10 business days', agreedDate: true });
    expect(byKey(onStandard, 'cf_plain').fulfilmentTarget).toBeNull();
    expect(byKey(onStandard, 'cf_plain').fulfilmentClassLabel).toBeNull();
    await setContract({ slaPolicyId: ids.silver });
    try {
      const onSilver = await asPortal((ctx) => portal.portalCatalog(ctx));
      expect(byKey(onSilver, 'cf_f2').fulfilmentTarget).toEqual({ classKey: 'f2', classLabel: 'F2 · 2 business days', minutes: 2880, calendarTime: true, dayMinutes: 1440, label: '2 days', words: '2 days, 24x7', agreedDate: false });
      // A staff preview of the organisation's portal reads the same figures.
      const preview = await asAdmin((ctx) => portal.portalCatalog(ctx, ids.customer));
      expect(byKey(preview, 'cf_f2').fulfilmentTarget?.minutes).toBe(2880);
    } finally {
      await setContract({ slaPolicyId: ids.standard });
    }
  });

  it('a request ticket carries its fulfilment block, staff and portal alike, and its SLA rows print in the calendar\'s units', async () => {
    const [f2] = items.length ? await withSystem((tx) => tx.select({ id: schema.catalogItems.id }).from(schema.catalogItems).where(eq(schema.catalogItems.key, `cf_f2_${S}`))) : [];
    const t = await asPortal((ctx) => createTicket(ctx, { type: 'request', customerId: ids.customer, siteId: ids.site, serviceId: ids.service, catalogItemId: f2!.id, title: `Mailbox permission ${S}`, description: 'fulfilment block test', formData: { details: 'Grant send-as on the shared mailbox' } }));
    tickets.push(t.id);
    const detail = await asAdmin((ctx) => getTicket(ctx, t.id));
    const resolution = detail.slas.find((s) => s.metric === 'resolution')!;
    expect(resolution).toMatchObject({ targetMinutes: 1080, calendarTime: false, dayMinutes: 540, targetText: '2 bd' });
    expect(detail.slas.find((s) => s.metric === 'response')).toMatchObject({ targetMinutes: 60, dayMinutes: 540, targetText: '1 bh' });
    expect(detail.fulfilment).toMatchObject({ classKey: 'f2', classLabel: 'F2 · 2 business days', hours: 0, days: 2, agreedDate: false, targetMinutes: 1080, calendarTime: false, dayMinutes: 540, targetText: '2 bd', words: '2 business days', state: 'running' });
    expect(detail.fulfilment?.dueAt?.getTime()).toBe(resolution.dueAt.getTime());
    const mine = await asPortal((ctx) => portal.getPortalTicket(ctx, t.id));
    expect(mine.fulfilment).toMatchObject({ classKey: 'f2', targetText: '2 bd', words: '2 business days' });
    expect(mine.slas.find((s) => s.metric === 'resolution')?.targetText).toBe('2 bd');
    // An incident has no block.
    const inc = await asAdmin((ctx) => createTicket(ctx, { type: 'incident', customerId: ids.customer, siteId: ids.site, serviceId: ids.service, priorityId: ids.p3, categoryId: ids.workplace, title: `Printer ${S}`, description: 'no class' }));
    tickets.push(inc.id);
    expect((await asAdmin((ctx) => getTicket(ctx, inc.id))).fulfilment).toBeNull();
  });

  it('lookups give every calendar its day length, the unit the policy drawer converts 2bd with', async () => {
    const lk = await asAdmin((ctx) => config.lookups(ctx));
    const byName = Object.fromEntries(lk.calendars.map((c) => [c.name, c.dayMinutes]));
    expect(byName['24x7']).toBe(1440);
    expect(byName['Business Hours (Mon-Fri 09:00-18:00 IST)']).toBe(540);
    expect(byName['Extended Hours (Mon-Sat 08:00-20:00 IST)']).toBe(720);
    expect(lk.calendars.every((c) => !('hours' in c))).toBe(true);
  });
});

afterAll(async () => {
  await restoreConfigRules();
  await restoreCreationRules();
});
