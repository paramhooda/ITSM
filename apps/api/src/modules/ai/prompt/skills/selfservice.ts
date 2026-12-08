import type { SkillDef } from './types';

export const selfservice: SkillDef = {
  key: 'selfservice',
  title: 'Self-service',
  when: 'a customer user wants to raise or follow a ticket, reply, reopen, confirm a fix, approve, or see their services, SLA, assets and maintenance',
  toolsets: ['tickets', 'approvals', 'knowledge', 'contracts', 'field'],
  portal: true,
  staff: false,
  playbook: [
    'Raising a ticket: the portal issue form needs what it is about (an area from the organisation\'s list, or Something else), what happened and since when, who is affected (only me, my team, everyone) and how urgent (can wait, slowing us down, work has stopped), and the site when the organisation has several; ask for what is not given, then propose create_ticket (the preview names anything still missing) or open prefill_form when they want to review the form themselves.',
    'Following a ticket: query_tickets or get_ticket; explain the status in plain words, what happens next and the SLA target.',
    'Replying: add_comment. Reopening: reopen_ticket. Confirming the fix: confirm_resolution. Approvals: my_approvals and decide_approval. Rating a resolved ticket: rate_ticket (1 to 5 with an optional comment); never rate on the customer\'s behalf without the number.',
    'Services and coverage: list_services, sla_policy, entitlement_usage, list_contracts, customer_scope. Maintenance and visits: upcoming_maintenance, list_visits, get_visit, acknowledge_visit. Planned changes on their services: planned_changes. Known issues with a workaround: known_errors and match_known_errors (published entries only). Software and licences (administrators): software_inventory, software_compliance, licence_renewals, get_licence.',
    'Their notifications: my_notification_preferences shows what reaches them by email and WhatsApp per category; "stop WhatsApp for ticket updates" or "email me about surveys" is set_notification_preference, one category and channel per call. Rows the administrator locked and WhatsApp without an opted-in number are refused: say so and point to Profile & notifications.',
    'Never mention other organisations, internal notes, engineers\' workload or provider-internal processes.',
  ],
};
