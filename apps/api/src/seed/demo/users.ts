import { eq, sql } from 'drizzle-orm';
import type { Tx } from '@/db/client';
import { schema } from '@/db/client';
import type { DemoState, DemoUser } from './state';

export const DEMO_PASSWORD = 'Demo@12345';

interface UserSeed {
  key: string;
  name: string;
  email: string;
  roleKey: string;
  teamKeys: string[];
  title: string;
  phone: string;
  timezone?: string;
}

export const MSP_USERS: UserSeed[] = [
  { key: 'ananya', name: 'Ananya Krishnan', email: 'ananya.krishnan@msp.local', roleKey: 'service_manager', teamKeys: ['service_desk'], title: 'Service Delivery Manager', phone: '+91 98100 11001' },
  { key: 'vikram', name: 'Vikram Mehta', email: 'vikram.mehta@msp.local', roleKey: 'account_manager', teamKeys: [], title: 'Account Manager', phone: '+91 98100 11002' },
  { key: 'rajesh', name: 'Rajesh Kumar', email: 'rajesh.kumar@msp.local', roleKey: 'noc_manager', teamKeys: ['noc', 'network', 'infra'], title: 'NOC Manager', phone: '+91 98100 11003' },
  { key: 'priya', name: 'Priya Sharma', email: 'priya.sharma@msp.local', roleKey: 'noc_engineer', teamKeys: ['noc', 'network', 'network_security'], title: 'Senior NOC Engineer (Network)', phone: '+91 98100 11004' },
  { key: 'arjun', name: 'Arjun Nair', email: 'arjun.nair@msp.local', roleKey: 'noc_engineer', teamKeys: ['noc', 'infra', 'storage', 'database', 'sap'], title: 'Senior Engineer (Servers & Storage)', phone: '+91 98100 11005' },
  { key: 'deepak', name: 'Deepak Verma', email: 'deepak.verma@msp.local', roleKey: 'noc_engineer', teamKeys: ['noc', 'cloud', 'infra', 'storage', 'm365', 'sap'], title: 'NOC Engineer (Cloud & Virtualization)', phone: '+91 98100 11006' },
  { key: 'sneha', name: 'Sneha Iyer', email: 'sneha.iyer@msp.local', roleKey: 'soc_manager', teamKeys: ['soc'], title: 'SOC Manager', phone: '+91 98100 11007' },
  { key: 'karan', name: 'Karan Malhotra', email: 'karan.malhotra@msp.local', roleKey: 'soc_analyst', teamKeys: ['soc', 'network_security'], title: 'SOC Analyst L2', phone: '+91 98100 11008' },
  { key: 'fatima', name: 'Fatima Siddiqui', email: 'fatima.siddiqui@msp.local', roleKey: 'soc_analyst', teamKeys: ['soc'], title: 'SOC Analyst L1', phone: '+91 98100 11009' },
  { key: 'rohan', name: 'Rohan Desai', email: 'rohan.desai@msp.local', roleKey: 'service_desk', teamKeys: ['service_desk'], title: 'Service Desk Engineer', phone: '+91 98100 11010' },
  { key: 'meera', name: 'Meera Pillai', email: 'meera.pillai@msp.local', roleKey: 'service_desk', teamKeys: ['service_desk', 'm365'], title: 'Service Desk Engineer', phone: '+91 98100 11011' },
  { key: 'suresh', name: 'Suresh Reddy', email: 'suresh.reddy@msp.local', roleKey: 'engineer', teamKeys: ['field'], title: 'Field Engineer (North)', phone: '+91 98100 11012' },
  { key: 'amit', name: 'Amit Joshi', email: 'amit.joshi@msp.local', roleKey: 'engineer', teamKeys: ['field'], title: 'Field Engineer (West)', phone: '+91 98100 11013' },
  { key: 'neha', name: 'Neha Gupta', email: 'neha.gupta@msp.local', roleKey: 'engineer', teamKeys: ['field'], title: 'Field Engineer (South)', phone: '+91 98100 11014' },
  { key: 'daniel', name: 'Daniel Fernandes', email: 'daniel.fernandes@msp.local', roleKey: 'cmdb_admin', teamKeys: ['infra'], title: 'CMDB & Asset Administrator', phone: '+91 98100 11015' },
  { key: 'lakshmi', name: 'Lakshmi Narayanan', email: 'lakshmi.narayanan@msp.local', roleKey: 'contract_admin', teamKeys: [], title: 'Contracts Administrator', phone: '+91 98100 11016' },
  { key: 'sarah', name: 'Sarah Thompson', email: 'sarah.thompson@msp.local', roleKey: 'management', teamKeys: [], title: 'Head of Managed Services', phone: '+44 20 7946 0101', timezone: 'Europe/London' },
  { key: 'nikhil', name: 'Nikhil Bose', email: 'nikhil.bose@msp.local', roleKey: 'auditor', teamKeys: [], title: 'Internal Auditor', phone: '+91 98100 11018' },
  // The per-domain teams of the catalog defaults (Network, Network Security & Firewall, Storage/Backup/DR, Database, Microsoft 365, SAP Basis, MFT) each get a lead who works their queue;
  // SAP Basis, which carries the demo's firefighter requests, also has the server and the cloud engineer (the SAP landscape runs on their hosts).
  { key: 'arvind', name: 'Arvind Menon', email: 'arvind.menon@msp.local', roleKey: 'noc_engineer', teamKeys: ['network'], title: 'Network Engineer (Routing & Wireless)', phone: '+91 98100 11019' },
  { key: 'kavya', name: 'Kavya Raghavan', email: 'kavya.raghavan@msp.local', roleKey: 'noc_engineer', teamKeys: ['network_security'], title: 'Firewall & Network Security Engineer', phone: '+91 98100 11020' },
  { key: 'tarun', name: 'Tarun Bhatt', email: 'tarun.bhatt@msp.local', roleKey: 'noc_engineer', teamKeys: ['storage', 'cloud', 'database'], title: 'Storage & Backup Engineer', phone: '+91 98100 11021' },
  { key: 'nandini', name: 'Nandini Chandrasekhar', email: 'nandini.chandrasekhar@msp.local', roleKey: 'noc_engineer', teamKeys: ['database', 'sap'], title: 'Database Administrator', phone: '+91 98100 11022' },
  { key: 'joseph', name: 'Joseph Mathew', email: 'joseph.mathew@msp.local', roleKey: 'noc_engineer', teamKeys: ['m365', 'mft', 'cloud'], title: 'Collaboration Engineer (Microsoft 365)', phone: '+91 98100 11023' },
];

/**
 * People who opted in to WhatsApp and verified their number (normalised, so the
 * stored value is the E.164 form the channel uses), with a few categories switched
 * off so the preference matrix is not uniform. Nobody is linked for the WhatsApp
 * assistant: that flag stays absent.
 */
const WHATSAPP_DEMO: { key: string; phone: string; notifications: Record<string, { email?: boolean; whatsapp?: boolean }> }[] = [
  { key: 'rajesh', phone: '+919810011003', notifications: { handover: { email: false }, feedback: { email: false } } },
  { key: 'priya', phone: '+919810011004', notifications: { contracts: { email: false }, tickets: { whatsapp: false } } },
  { key: 'ananya', phone: '+919810011001', notifications: { tickets: { email: false }, reports: { email: false } } },
  { key: 'sneha', phone: '+919810011007', notifications: { contracts: { email: false, whatsapp: false } } },
  { key: 'suresh', phone: '+919810011012', notifications: { closure: { whatsapp: false } } },
];

/**
 * Team managers (team key → user key), one for each of the thirteen default teams:
 * the NOC manager is accountable for every infrastructure queue, the SOC manager
 * for the SOC and the service delivery manager for the desk and the field team
 * (field engineers see only the customers they are assigned to, so the field
 * lead is the senior engineer, not the escalation point). The ticket phase takes
 * a ticket's manager (the escalation point, who assigns and reviews) from here.
 */
export const TEAM_MANAGERS: Record<string, string> = {
  service_desk: 'ananya',
  noc: 'rajesh', network: 'rajesh', network_security: 'rajesh', infra: 'rajesh', storage: 'rajesh', database: 'rajesh', cloud: 'rajesh', m365: 'rajesh', sap: 'rajesh', mft: 'rajesh',
  soc: 'sneha',
  field: 'ananya',
};

/** Team leads (team key → user key): the senior engineer of the queue, starred on the Teams page; a member of the team. */
export const TEAM_LEADS: Record<string, string> = {
  service_desk: 'ananya', noc: 'rajesh', network: 'arvind', network_security: 'kavya', soc: 'sneha', infra: 'arjun', storage: 'tarun', database: 'nandini', cloud: 'deepak', m365: 'joseph', sap: 'nandini', mft: 'joseph', field: 'suresh',
};

export async function seedUsers(state: DemoState, tx: Tx, passwordHash: string) {
  const { refs } = state;
  const rows = await tx
    .insert(schema.users)
    .values(
      MSP_USERS.map((u) => ({
        email: u.email,
        name: u.name,
        phone: u.phone,
        title: u.title,
        userType: 'msp' as const,
        status: 'active' as const,
        timezone: u.timezone ?? 'Asia/Kolkata',
        passwordHash,
        passwordChangedAt: state.now,
        lastLoginAt: new Date(state.now.getTime() - state.rng.int(1, 72) * 3_600_000),
      })),
    )
    .returning({ id: schema.users.id, email: schema.users.email });
  const idByEmail = new Map(rows.map((r) => [r.email, r.id]));
  for (const u of MSP_USERS) {
    const id = idByEmail.get(u.email)!;
    const du: DemoUser = { key: u.key, id, name: u.name, email: u.email, roleKey: u.roleKey, teamKeys: u.teamKeys, title: u.title };
    state.users.set(u.key, du);
  }
  await tx.insert(schema.userRoles).values(MSP_USERS.map((u) => ({ userId: state.users.get(u.key)!.id, roleId: refs.role(u.roleKey), customerId: null, createdBy: state.admin.id })));
  const members = MSP_USERS.flatMap((u) => u.teamKeys.map((t) => ({ teamId: refs.team(t), userId: state.users.get(u.key)!.id, isLead: TEAM_LEADS[t] === u.key })));
  await tx.insert(schema.teamMembers).values(members).onConflictDoNothing();
  for (const [teamKey, userKey] of Object.entries(TEAM_MANAGERS)) {
    await tx.update(schema.teams).set({ managerUserId: state.users.get(userKey)!.id, updatedAt: state.now }).where(eq(schema.teams.id, refs.team(teamKey)));
  }
  const thirtyDaysAgo = new Date(state.now.getTime() - 30 * 86_400_000);
  for (const w of WHATSAPP_DEMO) {
    await tx
      .update(schema.users)
      .set({ phone: w.phone, whatsappOptIn: true, whatsappOptedInAt: thirtyDaysAgo, whatsappVerifiedAt: thirtyDaysAgo, preferences: sql`${schema.users.preferences} || ${JSON.stringify({ notifications: w.notifications })}::jsonb`, updatedAt: state.now })
      .where(eq(schema.users.id, state.users.get(w.key)!.id));
  }
  state.counts.whatsappVerified = (state.counts.whatsappVerified ?? 0) + WHATSAPP_DEMO.length;
  state.counts.users = (state.counts.users ?? 0) + rows.length;
}
