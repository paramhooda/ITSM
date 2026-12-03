import { DateTime } from 'luxon';
import type { Tx } from '@/db/client';
import { createOverride, createPolicy, createRota, setTeamPolicy } from '@/modules/oncall/service';
import { ctxFor, principalOf, user, type DemoState } from './state';

/**
 * On-call cover for the six teams that run shifts (the NOC, the SOC, the service
 * desk, the Network, Network Security & Firewall and Server & Virtualization
 * teams): one weekly rota per team whose participants are the team's engineers,
 * a second NOC rota for the manager escalation, one cover override for the NOC
 * this week, and two escalation policies (infrastructure and security P1 pages)
 * set as the teams' defaults. Written through the on-call service so the audit
 * trail reads like production; the NOC and SOC dashboards' on-call panels, the
 * shift handover digest and the operations briefing read these rows.
 */

const WEEK_START = () => DateTime.now().setZone('Asia/Kolkata').startOf('week').toISODate()!;

interface RotaSeed {
  teamKey: string;
  managerKey: string;
  name: string;
  description: string;
  participantKeys: string[];
  sortOrder?: number;
}

const ROTAS: RotaSeed[] = [
  { teamKey: 'noc', managerKey: 'rajesh', name: 'NOC on call', description: 'First call for infrastructure P1 and P2 pages outside the day shift; hands over on Monday 09:00.', participantKeys: ['priya', 'arjun', 'deepak'] },
  { teamKey: 'noc', managerKey: 'rajesh', name: 'NOC manager escalation', description: 'Second step of the infrastructure page when the on-call engineer does not acknowledge.', participantKeys: ['rajesh'], sortOrder: 10 },
  { teamKey: 'network', managerKey: 'rajesh', name: 'Network on call', description: 'Network engineer reachable for WAN, LAN and wireless P1s.', participantKeys: ['arvind', 'priya'] },
  { teamKey: 'network_security', managerKey: 'rajesh', name: 'Firewall on call', description: 'Firewall and VPN engineer for perimeter incidents and emergency rule changes.', participantKeys: ['kavya', 'priya'] },
  { teamKey: 'infra', managerKey: 'rajesh', name: 'Server & Virtualization on call', description: 'Server, hypervisor and identity engineer for hosting P1s.', participantKeys: ['arjun', 'deepak'] },
  { teamKey: 'soc', managerKey: 'sneha', name: 'SOC analyst on call', description: 'SOC L2 for security incidents escalated by the night analyst.', participantKeys: ['karan', 'fatima'] },
  { teamKey: 'service_desk', managerKey: 'ananya', name: 'Service desk out of hours', description: 'Desk engineer reachable for customer escalations between the night and morning shifts.', participantKeys: ['rohan', 'meera'] },
];

export async function seedOnCall(state: DemoState, tx: Tx) {
  const { refs, now } = state;
  const startDate = WEEK_START();
  let rotas = 0;
  let nocRotaId: string | null = null;
  for (const r of ROTAS) {
    const ctx = ctxFor(state, tx, principalOf(state, r.managerKey));
    const rota = await createRota(ctx, {
      teamId: refs.team(r.teamKey),
      name: r.name,
      description: r.description,
      timezone: 'Asia/Kolkata',
      rotation: 'weekly',
      handoffTime: '09:00',
      startDate,
      sortOrder: r.sortOrder ?? 0,
      participants: r.participantKeys.map((k) => user(state, k).id),
    });
    if (r.teamKey === 'noc' && !r.sortOrder) nocRotaId = rota.id;
    rotas++;
  }
  // Leave cover on the NOC rota: Deepak covers tomorrow evening, asked for by the NOC manager.
  if (nocRotaId) {
    const startsAt = DateTime.fromJSDate(now).setZone('Asia/Kolkata').plus({ days: 1 }).set({ hour: 18, minute: 0, second: 0, millisecond: 0 });
    await createOverride(ctxFor(state, tx, principalOf(state, 'rajesh')), { rotaId: nocRotaId, userId: user(state, 'deepak').id, startsAt: startsAt.toJSDate(), endsAt: startsAt.plus({ hours: 6 }).toJSDate(), reason: 'Leave cover (medical appointment)' });
  }
  // Escalation policies: whoever is on call, then the team manager, repeated once; the acknowledging engineer takes an unassigned ticket.
  const infraCtx = ctxFor(state, tx, principalOf(state, 'rajesh'));
  const infraPolicy = await createPolicy(infraCtx, {
    name: 'Infrastructure P1 page',
    description: 'On-call engineer over WhatsApp and in-app for 10 minutes, then the team manager by every channel for 15; the whole list runs twice.',
    steps: [
      { target: 'oncall', channels: ['whatsapp', 'in_app'], timeoutMinutes: 10 },
      { target: 'manager', channels: ['whatsapp', 'email', 'in_app'], timeoutMinutes: 15 },
    ],
    repeatCount: 1,
    assignOnAck: true,
  });
  for (const key of ['noc', 'network', 'network_security', 'infra', 'storage', 'database', 'cloud']) await setTeamPolicy(infraCtx, refs.team(key), infraPolicy.id);
  const socCtx = ctxFor(state, tx, principalOf(state, 'sneha'));
  const socPolicy = await createPolicy(socCtx, {
    name: 'Security incident page',
    description: 'SOC on-call analyst for 10 minutes, then the SOC manager; a security incident is never left unacknowledged.',
    steps: [
      { target: 'oncall', channels: ['whatsapp', 'in_app', 'email'], timeoutMinutes: 10 },
      { target: 'manager', channels: ['whatsapp', 'email', 'in_app'], timeoutMinutes: 10 },
    ],
    repeatCount: 2,
    assignOnAck: true,
  });
  await setTeamPolicy(socCtx, refs.team('soc'), socPolicy.id);
  state.counts.oncallRotas = rotas;
  state.counts.escalationPolicies = 2;
}
