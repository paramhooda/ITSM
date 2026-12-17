import { useQuery } from '@tanstack/react-query';
import { portalApi, pk } from './api';

/**
 * Whether the organisation's portal refuses mutations (`GET /portal/me` → `onboarding.mutationsRefused`: the customer is
 * not live yet under `customer_live_before_tickets`). Every door to the ticket form reads it, so nobody fills a form the
 * API will refuse on submit: the shell's Raise a ticket, the Services tiles, the inventory's Report an issue and the form.
 */
export function usePortalMutationsRefused(): boolean {
  const me = useQuery({ queryKey: pk.me, queryFn: portalApi.me, staleTime: 60_000 });
  return !!me.data?.onboarding?.mutationsRefused;
}
