import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, sql, and } from 'drizzle-orm';
import { withSystem, closeDb, schema } from '../src/db/client';
import { runAs } from '../src/core/context';
import { loadPrincipal, invalidatePrincipal } from '../src/core/principal';
import { listTickets } from '../src/modules/tickets/list';
import { listQuerySchema } from '../src/modules/tickets/schemas';
import { loadDemoData } from '../src/seed/demo-data';
import { listResponses } from '../src/modules/surveys/service';
import { responsesQuery } from '../src/modules/surveys/schemas';
import { resolutionCompliance } from '../src/modules/sla/compliance';
import { toDay, addDays } from '../src/modules/reports/dates';
import { noticeDays } from '../src/jobs/processors/contracts';
import { INDIA_MOVABLE, INDIA_HOLIDAY_CALENDAR, UK_HOLIDAY_CALENDAR } from '../src/seed/holidays';
import { CUSTOMER_SEEDS } from '../src/seed/demo/customers';
import { CAL_UK } from '../src/seed/demo/state';
import { REQUEST_TEMPLATES, CHANGE_TEMPLATES } from '../src/seed/demo/ticket-templates';
import { READY_TO_ACTIVATE_KEYS, DESTRUCTIVE_LOW_RISK_KEYS, CHANGE_TEMPLATE_KEYS } from '../src/seed/catalog';
import { shippedEnforcementRules, ENFORCEMENT_RULES } from '@itsm/shared';
import { customersWithoutApproverCount } from '../src/modules/config/service';
import { loadOnboarding } from '../src/modules/customers/onboarding';

/**
 * Loads the demonstration dataset into the test database when it is empty
 * (dev-env.sh applies migrations + defaults + admin) and checks that the result
 * is internally consistent. The full load takes about a minute.
 */
const count = async (table: string, where = '') => withSystem(async (tx) => Number(((await tx.execute(sql.raw(`select count(*)::int as n from ${table} ${where}`))).rows[0] as { n: number }).n));

let seeded = false;

beforeAll(async () => {
  const customers = await count('customers');
  if (customers === 0) {
    await loadDemoData();
    seeded = true;
  }
}, 240_000);

afterAll(async () => {
  await closeDb();
});

describe('demo dataset', () => {
  it('loads the expected volumes', async () => {
    expect(await count('customers')).toBeGreaterThanOrEqual(10);
    expect(await count('sites')).toBeGreaterThanOrEqual(30);
    expect(await count('contracts')).toBeGreaterThanOrEqual(18);
    expect(await count('tickets')).toBeGreaterThanOrEqual(400);
    expect(await count('cis')).toBeGreaterThanOrEqual(200);
    expect(await count('ci_relationships')).toBeGreaterThanOrEqual(250);
    expect(await count('assets')).toBeGreaterThanOrEqual(150);
    expect(await count('kb_articles', "where status = 'published'")).toBeGreaterThanOrEqual(25);
    expect(await count('field_visits')).toBeGreaterThanOrEqual(40);
    expect(await count('pm_programs')).toBeGreaterThanOrEqual(5);
    expect(await count('integration_events')).toBeGreaterThanOrEqual(50);
    expect(await count('metric_rollups_daily')).toBeGreaterThan(0);
    expect(await count('users', "where user_type = 'customer'")).toBeGreaterThanOrEqual(10);
    // Change management: blackouts, scored risk, standard changes from the catalog, CAB meetings with agendas.
    expect(await count('change_blackout_windows')).toBeGreaterThanOrEqual(3);
    expect(await count('cab_meetings')).toBeGreaterThanOrEqual(2);
    expect(await count('cab_meeting_items')).toBeGreaterThanOrEqual(5);
    expect(await count('change_details', 'where risk_score is not null')).toBeGreaterThanOrEqual(10);
    // Six standard changes raised from templates: the four legacy ones and two from the candidates the demo CAB activated.
    expect(await count('change_details', 'where template_id is not null')).toBeGreaterThanOrEqual(5);
    expect(await count('change_risk_questions')).toBeGreaterThanOrEqual(6);
    expect(await count('change_templates')).toBeGreaterThanOrEqual(4);
    // Known error database: flagged problems carry a status and customer wording; some are published to the portal.
    expect(await count('problem_details', 'where is_known_error')).toBeGreaterThanOrEqual(10);
    expect(await count('problem_details', 'where portal_visible')).toBeGreaterThanOrEqual(5);
    expect(await count('problem_details', "where is_known_error and ke_status is not null and customer_workaround is not null")).toBeGreaterThanOrEqual(10);
    // Customer satisfaction: a survey per resolved incident or request of the last ninety days, about half answered, three policy overrides.
    expect(await count('ticket_surveys')).toBeGreaterThanOrEqual(150);
    expect(await count('ticket_surveys', "where status = 'answered' and rating between 1 and 5")).toBeGreaterThanOrEqual(60);
    expect(await count('ticket_surveys', 'where status = \'answered\' and rating <= 2 and low_rating_alerted_at is not null')).toBeGreaterThan(0);
    expect(await count('tickets', 'where csat_rating is not null')).toBeGreaterThanOrEqual(60);
    expect(await count('survey_configs')).toBeGreaterThanOrEqual(3);
    // Task boards: the shift handovers the board panel shows (one acknowledged), personal sticky notes, open tasks for the NOC engineers.
    expect(await count('shift_handovers', "where status in ('final', 'acknowledged')")).toBeGreaterThanOrEqual(2);
    expect(await count('shift_handovers', "where status = 'acknowledged'")).toBeGreaterThanOrEqual(1);
    // the seed also writes one done note, which the retention purge (exercised by boards.test.ts in the same run) may remove at any time
    expect(await count('board_notes', 'where not done')).toBeGreaterThanOrEqual(8);
    expect(await count('board_notes', 'where pinned')).toBeGreaterThanOrEqual(2);
    expect(await count('ticket_tasks', "where status in ('open', 'in_progress') and due_at < now()")).toBeGreaterThanOrEqual(2);
    expect(await count('ticket_tasks', "where status = 'in_progress'")).toBeGreaterThanOrEqual(3);
    // Software asset management: a shared catalogue, installations on the committed CIs and imported hosts, licences in every position, one renewed.
    expect(await count('software_products')).toBeGreaterThanOrEqual(10);
    expect(await count('software_installations')).toBeGreaterThanOrEqual(300);
    expect(await count('software_licences')).toBeGreaterThanOrEqual(15);
    expect(await count('software_licences', 'where successor_id is not null')).toBeGreaterThanOrEqual(1);
    expect(await count('software_licences', 'where end_date < current_date and successor_id is null')).toBeGreaterThanOrEqual(1);
    expect(await count('assets', "a join config_options o on o.id = a.category_id where o.key = 'software_license'")).toBe(0);
    // Custom reports: the four built in the report builder (one shared with roles, one with a team, one published to a portal, one private).
    expect(await count('report_definitions')).toBeGreaterThanOrEqual(4);
    expect(await count('report_definitions', 'where portal_visible and scope_customer_id is not null')).toBeGreaterThanOrEqual(1);
    expect(await count('report_definitions', "where visibility = 'shared' and cardinality(shared_team_ids) > 0")).toBeGreaterThanOrEqual(1);
    // Notification preferences: the fifteen seeded categories; six demo people opted in to WhatsApp with a verified number and a few categories switched off.
    expect(await count('notification_categories')).toBeGreaterThanOrEqual(15);
    expect(await count('users', 'where whatsapp_opt_in and whatsapp_verified_at is not null')).toBeGreaterThanOrEqual(6);
    expect(await count('users', "where whatsapp_verified_at is not null and preferences -> 'notifications' <> '{}'::jsonb")).toBeGreaterThanOrEqual(6);
  });

  it('staffs the thirteen teams: every team has a lead, every team that carries tickets has three members, the six shift teams have rotas and the handovers name three teams', async () => {
    // 18 original staff plus the five leads of the per-domain teams (Network, Network Security & Firewall, Storage/Backup/DR, Database, Microsoft 365).
    expect(await count('users', "where user_type = 'msp' and email like '%@msp.local' and email <> 'admin@msp.local'")).toBeGreaterThanOrEqual(23);
    const teams = await withSystem(async (tx) => (await tx.execute(sql`
      select te.key, te.is_active as active, te.manager_user_id is not null as managed,
        (select count(*)::int from team_members m where m.team_id = te.id) as members,
        (select count(*)::int from team_members m where m.team_id = te.id and m.is_lead) as leads,
        (select count(*)::int from tickets t where t.assigned_team_id = te.id) as tickets,
        (select count(*)::int from oncall_rotas r where r.team_id = te.id and r.is_active) as rotas,
        (select count(*)::int from team_shifts s where s.team_id = te.id) as shifts
      from teams te order by te.key`)).rows as { key: string; active: boolean; managed: boolean; members: number; leads: number; tickets: number; rotas: number; shifts: number }[]);
    expect(teams.map((t) => t.key).sort()).toEqual(['cloud', 'database', 'field', 'infra', 'm365', 'mft', 'network', 'network_security', 'noc', 'sap', 'service_desk', 'soc', 'storage']);
    for (const t of teams) {
      expect(t.active, t.key).toBe(true);
      expect(t.managed, `${t.key} has a manager`).toBe(true);
      expect(t.members, `${t.key} has a member`).toBeGreaterThanOrEqual(1);
      expect(t.leads, `${t.key} has one lead`).toBe(1);
      if (t.tickets) expect(t.members, `${t.key} carries ${t.tickets} tickets and needs a lead and two engineers`).toBeGreaterThanOrEqual(3);
      if (t.shifts) expect(t.rotas, `${t.key} runs shifts and has an on-call rota`).toBeGreaterThanOrEqual(1);
    }
    // The per-domain routing shows in the data: network, firewall, hosting, storage, database, cloud and collaboration work each sit on their team.
    const tickets = Object.fromEntries(teams.map((t) => [t.key, t.tickets]));
    for (const key of ['network', 'network_security', 'infra', 'storage', 'database', 'cloud', 'm365', 'soc', 'field', 'service_desk', 'noc']) expect(tickets[key], key).toBeGreaterThan(0);
    // Monitoring alarms open on the NOC (the integration's default team) and are handed over when an engineer picks them up: the ones nobody has taken yet still sit there.
    expect(await count('tickets t join config_options so on so.id = t.source_id join config_options st on st.id = t.status_id join teams te on te.id = t.assigned_team_id', "where so.key = 'monitoring' and st.status_category = 'new' and te.key <> 'noc'")).toBe(0);
    expect(await count('tickets t join config_options so on so.id = t.source_id join teams te on te.id = t.assigned_team_id', "where so.key = 'monitoring' and te.key = 'noc'")).toBeGreaterThan(0);
    // Every ticket sits on an active team (the four standard changes included); a firewall incident is never on the Network team, a storage incident never on Server & Virtualization.
    expect(await count('tickets', 'where assigned_team_id is null')).toBe(0);
    expect(await count('tickets t join config_options c on c.id = t.category_id join teams te on te.id = t.assigned_team_id', "where t.type = 'incident' and c.key in ('network__firewall_incident', 'network__vpn_incident') and te.key not in ('network_security', 'noc')")).toBe(0);
    expect(await count('tickets t join config_options c on c.id = t.category_id join teams te on te.id = t.assigned_team_id', "where t.type = 'incident' and c.key = 'managed_hosting__storage_incident' and te.key not in ('storage', 'noc')")).toBe(0);
    // On-call: a rota per shift team plus the NOC escalation, one cover override, two escalation policies set as team defaults.
    expect(await count('oncall_rotas', 'where is_active')).toBeGreaterThanOrEqual(7);
    expect(await count('oncall_rota_participants')).toBeGreaterThanOrEqual(12);
    expect(await count('oncall_overrides')).toBeGreaterThanOrEqual(1);
    expect(await count('oncall_escalation_policies', 'where is_active')).toBeGreaterThanOrEqual(2);
    expect(await count('teams', 'where escalation_policy_id is not null')).toBeGreaterThanOrEqual(8);
    expect(await count('shift_handovers h join teams te on te.id = h.team_id', "where te.key in ('noc', 'soc', 'network') and h.status in ('final', 'acknowledged')")).toBe(3);
  });

  it('keeps every customer-scoped row inside its parent customer', async () => {
    const mismatches = await withSystem(async (tx) => {
      const q = async (s: string) => Number(((await tx.execute(sql.raw(s))).rows[0] as { n: number }).n);
      return {
        sites: await q('select count(*)::int as n from tickets t join sites s on s.id = t.site_id where s.customer_id <> t.customer_id'),
        cis: await q('select count(*)::int as n from tickets t join cis c on c.id = t.primary_ci_id where c.customer_id <> t.customer_id'),
        contracts: await q('select count(*)::int as n from tickets t join contracts c on c.id = t.contract_id where c.customer_id <> t.customer_id'),
        rels: await q('select count(*)::int as n from ci_relationships r join cis a on a.id = r.source_ci_id join cis b on b.id = r.target_ci_id where a.customer_id <> r.customer_id or b.customer_id <> r.customer_id'),
        assets: await q('select count(*)::int as n from cis c join assets a on a.id = c.asset_id where a.customer_id <> c.customer_id'),
        slas: await q('select count(*)::int as n from ticket_slas s join tickets t on t.id = s.ticket_id where s.customer_id <> t.customer_id'),
        visits: await q('select count(*)::int as n from field_visits v join tickets t on t.id = v.ticket_id where v.customer_id <> t.customer_id'),
        contractDates: await q('select count(*)::int as n from contracts where end_date < start_date'),
        surveys: await q('select count(*)::int as n from ticket_surveys s join tickets t on t.id = s.ticket_id where s.customer_id <> t.customer_id'),
        surveyTimes: await q('select count(*)::int as n from ticket_surveys where (answered_at is not null and answered_at < requested_at) or expires_at <= requested_at'),
        installs: await q('select count(*)::int as n from software_installations i join cis c on c.id = i.ci_id where c.customer_id <> i.customer_id'),
        licences: await q('select count(*)::int as n from software_licences l join contracts c on c.id = l.contract_id where c.customer_id <> l.customer_id'),
      };
    });
    expect(mismatches).toEqual({ sites: 0, cis: 0, contracts: 0, rels: 0, assets: 0, slas: 0, visits: 0, contractDates: 0, surveys: 0, surveyTimes: 0, installs: 0, licences: 0 });
  });

  it('has coherent SLA rows', async () => {
    expect(await count('ticket_slas', "where state = 'met' and completed_at > due_at")).toBe(0);
    expect(await count('ticket_slas', "where state = 'breached' and completed_at is not null and completed_at <= due_at")).toBe(0);
    expect(await count('ticket_slas', "where state in ('met','breached','cancelled') and completed_at is not null and completed_at < started_at")).toBe(0);
    // The generator decides running/breached against the load's start time; a clock due minutes later is swept by the SLA job in a running system, so allow that latency here.
    expect(await count('ticket_slas', "where state = 'running' and due_at < now() - interval '15 minutes'")).toBe(0);
    expect(await count('ticket_slas', "where state = 'paused' and paused_at is null")).toBe(0);
    // every incident / request carries SLA clocks; changes and problems may not
    expect(await count('tickets', "t where t.type in ('incident','request') and not exists (select 1 from ticket_slas s where s.ticket_id = t.id)")).toBe(0);
    expect(await count('tickets', 'where created_at > now()')).toBe(0);
    expect(await count('tickets', 'where resolved_at is not null and resolved_at < created_at')).toBe(0);
    const compliance = await withSystem(async (tx) => {
      const rows = (await tx.execute(sql`select metric, count(*) filter (where state = 'met')::float / nullif(count(*) filter (where state in ('met','breached')), 0) as pct from ticket_slas where metric in ('response','resolution') group by metric`)).rows as { metric: string; pct: number }[];
      return Object.fromEntries(rows.map((r) => [r.metric, Number(r.pct)]));
    });
    // The met/breached outcome is decided by the working-hours calendars against the load's clock, so the ratio moves with the hour of the load
    // (observed 0.74–0.78 for the response clock on the same code); the floor sits under that range and above anything that reads as a broken generator.
    expect(compliance.response).toBeGreaterThan(0.65);
    expect(compliance.resolution).toBeGreaterThan(0.8);
    expect(await count('ticket_slas', "where state = 'breached'")).toBeGreaterThan(10);
  });

  it('has a realistic status and scope mix', async () => {
    const open = await count('tickets', "t join config_options s on s.id = t.status_id where s.status_category in ('new','open','pending')");
    const total = await count('tickets');
    expect(open / total).toBeGreaterThan(0.06);
    expect(open / total).toBeLessThan(0.25);
    expect(await count('tickets', "where scope_status = 'out_of_scope'")).toBeGreaterThan(10);
    expect(await count('tickets', "where scope_status = 'in_scope'")).toBeGreaterThan(total * 0.6);
    expect(await count('tickets', "where type = 'problem'")).toBeGreaterThanOrEqual(10);
    expect(await count('tickets', "where type = 'change'")).toBeGreaterThanOrEqual(10);
    expect(await count('ticket_links', "where link_type = 'problem_of'")).toBeGreaterThan(5);
    expect(await count('approvals')).toBeGreaterThan(10);
    expect(await count('entitlement_consumptions')).toBeGreaterThan(20);
    expect(await count('tickets', "where created_at > now() - interval '7 days'")).toBeGreaterThan(15);
  });

  it('classifies every ticket on the loaded trees: no inactive option, every category under a service area, leaves under their category, requests through the Workplace sub', async () => {
    // The Q10 duplicate catalogs load inactive; the demo must never pick them (refs.classification resolves active rows only).
    expect(await count('tickets t join config_options o on o.id in (t.category_id, t.subcategory_id)', 'where not o.is_active')).toBe(0);
    // Every demo ticket carries a category and that category sits under a classification root (the roll-up the list, dashboards and scope rely on).
    expect(await count('tickets', "where category_id is null and type <> 'request'")).toBe(0);
    expect(await count('tickets t join config_options c on c.id = t.category_id', "where c.type <> 'ticket_category' or c.parent_id is null")).toBe(0);
    expect(await count('tickets t join config_options c on c.id = t.category_id join config_options r on r.id = c.parent_id', "where r.type <> 'ticket_service_area'")).toBe(0);
    // A leaf always belongs to the ticket's category.
    expect(await count('tickets t join config_options l on l.id = t.subcategory_id', "where l.type <> 'ticket_subcategory' or l.parent_id <> t.category_id")).toBe(0);
    // Incidents and changes classify to a leaf (an incident type or a change activity); problems may stop at the catalog.
    const leafless = await count('tickets', "where type in ('incident', 'change') and subcategory_id is null");
    const incidentsAndChanges = await count('tickets', "where type in ('incident', 'change')");
    // The AMC root's Inspection, Health Check and Network Support categories have no leaves, and the four seeded standard changes classify by template: a small share.
    expect(leafless / incidentsAndChanges).toBeLessThan(0.1);
    // Demo requests classify through their catalog item: the ticket's category is the item's activity sub (Main › Sub), an active request category.
    expect(await count('tickets t join catalog_items i on i.id = t.catalog_item_id', 'where t.type = \'request\' and t.category_id is distinct from i.ticket_category_id')).toBe(0);
    expect(await count('tickets t join config_options c on c.id = t.category_id', "where t.type = 'request' and not ('request' = any(c.applies_to))")).toBe(0);
    // Incidents spread over the service areas the demo customers buy: network, hosting, security and the service desk each carry work.
    const byRoot = await withSystem(async (tx) => (await tx.execute(sql`select r.key, count(*)::int as n from tickets t join config_options c on c.id = t.category_id join config_options r on r.id = c.parent_id where t.type = 'incident' group by r.key`)).rows as { key: string; n: number }[]);
    const roots = Object.fromEntries(byRoot.map((r) => [r.key, Number(r.n)]));
    for (const key of ['network', 'managed_hosting', 'security_soc', 'end_user_computing', 'backup_recovery', 'amc_field']) expect(roots[key] ?? 0).toBeGreaterThan(0);
    // The ticket's domain follows its category (the SOC fence): every Security SOC incident is soc, every Network incident noc.
    expect(await count('tickets t join config_options c on c.id = t.category_id join config_options r on r.id = c.parent_id', "where r.key = 'security_soc' and t.domain <> 'soc'")).toBe(0);
    expect(await count('tickets t join config_options c on c.id = t.category_id join config_options r on r.id = c.parent_id', "where r.key = 'network' and t.domain <> 'noc'")).toBe(0);
  });

  it('puts the demo services, integrations and contract scope on the loaded trees: scope lines name roots and the thresholds hold', async () => {
    // Every service default category is a loaded category (or an AMC platform category) with a root.
    expect(await count('services s left join config_options c on c.id = s.default_ticket_category_id', 'where s.default_ticket_category_id is not null and (c.id is null or c.parent_id is null)')).toBe(0);
    expect(await count('services', 'where default_ticket_category_id is not null')).toBeGreaterThanOrEqual(10);
    // Integration defaults point at active categories by id, and the per-sensor / per-rule maps carry loaded keys.
    const integrations = await withSystem((tx) => tx.select({ name: schema.integrations.name, rules: schema.integrations.rules }).from(schema.integrations));
    expect(integrations.length).toBeGreaterThanOrEqual(2);
    const categories = await withSystem((tx) => tx.select({ id: schema.configOptions.id, key: schema.configOptions.key, isActive: schema.configOptions.isActive }).from(schema.configOptions).where(eq(schema.configOptions.type, 'ticket_category')));
    const byId = new Map(categories.map((c) => [c.id, c]));
    const byKey = new Map(categories.map((c) => [c.key, c]));
    for (const i of integrations) {
      const rules = i.rules as Record<string, unknown>;
      const def = byId.get(String(rules.defaultCategoryId));
      expect(def?.isActive, `${i.name} default category`).toBe(true);
      for (const field of ['categoryBySensor', 'categoryByRule']) {
        const map = rules[field] as Record<string, string> | undefined;
        if (!map) continue;
        for (const [rule, key] of Object.entries(map)) expect(byKey.get(key)?.isActive, `${i.name} ${field} ${rule} → ${key}`).toBe(true);
      }
    }
    // Scope lines name a classification root ("Network incidents") or a catalog; a root line covers every catalog under it through matchItem's ancestor rule.
    expect(await count('scope_items s join config_options o on o.id = s.ticket_category_id', "where o.type = 'ticket_service_area'")).toBeGreaterThanOrEqual(3);
    expect(await count('scope_items s join config_options o on o.id = s.ticket_category_id', "where o.type not in ('ticket_service_area', 'ticket_category') or not o.is_active")).toBe(0);
    // The coverage thresholds the scope mix test states, re-run here against the remapped lines: most work is in scope, the exclusions still bite.
    const total = await count('tickets');
    expect(await count('tickets', "where scope_status = 'in_scope'")).toBeGreaterThan(total * 0.6);
    expect(await count('tickets', "where scope_status = 'out_of_scope'")).toBeGreaterThan(10);
    // An ISP escalation is out of scope through the catalog line even though the Network root line is in scope: the exact category wins over the ancestor.
    expect(await count('tickets t join config_options c on c.id = t.category_id', "where c.key = 'network__internet_isp_incident' and t.scope_status = 'in_scope' and t.scope_contract_id in (select contract_id from scope_items s join config_options o on o.id = s.ticket_category_id where o.key = 'network__internet_isp_incident')")).toBe(0);
  });

  it('gives every ticket in a wait a party and every ticket waiting on the customer a reason, and at least five wait on the customer', async () => {
    const waits = "t join config_options s on s.id = t.status_id where s.status_category = 'pending' and coalesce((s.metadata->>'wait')::boolean, true)";
    expect(await count('tickets', waits)).toBeGreaterThan(0);
    expect(await count('tickets', `${waits} and t.pending_waiting_on is null`)).toBe(0);
    expect(await count('tickets', `${waits} and t.pending_waiting_on = 'customer' and t.pending_reason is null`)).toBe(0);
    expect(await count('tickets', "where pending_waiting_on = 'customer'")).toBeGreaterThanOrEqual(5);
    // Nothing outside a wait carries a party.
    expect(await count('tickets', "t join config_options s on s.id = t.status_id where t.pending_waiting_on is not null and (s.status_category <> 'pending' or (s.metadata->>'wait')::boolean = false)")).toBe(0);
  });

  it('shows approvals as a lifecycle step on incidents: two open ABC incidents wait on the organisation, every pending step has a purpose and a due date', async () => {
    expect(await count('tickets', "t join customers c on c.id = t.customer_id where c.code = 'ABC' and t.type = 'incident' and t.approval_status = 'pending' and t.pending_waiting_on = 'customer'")).toBeGreaterThanOrEqual(2);
    expect(await count('tickets', "where type = 'incident' and approval_status = 'pending' and pending_waiting_on = 'internal'")).toBeGreaterThanOrEqual(1);
    expect(await count('approvals', "where status = 'pending' and (purpose is null or due_at is null)")).toBe(0);
    expect(await count('approvals', "a join tickets t on t.id = a.ticket_id where t.type = 'change' and a.status = 'pending' and a.purpose not like 'CAB approval for %'")).toBe(0);
  });

  it('shows both outcomes of a rejected change under the default setting: one returned change in Draft, the others withdrawn to Rejected; no open ticket carries closed_at; the six lifecycle settings are seeded with their defaults', async () => {
    expect(await count('tickets', "t join config_options s on s.id = t.status_id where t.type = 'change' and s.key = 'rejected' and t.approval_status = 'rejected'")).toBeGreaterThanOrEqual(1);
    expect(await count('tickets', "t join config_options s on s.id = t.status_id where t.type = 'change' and s.key = 'draft' and t.approval_status = 'rejected'")).toBe(1);
    expect(await count('tickets', "t join config_options s on s.id = t.status_id where s.status_category in ('new','open','pending') and t.closed_at is not null")).toBe(0);
    const settings = await withSystem((tx) => tx.select({ key: schema.systemSettings.key, value: schema.systemSettings.value }).from(schema.systemSettings));
    const value = (k: string) => settings.find((s) => s.key === k)?.value;
    expect(value('tickets.transition_rules')).toBe('strict');
    expect(value('tickets.pending_reason_required')).toBe('always');
    expect(value('tickets.cancel_comment_required')).toBe(true);
    expect(value('tickets.reopen_comment_required')).toBe(true);
    expect(value('approvals.rejected_change')).toBe('return');
    expect(value('approvals.rejection_note_required')).toBe('all');
  });

  it('loads with every shipped enforcement rule on: the rules are seeded at their defaults and no staff-raised demo ticket offends a creation rule', async () => {
    const settings = await withSystem((tx) => tx.select({ key: schema.systemSettings.key, value: schema.systemSettings.value }).from(schema.systemSettings));
    for (const rule of shippedEnforcementRules()) expect(settings.find((s) => s.key === rule.key)?.value, rule.key).toEqual(rule.default);
    // Staff-raised incidents (portal and integration sources are exempt by construction): a category below the area, impact, urgency, a description of ten characters or more, a requester.
    const staffIncidents = "t join config_options s on s.id = t.source_id where t.type = 'incident' and s.key not in ('portal', 'monitoring', 'siem', 'api')";
    expect(await count('tickets', `${staffIncidents} and (t.category_id is null or t.category_id in (select id from config_options where type = 'ticket_service_area'))`)).toBe(0);
    expect(await count('tickets', `${staffIncidents} and (t.impact_id is null or t.urgency_id is null)`)).toBe(0);
    expect(await count('tickets', `${staffIncidents} and coalesce(length(trim(t.description)), 0) < 10`)).toBe(0);
    expect(await count('tickets', `${staffIncidents} and t.requester_contact_id is null and t.requester_user_id is null`)).toBe(0);
    expect(await count('tickets', `${staffIncidents} and t.domain = 'soc' and t.security_severity_id is null`)).toBe(0);
    // Staff-raised requests take their classification and priority from the catalog item and still name a requester.
    const staffRequests = "t join config_options s on s.id = t.source_id where t.type = 'request' and s.key not in ('portal', 'monitoring', 'siem', 'api')";
    expect(await count('tickets', `${staffRequests} and t.catalog_item_id is not null and t.requester_contact_id is null and t.requester_user_id is null and not ('preventive-maintenance' = any(t.tags))`)).toBe(0);
    expect(await count('tickets', `${staffRequests} and t.category_id is null`)).toBe(0);
    // Problems and changes carry a classification and a description (they need neither a requester nor an impact).
    expect(await count('tickets', "where type in ('problem', 'change') and (category_id is null or coalesce(length(trim(description)), 0) < 10)")).toBe(0);
  });

  it('satisfies the per-state rules: resolved and closed tickets carry a code, notes, a classification below the area, an engineer and no open tasks; staff closes carry a closure code; working tickets have a team; scheduled changes are approved', async () => {
    const ended = "t join config_options s on s.id = t.status_id where s.status_category in ('resolved', 'closed')";
    expect(await count('tickets', `${ended} and t.type <> 'change' and t.resolution_code_id is null`)).toBe(0);
    expect(await count('tickets', `${ended} and coalesce(length(trim(t.resolution_notes)), 0) = 0 and (t.type <> 'change' or coalesce((select length(trim(cd.implementation_notes)) from change_details cd where cd.ticket_id = t.id), 0) = 0)`)).toBe(0);
    expect(await count('tickets', `${ended} and t.type in ('incident', 'request') and (t.category_id is null or t.category_id in (select id from config_options where type = 'ticket_service_area'))`)).toBe(0);
    expect(await count('tickets', `${ended} and t.type <> 'change' and t.assignee_id is null`)).toBe(0);
    expect(await count('tickets', `${ended} and exists (select 1 from ticket_tasks k where k.ticket_id = t.id and k.status in ('open', 'in_progress'))`)).toBe(0);
    // A P1/P2 incident resolved where the customer has a register links a configuration item or an asset.
    expect(await count('tickets', `${ended} and t.type = 'incident' and (select level from config_options p where p.id = t.priority_id) <= 2 and t.primary_ci_id is null and t.primary_asset_id is null and not exists (select 1 from ticket_cis c where c.ticket_id = t.id) and not exists (select 1 from ticket_assets a where a.ticket_id = t.id) and (exists (select 1 from cis c where c.customer_id = t.customer_id) or exists (select 1 from assets a where a.customer_id = t.customer_id))`)).toBe(0);
    // Closed or cancelled by a person or the auto-close job carries a closure code; only the approvals service's own rejections (flow-set) end without one.
    expect(await count('tickets', "t join config_options s on s.id = t.status_id where s.status_category in ('closed', 'cancelled') and t.closure_code_id is null and coalesce((select a.data->>'action' from ticket_activities a where a.ticket_id = t.id and a.activity_type = 'status' order by a.created_at desc limit 1), '') <> 'approval'")).toBe(0);
    expect(await count('tickets', "t join config_options s on s.id = t.status_id where s.key in ('in_progress', 'in_fulfilment', 'under_investigation', 'implementing') and t.assigned_team_id is null and t.assignee_id is null")).toBe(0);
    expect(await count('tickets', "t join config_options s on s.id = t.status_id join change_details cd on cd.ticket_id = t.id where t.type = 'change' and s.key in ('scheduled', 'implementing') and coalesce(t.approval_status, '') not in ('approved', 'not_required') and cd.change_type <> 'emergency'")).toBe(0);
    // Every demo customer has a register, so the CI rule's exemption counts nobody.
    // (the two customers not yet live, the one being set up and the prospect, have no register yet and are left to their Setup strip)
    expect(await count('customers', 'c where c.is_active and c.onboarding_completed_at is not null and not exists (select 1 from cis x where x.customer_id = c.id) and not exists (select 1 from assets a where a.customer_id = c.id)')).toBe(0);
  });

  it('satisfies the change, problem and approval rules (commit 5): plans, windows, risk levels and CAB decisions on the changes that need them, records and reviews on the ended ones, root causes, workarounds and fixes on the problems, purposes on every step, complete workflows, notes on every decision on someone else\'s behalf', async () => {
    // The same counts as the offender script (state-offenders-5.sql); each is the API's refusal written as SQL over the seeded rows.
    const changes = `tickets t join config_options s on s.id = t.status_id join change_details cd on cd.ticket_id = t.id where t.type = 'change'`;
    const asked = `t.approval_status is not null and t.approval_status <> 'not_required'`;
    expect(await count(changes, `and ${asked} and (coalesce(cd.justification, '') = '' or coalesce(cd.risk_assessment, '') = '' or coalesce(cd.impact_assessment, '') = '')`), 'assessment texts before approval').toBe(0);
    expect(await count(changes, `and ${asked} and cd.risk_level is null`), 'risk assessed before approval').toBe(0);
    expect(await count(changes, `and (s.key in ('scheduled', 'implementing') or s.status_category in ('resolved', 'closed')) and (coalesce(cd.implementation_plan, '') = '' or coalesce(cd.test_plan, '') = '' or coalesce(cd.backout_plan, '') = '')`), 'plans before Scheduled').toBe(0);
    expect(await count(changes, `and s.key in ('scheduled', 'implementing') and (cd.scheduled_start is null or cd.scheduled_end is null)`), 'window before Scheduled').toBe(0);
    expect(await count(changes, `and (s.key = 'implementing' or s.status_category in ('resolved', 'closed')) and cd.risk_level = 'high' and cd.change_type <> 'standard' and cd.template_id is null and coalesce((select i.decision from cab_meeting_items i where i.meeting_id = cd.cab_meeting_id and i.ticket_id = t.id), '') <> 'approved'`), 'CAB before Implementing').toBe(0);
    expect(await count(changes, `and s.status_category in ('resolved', 'closed') and (coalesce(cd.implementation_notes, '') = '' or cd.actual_start is null or cd.actual_end is null)`), 'implementation record').toBe(0);
    expect(await count(changes, `and s.status_category = 'closed' and cd.template_id is null and cd.change_type <> 'standard' and (coalesce(cd.pir_outcome, '') = '' or coalesce(cd.pir_notes, '') = '')`), 'review before Closed').toBe(0);
    // High-risk changes were taken through held CAB meetings, so the board has a history beyond its three standing agendas.
    expect(await count('cab_meetings', 'where closed_at is not null')).toBeGreaterThanOrEqual(1);
    const problems = `tickets t join config_options s on s.id = t.status_id join problem_details pd on pd.ticket_id = t.id where t.type = 'problem'`;
    expect(await count(problems, `and (s.key in ('root_cause_identified', 'known_error') or pd.is_known_error) and coalesce(pd.root_cause, '') = ''`), 'root cause').toBe(0);
    expect(await count(problems, `and (s.key = 'known_error' or pd.is_known_error) and coalesce(pd.workaround, '') = ''`), 'workaround').toBe(0);
    expect(await count(problems, `and s.key = 'known_error' and not coalesce(pd.is_known_error, false)`), 'flag and status agree').toBe(0);
    expect(await count(problems, `and s.status_category in ('resolved', 'closed') and coalesce(pd.permanent_fix, '') = '' and pd.fix_change_id is null`), 'fix before resolve').toBe(0);
    expect(await count('approvals a', "where coalesce(trim(a.purpose), '') = ''"), 'purpose').toBe(0);
    expect(await count('approval_workflows w', "where w.is_active and (jsonb_array_length(w.steps) = 0 or exists (select 1 from jsonb_array_elements(w.steps) st where st->>'approverType' in ('user', 'team', 'role') and coalesce(st->>'approverRef', '') = ''))"), 'complete workflows').toBe(0);
    expect(await count('approvals a join users u on u.id = a.decided_by', "where a.status in ('approved', 'rejected') and u.user_type <> 'customer' and coalesce(a.comment, '') = '' and (a.approver_user_id is null or a.approver_user_id <> u.id) and (a.approver_role_key is null or not exists (select 1 from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = u.id and r.key = a.approver_role_key)) and (a.approver_team_id is null or not exists (select 1 from team_members tm where tm.user_id = u.id and tm.team_id = a.approver_team_id))"), 'note on a decision on behalf').toBe(0);
    // The door behind the attention count: no demo customer lacks an approver, so the count is zero and the customer list filter finds nobody.
    expect(await withSystem((tx) => customersWithoutApproverCount(tx))).toBe(0);
  });

  it('has twelve customers on the product path (commit 7): ten live and complete, one being set up with its sites, contacts, portal users whose welcome waits and a draft contract, one prospect with details only', async () => {
    expect(await count('customers', `where code in (${CUSTOMER_SEEDS.map((c) => `'${c.code}'`).join(', ')})`)).toBe(12);
    const live = "c join config_options o on o.id = c.status_id where c.onboarding_completed_at is not null and o.key <> 'prospect'";
    expect(await count('customers', `${live} and c.code in (${CUSTOMER_SEEDS.filter((c) => !c.onboarding).map((c) => `'${c.code}'`).join(', ')})`)).toBe(10);
    // The ten live ones were moved in like an import: stamped and audited `onboarding.skip`.
    expect(await count('audit_log', "where entity_type = 'customer' and action = 'onboarding.skip'")).toBeGreaterThanOrEqual(10);
    const harbourview = await withSystem(async (tx) => (await tx.execute(sql`select c.id, c.onboarding_completed_at as stamp, o.key as status from customers c join config_options o on o.id = c.status_id where c.code = 'HARBOURVIEW'`)).rows[0] as { id: string; stamp: Date | null; status: string });
    expect(harbourview).toMatchObject({ stamp: null, status: 'onboarding' });
    expect(await count('sites', `where customer_id = '${harbourview.id}' and is_active`)).toBe(2);
    expect(await count('contacts', `where customer_id = '${harbourview.id}' and is_primary`)).toBe(1);
    expect(await count('users', `where customer_id = '${harbourview.id}' and user_type = 'customer' and status = 'active' and preferences -> 'welcomePending' = 'true'::jsonb`)).toBe(2);
    expect(await count('customer_teams', `where customer_id = '${harbourview.id}'`)).toBe(2);
    expect(await count('contracts', `where customer_id = '${harbourview.id}'`)).toBe(1);
    expect(await count('contracts', `where customer_id = '${harbourview.id}' and status = 'draft'`)).toBe(1);
    // Nobody at Harbourview may approve yet: the go-live item the strip shows; no later phase gave it tickets, items or visits.
    expect(await count('tickets', `where customer_id = '${harbourview.id}'`)).toBe(0);
    expect(await count('cis', `where customer_id = '${harbourview.id}'`)).toBe(0);
    const onboarding = await runAs((await loadPrincipal((await withSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@msp.local')).limit(1)))[0]!.id))!, { requestId: 'demo-seed-test' }, (ctx) => loadOnboarding(ctx, harbourview.id));
    expect(onboarding.status).toBe('onboarding');
    expect(onboarding.live).toBe(false);
    expect(onboarding.missingRequired).toEqual(expect.arrayContaining(['Someone who may approve', 'Active contract', 'Covered services']));
    expect(onboarding.activatable).toMatchObject({ name: 'Managed Services (proposal)' });
    expect(onboarding.pct).toBeGreaterThan(0);
    expect(onboarding.pct).toBeLessThan(100);
    const northgate = await withSystem(async (tx) => (await tx.execute(sql`select c.id, c.onboarding_completed_at as stamp, o.key as status from customers c join config_options o on o.id = c.status_id where c.code = 'NORTHGATE'`)).rows[0] as { id: string; stamp: Date | null; status: string });
    expect(northgate).toMatchObject({ stamp: null, status: 'prospect' });
    expect(await count('sites', `where customer_id = '${northgate.id}'`)).toBe(0);
    expect(await count('contracts', `where customer_id = '${northgate.id}'`)).toBe(0);
    // The account manager sees both to continue the setup.
    expect(await count('user_customer_access a join users u on u.id = a.user_id', `where u.email = 'vikram.mehta@msp.local' and a.customer_id in ('${harbourview.id}', '${northgate.id}')`)).toBe(2);
  });

  it('satisfies the configuration completeness rules (commit 6): every catalog item has a team and a category, active services a default team, hand-made configuration items an owner, active users a role, queue staff a team, active teams a manager, active assignment rules a team or an engineer, active policies targets, programmes a site and a checklist, active escalation rules an action, published articles a category, open alert tickets a classification, major incidents a commander and a review before closing, completed visits their required checklist', async () => {
    // Each count is the API's refusal, or the Overview counter, written as SQL over the seeded rows (zero offenders, so every door stays shut on day one).
    expect(await count('catalog_items', 'where team_id is null'), 'catalog items without a team').toBe(0);
    expect(await count('catalog_items', 'where ticket_category_id is null'), 'catalog items without a category').toBe(0);
    expect(await count('services', 'where is_active and default_team_id is null'), 'active services without a team').toBe(0);
    expect(await count('cis', "where owner_team_id is null and discovery_source is null and status <> 'retired'"), 'hand-made configuration items without an owner').toBe(0);
    expect(await count('users u', "where u.status = 'active' and not exists (select 1 from user_roles ur where ur.user_id = u.id)"), 'active users without a role').toBe(0);
    const queueRoles = (ENFORCEMENT_RULES['enforcement.msp_user_team_roles'].default as readonly string[]).map((k) => `'${k}'`).join(', ');
    expect(await count('users u', `where u.status = 'active' and u.user_type = 'msp' and exists (select 1 from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = u.id and r.key in (${queueRoles})) and not exists (select 1 from team_members tm where tm.user_id = u.id)`), 'queue staff without a team').toBe(0);
    expect(await count('teams', 'where is_active and manager_user_id is null'), 'active teams without a manager').toBe(0);
    expect(await count('assignment_rules', "where is_active and ((strategy <> 'user' and team_id is null) or (strategy = 'user' and user_id is null))"), 'active assignment rules without a team or an engineer').toBe(0);
    expect(await count('sla_policies p', 'where p.is_active and not exists (select 1 from sla_targets t where t.policy_id = p.id)'), 'active policies without targets').toBe(0);
    expect(await count('pm_programs', "where is_active and ((requires_site_visit and site_id is null) or jsonb_array_length(coalesce(checklist, '[]'::jsonb)) = 0)"), 'programmes without a site or a checklist').toBe(0);
    expect(await count('escalation_rules r', `where r.is_active and not exists (select 1 from jsonb_each(coalesce(r.actions, '{}'::jsonb)) e where e.value not in ('false'::jsonb, 'null'::jsonb, '""'::jsonb, '[]'::jsonb, '{}'::jsonb))`), 'active escalation rules without an action').toBe(0);
    expect(await count('kb_articles', "where status = 'published' and category_id is null"), 'published articles without a category').toBe(0);
    expect(await count('tickets t join config_options s on s.id = t.status_id join config_options src on src.id = t.source_id', "where src.type = 'ticket_source' and src.key in ('monitoring', 'siem', 'api') and s.status_category in ('new', 'open', 'pending') and (t.category_id is null or t.category_id in (select id from config_options where type = 'ticket_service_area'))"), 'open alert tickets without a classification').toBe(0);
    expect(await count('major_incidents', "where status = 'active' and commander_user_id is null"), 'active major incidents without a commander').toBe(0);
    expect(await count('major_incidents mi join tickets t on t.id = mi.ticket_id join config_options s on s.id = t.status_id', "where s.status_category = 'closed' and mi.status <> 'review_done'"), 'closed major incidents without a review').toBe(0);
    expect(await count('field_visits', `where status = 'completed' and exists (select 1 from jsonb_array_elements(coalesce(checklist, '[]'::jsonb)) i where coalesce((i->>'required')::boolean, false) and not (coalesce((i->>'done')::boolean, false) or i->>'result' in ('ok', 'issue') or (i->>'result' = 'na' and coalesce(i->>'notes', '') <> '')))`), 'completed visits with untouched required items').toBe(0);
    expect(await count('major_incidents', "where status = 'active'"), 'the demo keeps one live major incident for the panel').toBeGreaterThanOrEqual(1);
  });

  it('keeps its dates current', async () => {
    // Every assertion is relative to the load date and scoped to the demo rows (CTR- numbers, the demo customer codes, the demo
    // licence names): the database is shared with other test files that create their own contracts and licences.
    const demoCodes = CUSTOMER_SEEDS.map((c) => `'${c.code}'`).join(', ');
    const demoCustomers = `(select id from customers where code in (${demoCodes}))`;
    const year = new Date().getUTCFullYear(); // the seeds take their year from the load instant in UTC
    // Contracts: active and expiring ones cover today; none sits inside the window the daily job uses, so the two expiring ones stay the only two.
    expect(await count('contracts', "where number like 'CTR-%' and status in ('active','expiring') and (start_date > current_date or end_date < current_date)")).toBe(0);
    const maxNotice = Math.max(0, ...(await withSystem(noticeDays)));
    expect(await count('contracts', `where number like 'CTR-%' and status = 'active' and end_date <= current_date + greatest(coalesce(notice_period_days, 0), ${maxNotice})`)).toBe(0);
    expect(await count('contracts', "where number like 'CTR-%' and status = 'expiring'")).toBe(2);
    // Numbers carry the start year; the draft proposal starts next January; the predecessors end before their successors start.
    expect(await count('contracts', "where number like 'CTR-%' and number not like 'CTR-' || to_char(start_date, 'YYYY') || '-%'")).toBe(0);
    expect(await count('contracts', `where number like 'CTR-%' and status = 'draft' and start_date = '${year + 1}-01-01'`)).toBe(1);
    expect(await count('contracts', "p join contracts c on c.parent_contract_id = p.id where c.number like 'CTR-%' and p.end_date >= c.start_date")).toBe(0);
    expect(await count('contracts', "p join contracts c on c.parent_contract_id = p.id where c.number like 'CTR-%' and c.custom_fields->>'renewedFrom' is distinct from p.number")).toBe(0);
    expect(await count('contracts', "where number like 'CTR-%' and name like 'Managed Infrastructure Services %' and name <> 'Managed Infrastructure Services ' || to_char(start_date, 'YYYY')")).toBe(0);
    expect(await count('contracts', "where number like 'CTR-%' and name like 'Managed Infrastructure Services %'")).toBe(2);
    expect(await count('contracts', `where number like 'CTR-%' and name like 'SOC Services %-%' and name <> 'SOC Services ' || to_char(start_date, 'YYYY') || '-' || to_char(end_date, 'YY')`)).toBe(0);
    expect(await count('contracts', `where number like 'CTR-%' and name ~ '^SOC Services [0-9]{4}$' and name <> 'SOC Services ' || to_char(start_date, 'YYYY')`)).toBe(0);
    expect(await count('contracts', `where number like 'CTR-%' and name ~ '^SOC Services [0-9]{4}'`)).toBe(2);
    // (the one other draft is the onboarding customer's proposal, on the product path below)
    expect(await count('contracts', `where number like 'CTR-%' and status = 'draft' and name <> 'Managed Services ${year + 1} (proposal)' and customer_id not in (select id from customers where code = 'HARBOURVIEW')`)).toBe(0);
    // Customers were onboarded before their first signed contract.
    expect(await count('customers', `where code in (${demoCodes}) and (custom_fields->>'onboardedOn')::date > (select min(c.start_date) from contracts c where c.customer_id = customers.id and c.status <> 'draft')`)).toBe(0);
    // Request form dates and the CVE year follow the ticket's own creation date.
    for (const field of ['startDate', 'effectiveDate']) {
      expect(await count('tickets', `where customer_id in ${demoCustomers} and type = 'request' and form_data ? '${field}' and (form_data->>'${field}')::date < created_at::date`)).toBe(0);
      expect(await count('tickets', `where customer_id in ${demoCustomers} and type = 'request' and form_data ? '${field}'`)).toBeGreaterThan(0);
    }
    expect(await count('tickets', `where customer_id in ${demoCustomers} and title like 'Critical CVE-%' and title not like 'Critical CVE-' || to_char(created_at, 'YYYY') || '-%'`)).toBe(0);
    // Holidays for the load year and the next: India from the fixed dates plus the movable table, the UK by rule, the UK business calendar wired to it.
    const india = (y: number) => count('holidays h join holiday_calendars c on c.id = h.calendar_id', `where c.name = '${INDIA_HOLIDAY_CALENDAR}' and extract(year from h.date) = ${y}`);
    const uk = (y: number) => count('holidays h join holiday_calendars c on c.id = h.calendar_id', `where c.name = '${UK_HOLIDAY_CALENDAR}' and extract(year from h.date) = ${y}`);
    for (const y of [year, year + 1]) {
      expect(await india(y)).toBe(4 + (INDIA_MOVABLE[y]?.length ?? 0));
      expect(await uk(y)).toBe(8);
    }
    expect(await count('business_calendars b join holiday_calendars h on h.id = b.holiday_calendar_id', `where b.key = '${CAL_UK}' and h.name = '${UK_HOLIDAY_CALENDAR}'`)).toBe(1);
    expect(await count('contracts c join holiday_calendars h on h.id = c.holiday_calendar_id', `where c.number like 'CTR-%' and c.name = 'Managed IT Services (UK)' and h.name = '${UK_HOLIDAY_CALENDAR}'`)).toBe(1);
    expect(await count('contracts c join holiday_calendars h on h.id = c.holiday_calendar_id', `where c.number like 'CTR-%' and c.name <> 'Managed IT Services (UK)' and h.name <> '${INDIA_HOLIDAY_CALENDAR}'`)).toBe(0);
    // Software: the renewed Microsoft 365 licence carries the year it started.
    expect(await count('software_licences', "where name like 'Microsoft 365 E3 annual%' and successor_id is not null and name = 'Microsoft 365 E3 annual (200) ' || to_char(start_date, 'YYYY')")).toBe(1);
    expect(await count('software_licences', `where name like 'AutoCAD % seats' and name <> 'AutoCAD ${year} seats'`)).toBe(0);
  });

  it('lets an ABC Manufacturing portal user see only ABC tickets', async () => {
    const abc = await withSystem(async (tx) => (await tx.select({ id: schema.customers.id }).from(schema.customers).where(eq(schema.customers.code, 'ABC')))[0]!);
    const portalUser = await withSystem(async (tx) => (await tx.select({ id: schema.users.id }).from(schema.users).where(and(eq(schema.users.email, 'manish.agarwal@abc-manufacturing.example'), eq(schema.users.userType, 'customer'))))[0]!);
    invalidatePrincipal(portalUser.id);
    const principal = await loadPrincipal(portalUser.id);
    expect(principal?.customerScope).toEqual([abc.id]);
    const page = await runAs(principal!, { requestId: 'demo-seed-test', source: 'ui' }, (ctx) => listTickets(ctx, listQuerySchema.parse({ page: 1, pageSize: 500 })));
    const abcTotal = await count('tickets', `where customer_id = '${abc.id}'`);
    expect(page.total).toBe(abcTotal);
    expect(page.items.length).toBeGreaterThan(30);
    expect(page.items.every((t) => t.customerId === abc.id)).toBe(true);
    // The survey responses are fenced the same way, without engineer or team names.
    const responses = await runAs(principal!, { requestId: 'demo-seed-test', source: 'ui' }, (ctx) => listResponses(ctx, responsesQuery.parse({ page: 1, pageSize: 500, days: 365 })));
    expect(responses.total).toBe(await count('ticket_surveys', `where customer_id = '${abc.id}' and status = 'answered' and answered_at >= now() - interval '365 days'`));
    expect(responses.items.length).toBeGreaterThan(5);
    expect(responses.items.every((r) => r.customerId === abc.id && !('assigneeName' in r) && !('teamName' in r) && !('recipientEmail' in r))).toBe(true);
  });

  it('gives ABC Manufacturing four active sites and the portal home a live customer-audience announcement', async () => {
    const abc = await withSystem(async (tx) => (await tx.select({ id: schema.customers.id }).from(schema.customers).where(eq(schema.customers.code, 'ABC')))[0]!);
    expect(await count('sites', `where customer_id = '${abc.id}' and is_active`)).toBe(4);
    // Pinned for every customer and inside its window, so the Announcements panel of the demo portal home is never empty.
    expect(await count('announcements', "where audience = 'customers' and is_active and cardinality(customer_ids) = 0 and starts_at <= now() and (ends_at is null or ends_at > now())")).toBeGreaterThanOrEqual(1);
  });

  it('gives ABC Manufacturing a resolution compliance donut that is never empty and equals a direct count of the seeded clocks', async () => {
    const abc = await withSystem(async (tx) => (await tx.select({ id: schema.customers.id }).from(schema.customers).where(eq(schema.customers.code, 'ABC')))[0]!);
    const adminUser = await withSystem(async (tx) => (await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'admin@msp.local')))[0]!);
    invalidatePrincipal(adminUser.id);
    const principal = await loadPrincipal(adminUser.id);
    const today = toDay(new Date());
    const w = { from: addDays(today, -29), to: today };
    const r = await runAs(principal!, { requestId: 'demo-seed-test', source: 'ui' }, (ctx) => resolutionCompliance(ctx, { ...w, fence: sql`AND t.customer_id = ${abc.id}::uuid` }));
    // Closed tickets are spread over 120 days and drift with the reset date: no fixed minimum, only "something ended" and the direct count.
    expect(r.met + r.breached).toBeGreaterThanOrEqual(1);
    const win = (col: string) => `${col} >= ('${w.from}'::date)::timestamp at time zone 'UTC' and ${col} < ('${w.to}'::date + interval '1 day')::timestamp at time zone 'UTC'`;
    expect(r.met).toBe(await count('ticket_slas s join tickets t on t.id = s.ticket_id', `where t.customer_id = '${abc.id}' and s.metric = 'resolution' and s.state = 'met' and ${win('s.completed_at')}`));
    expect(r.breached).toBe(await count('ticket_slas s join tickets t on t.id = s.ticket_id', `where t.customer_id = '${abc.id}' and s.metric = 'resolution' and s.state = 'breached' and ${win('s.breached_at')}`));
    expect(r.compliancePct).toBe(Math.round((r.met / (r.met + r.breached)) * 1000) / 10);
  });

  it('gives a field engineer visibility limited to granted customers', async () => {
    const eng = await withSystem(async (tx) => (await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, 'suresh.reddy@msp.local')))[0]!);
    invalidatePrincipal(eng.id);
    const principal = await loadPrincipal(eng.id);
    expect(principal?.customerScope).not.toBe('all');
    expect((principal?.customerScope as string[]).length).toBeGreaterThanOrEqual(4);
    const page = await runAs(principal!, { requestId: 'demo-seed-test', source: 'ui' }, (ctx) => listTickets(ctx, listQuerySchema.parse({ page: 1, pageSize: 500 })));
    expect(page.items.every((t) => (principal!.customerScope as string[]).includes(t.customerId))).toBe(true);
  });

  it('raises its requests on active loaded catalog items, fulfilled by the item\'s team and approved through the item\'s workflow; every customer has an approver', async () => {
    const demoCodes = CUSTOMER_SEEDS.map((c) => `'${c.code}'`).join(', ');
    const demoCustomers = `(select id from customers where code in (${demoCodes}))`;
    const requests = `tickets t join catalog_items i on i.id = t.catalog_item_id`;
    const onDemo = `t.type = 'request' and t.customer_id in ${demoCustomers}`;
    // Every demo request names a catalog item, and an active one.
    expect(await count('tickets t', `where ${onDemo} and t.catalog_item_id is null`)).toBe(0);
    expect(await count(requests, `where ${onDemo} and not i.is_active`)).toBe(0);
    // Thirteen templates, each drawn at least once: eleven loaded defaults of the request master (metadata.system, a master id as key) and two Workplace items.
    const keys = await withSystem(async (tx) => (await tx.execute(sql.raw(`select distinct i.key, (i.metadata->>'system') = 'true' as loaded from ${requests} where ${onDemo}`))).rows as { key: string; loaded: boolean }[]);
    expect(new Set(keys.map((k) => k.key))).toEqual(new Set(REQUEST_TEMPLATES.map((t) => t.catalogKey)));
    expect(keys.filter((k) => k.loaded).length).toBe(11);
    expect(keys.filter((k) => !k.loaded).map((k) => k.key).sort()).toEqual(['new_user', 'software_install']);
    for (const name of ['Create M365 User', 'Create DNS Record', 'Modify Backup Job', 'Compliance Report', 'Mount Hardware', 'Create DR Runbook', 'Schedule Recurring Scan', 'Create CI', 'Activate Firefighter ID']) {
      expect(await count(requests, `where ${onDemo} and i.name = '${name}'`)).toBeGreaterThan(0);
    }
    // The ticket's team is the item's fulfilment team (the request master's assignment group); Workplace items without a team follow the service.
    expect(await count(requests, `where ${onDemo} and i.team_id is not null and t.assigned_team_id is distinct from i.team_id`)).toBe(0);
    expect(await count(requests, `where ${onDemo} and t.assigned_team_id is null`)).toBe(0);
    // Approval follows the item: a request on an item with a workflow carries approval steps and one without carries none;
    // every step is a customer step of the item's workflow, never the service-manager fallback (every demo customer has an approver).
    expect(await count(requests, `where ${onDemo} and i.approval_workflow_id is not null and not exists (select 1 from approvals a where a.ticket_id = t.id)`)).toBe(0);
    expect(await count(requests, `where ${onDemo} and i.approval_workflow_id is null and exists (select 1 from approvals a where a.ticket_id = t.id)`)).toBe(0);
    expect(await count(`approvals a join ${requests}`, `on a.ticket_id = t.id where ${onDemo} and (a.approver_role_key is null or a.approver_role_key not in ('customer_admin', 'customer_approver'))`)).toBe(0);
    expect(await count(`ticket_activities x join ${requests}`, `on x.ticket_id = t.id where ${onDemo} and x.activity_type = 'approval' and (x.data->>'fallback') = 'true'`)).toBe(0);
    expect(await count(requests, `where ${onDemo} and i.approval_workflow_id is not null and t.approval_status is null`)).toBe(0);
    // Forms: a loaded item with a generic form has every required field filled; a form-less item carries the Details field.
    expect(await count(requests, `where ${onDemo} and jsonb_array_length(coalesce(i.form_schema, '[]'::jsonb)) = 0 and coalesce(t.form_data->>'details', '') = ''`)).toBe(0);
    expect(await count(requests, `where ${onDemo} and exists (select 1 from jsonb_array_elements(i.form_schema) f where (f->>'required')::boolean and coalesce(t.form_data->>(f->>'key'), '') = '')`)).toBe(0);
    // An internal item (hidden from the portal) is raised by the desk, never by a customer user.
    expect(await count(`${requests} join users u on u.id = t.created_by`, `where ${onDemo} and not i.portal_visible and u.user_type = 'customer'`)).toBe(0);
    expect(await count(requests, `where ${onDemo} and not i.portal_visible`)).toBeGreaterThan(0);
    // Every live demo customer has at least one active portal user who can approve: an administrator by role or a user given the Customer approver role
    // (the customer being set up is the exception on purpose: its missing approver is a go-live item on its Setup strip).
    const without = await withSystem(async (tx) => (await tx.execute(sql.raw(`select c.code from customers c where c.code in (${demoCodes}) and c.onboarding_completed_at is not null and not exists (select 1 from users u join user_roles ur on ur.user_id = u.id join roles r on r.id = ur.role_id where u.customer_id = c.id and u.user_type = 'customer' and u.status = 'active' and r.key in ('customer_admin', 'customer_approver') and (ur.customer_id is null or ur.customer_id = c.id))`))).rows as { code: string }[]);
    expect(without.map((r) => r.code)).toEqual([]);
  });

  it('activates the 33 non-destructive Low-risk candidate templates as the demo CAB, never the eight destructive ones, raises two standard changes from them and one change on a commercial-first activity routed to the Service Desk', async () => {
    const loaded = `change_templates where key in (${[...CHANGE_TEMPLATE_KEYS].map((k) => `'${k}'`).join(', ')})`;
    const activeKeys = await withSystem(async (tx) => (await tx.execute(sql.raw(`select key from ${loaded} and is_active order by key`))).rows.map((r) => (r as { key: string }).key));
    expect(activeKeys).toEqual([...READY_TO_ACTIVATE_KEYS].sort());
    expect(activeKeys).toHaveLength(33);
    expect(await count(loaded, `and key in (${DESTRUCTIVE_LOW_RISK_KEYS.map((k) => `'${k}'`).join(', ')}) and is_active`)).toBe(0);
    // Every activated template is pre-approved (Low-risk); every Medium-risk proposal stays inactive with its workflow.
    expect(await count(loaded, 'and is_active and not skip_approval')).toBe(0);
    expect(await count(loaded, 'and not is_active')).toBe(CHANGE_TEMPLATE_KEYS.size - 33);
    // The activation is one audited move naming the 33 keys.
    const [audit] = await withSystem(async (tx) => (await tx.execute(sql`select metadata from audit_log where action = 'change_template.bulk_activate' order by occurred_at limit 1`)).rows as { metadata: { count: number; keys: string[] } }[]);
    expect(audit?.metadata.count).toBe(33);
    expect([...(audit?.metadata.keys ?? [])].sort()).toEqual([...READY_TO_ACTIVATE_KEYS].sort());
    // Two standard changes come from activated candidates (Restart Service, Rule Cleanup): classified on the template's activity, pre-approved, scheduled.
    const fromCandidates = await withSystem(async (tx) => (await tx.execute(sql`select tp.key, t.category_id = tp.category_id as same_category, t.subcategory_id = tp.subcategory_id as same_leaf, t.approval_status, s.key as status from change_details d join tickets t on t.id = d.ticket_id join change_templates tp on tp.id = d.template_id join config_options s on s.id = t.status_id where tp.key like 'chg_%' order by tp.key`)).rows as { key: string; same_category: boolean; same_leaf: boolean; approval_status: string | null; status: string }[]);
    expect(fromCandidates.map((r) => r.key)).toEqual(['chg_0050', 'chg_0258']);
    for (const r of fromCandidates) {
      expect(r.same_category).toBe(true);
      expect(r.same_leaf).toBe(true);
      expect(r.approval_status).toBe('not_required');
      expect(r.status).toBe('scheduled');
    }
    // The demo's change templates sit on change activities, one of them the commercial-first licence activation.
    const licence = CHANGE_TEMPLATES.find((t) => t.key === 'fw_licence');
    expect(licence?.path).toEqual(['Network', 'Firewall', 'Activate or Update Licence']);
    const licenceChanges = `tickets t join config_options l on l.id = t.subcategory_id join teams tm on tm.id = t.assigned_team_id where t.type = 'change' and l.key = 'chg_0045'`;
    expect(await count(licenceChanges)).toBeGreaterThan(0);
    // The commercial-first route: a licence change sits on the Service Desk, never on an engineering queue (Q24).
    expect(await count(licenceChanges, "and tm.key <> 'service_desk'")).toBe(0);
  });

  it('gives ABC Manufacturing one customer approver beside the administrator (Pooja with the right, Ritu without, Manish the administrator)', async () => {
    const rolesOf = (email: string) =>
      withSystem(async (tx) =>
        (
          await tx
            .select({ key: schema.roles.key, customerId: schema.userRoles.customerId, userCustomerId: schema.users.customerId })
            .from(schema.users)
            .innerJoin(schema.userRoles, eq(schema.userRoles.userId, schema.users.id))
            .innerJoin(schema.roles, eq(schema.roles.id, schema.userRoles.roleId))
            .where(and(eq(schema.users.email, email), eq(schema.users.userType, 'customer')))
        ).sort((x, y) => x.key.localeCompare(y.key)),
      );
    const pooja = await rolesOf('pooja.deshmukh@abc-manufacturing.example');
    expect(pooja.map((r) => r.key)).toEqual(['customer_approver', 'customer_user']);
    // Both assignments scoped to her own organisation (the fence every approver read applies).
    for (const r of pooja) expect(r.customerId).toBe(r.userCustomerId);
    expect((await rolesOf('ritu.saxena@abc-manufacturing.example')).map((r) => r.key)).toEqual(['customer_user']);
    expect((await rolesOf('manish.agarwal@abc-manufacturing.example')).map((r) => r.key)).toEqual(['customer_admin']);
    // The right is what the eligibility reads: Pooja holds portal:approve for ABC, Ritu does not.
    const principalOf = async (email: string) => {
      const [u] = await withSystem((tx) => tx.select({ id: schema.users.id }).from(schema.users).where(and(eq(schema.users.email, email), eq(schema.users.userType, 'customer'))));
      invalidatePrincipal(u!.id);
      return (await loadPrincipal(u!.id))!;
    };
    const pp = await principalOf('pooja.deshmukh@abc-manufacturing.example');
    expect(pp.customerPermissions.get(pp.customerId!)?.has('portal:approve')).toBe(true);
    expect(pp.customerPermissions.get(pp.customerId!)?.has('portal:manage_users')).toBe(false);
    const rp = await principalOf('ritu.saxena@abc-manufacturing.example');
    expect(rp.customerPermissions.get(rp.customerId!)?.has('portal:approve')).toBe(false);
  });

  it('reports whether this run performed the load', () => {
    expect(typeof seeded).toBe('boolean');
  });
});
