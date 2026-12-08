import type { TicketType, WaitingOn } from './constants.js';
import { DOMAINS } from './constants.js';
import type { SlaOutcome } from './sla.js';

/**
 * The one way a dashboard number becomes a link: every tile, chart segment,
 * breakdown row and panel "View all" builds its `/tickets?…` link through
 * `ticketListPath`, carrying the exact predicates its number was counted
 * with (customer scope, domain, type, SLA state, period as a created or
 * resolved range), so the list it opens shows the same number. The keys are
 * the ticket list page's own URL keys (`apps/web/src/components/tickets/listQuery.ts`
 * turns them into API parameters), never the legacy `open=true` / `mine=true`
 * aliases.
 */
export type TicketLinkDomain = 'soc' | 'amc' | 'noc' | 'not_soc';
export type TicketLinkStatus = 'open' | 'any' | 'resolved';
export type TicketLinkSla = 'breached' | 'at_risk' | 'ok';
export type TicketLinkAssignee = 'me' | 'unassigned' | 'watching' | (string & {});

export interface TicketListLink {
  customerId?: string | null;
  type?: TicketType | null;
  /** `not_soc` is every domain but security: what the NOC dashboard and staff without `soc:read` count. */
  domain?: TicketLinkDomain | null;
  /** `open` is the page default (new, open and pending); `any` lifts the status filter; `resolved` is the resolved category only. */
  status?: TicketLinkStatus | null;
  /** An explicit list of status categories (`resolved,closed` for the tickets still to rate); when set it wins over `status`. */
  statusCategories?: string[] | null;
  sla?: TicketLinkSla | TicketLinkSla[] | null;
  breachRisk?: 'high' | 'medium' | 'low' | null;
  /** `me`, `unassigned`, `watching` or a user id. */
  assignee?: TicketLinkAssignee | null;
  teamId?: string | string[] | null;
  priorityIds?: string[] | null;
  severityIds?: string[] | null;
  statusIds?: string[] | null;
  /**
   * Who an open ticket waits on (`tickets.pending_waiting_on`): `customer` is the one
   * word for "waiting on the customer" (a reply or an approval addressed to the
   * organisation) on every surface; the other values are staff-only pills. A list
   * of values is allowed on the staff list; the portal accepts `customer` alone.
   */
  waitingOn?: WaitingOn | WaitingOn[] | null;
  categoryId?: string | null;
  serviceId?: string | null;
  siteId?: string | null;
  csat?: 'rated' | 'low' | 'pending' | 'unrated' | null;
  knownError?: boolean | null;
  isMajor?: boolean | null;
  /** Only tickets whose leaf is a catalog's `Other` (the taxonomy review loop: the Overview's count line and the list's "Classified as Other" chip). */
  other?: boolean | null;
  /** Only tickets classified to an area alone (`category_id` is a classification root): the Overview's "Classified to area only" count and the "{root} (no category)" drill-down rows. */
  areaOnly?: boolean | null;
  /** Period bounds as YYYY-MM-DD days (inclusive) or timestamps. */
  createdFrom?: string | null;
  createdTo?: string | null;
  resolvedFrom?: string | null;
  resolvedTo?: string | null;
  /**
   * The outcome of the ticket's resolution clock (`met` or `breached`) with the
   * window it ended in (`completed_at` for met, `breached_at` for breached), as
   * YYYY-MM-DD days: the doors of the SLA compliance donut. The window needs the
   * outcome; the list refuses the window on its own.
   */
  slaOutcome?: SlaOutcome | null;
  slaEndedFrom?: string | null;
  slaEndedTo?: string | null;
}

/** The ticket list page's default status filter (the "All open" root of its breadcrumb). */
export const TICKET_LIST_OPEN_CATEGORIES = 'new,open,pending';

const NOT_SOC = DOMAINS.filter((d) => d !== 'soc').join(',');
const list = (v: string | string[] | null | undefined): string | undefined => (Array.isArray(v) ? (v.length ? v.join(',') : undefined) : v || undefined);

/** The query string (no leading `?`) for a ticket list link; empty for the default list. Keys come out in a fixed order so two equal links are the same string. */
export function ticketListQuery(link: TicketListLink): string {
  const p = new URLSearchParams();
  const put = (k: string, v: string | undefined | null) => {
    if (v) p.set(k, v);
  };
  put('customerId', link.customerId);
  put('type', link.type);
  if (link.domain) put('domain', link.domain === 'not_soc' ? NOT_SOC : link.domain);
  if (link.statusCategories?.length) put('statusCategory', list(link.statusCategories));
  else if (link.status === 'any') put('statusCategory', 'any');
  else if (link.status === 'resolved') put('statusCategory', 'resolved');
  // `open` (and unset) is the page default: nothing to carry.
  put('statusId', list(link.statusIds));
  put('waitingOn', list(link.waitingOn));
  put('slaState', list(link.sla));
  put('breachRisk', link.breachRisk);
  put('assignee', link.assignee);
  put('teamId', list(link.teamId));
  put('priorityId', list(link.priorityIds));
  put('securitySeverityId', list(link.severityIds));
  put('categoryId', link.categoryId);
  put('serviceId', link.serviceId);
  put('siteId', link.siteId);
  put('csat', link.csat);
  if (link.knownError) put('knownError', 'true');
  if (link.isMajor) put('isMajor', 'true');
  if (link.other) put('other', 'true');
  if (link.areaOnly) put('areaOnly', 'true');
  put('createdFrom', link.createdFrom);
  put('createdTo', link.createdTo);
  put('resolvedFrom', link.resolvedFrom);
  put('resolvedTo', link.resolvedTo);
  put('slaOutcome', link.slaOutcome);
  put('slaEndedFrom', link.slaEndedFrom);
  put('slaEndedTo', link.slaEndedTo);
  return p.toString();
}

/** `/tickets?…` for a link (just `/tickets` for the default list). */
export function ticketListPath(link: TicketListLink): string {
  const q = ticketListQuery(link);
  return q ? `/tickets?${q}` : '/tickets';
}

/**
 * The keys the customer portal's ticket list accepts (`/portal/tickets`, its
 * route schema and `GET /portal/tickets/stats`). A link into the portal emits
 * only these: a staff-only key (customer, domain, team, assignee, risk, major,
 * known error, severity, category) would be dropped by the route's schema while
 * the breadcrumb still showed it, so the whitelist makes the leak impossible and
 * lets the guard test reason about one key set. `waitingOn` is portal-safe for the
 * value `customer` only (what waits on the organisation); a supplier, change,
 * agreement or internal wait is the desk's business and the portal route refuses it.
 */
export const PORTAL_TICKET_LINK_KEYS = ['type', 'statusCategory', 'statusId', 'waitingOn', 'priorityId', 'siteId', 'serviceId', 'slaState', 'csat', 'createdFrom', 'createdTo', 'resolvedFrom', 'resolvedTo', 'slaOutcome', 'slaEndedFrom', 'slaEndedTo'] as const;
export type PortalTicketLinkKey = (typeof PORTAL_TICKET_LINK_KEYS)[number];

/** The query string of a portal ticket list link: the same keys in the same fixed order as `ticketListQuery`, restricted to the portal-safe set. */
export function portalTicketListQuery(link: TicketListLink): string {
  const allowed = new Set<string>(PORTAL_TICKET_LINK_KEYS);
  const p = new URLSearchParams();
  new URLSearchParams(ticketListQuery(link)).forEach((v, k) => {
    if (!allowed.has(k)) return;
    if (k === 'waitingOn' && v !== 'customer') return;
    p.set(k, v);
  });
  return p.toString();
}

/** `/portal/tickets?…` for a link (just `/portal/tickets` for the organisation's open tickets). */
export function portalTicketListPath(link: TicketListLink): string {
  const q = portalTicketListQuery(link);
  return q ? `/portal/tickets?${q}` : '/portal/tickets';
}
