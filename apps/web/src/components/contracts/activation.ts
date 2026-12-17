import { enforcementIsRelaxed, type Enforcement } from '@itsm/shared';

/** What the contract form knows about its draft, enough to say what activation will refuse. */
export interface ActivationInput {
  slaPolicyId: string | null;
  supportHoursCalendarId: string | null;
  /** Covered services (ids are enough); per-service SLA policies satisfy the SLA rule as the API does. */
  services: { serviceId: string; slaPolicyId?: string | null }[];
  /** Whether the chosen policy runs round the clock (null while unknown or when no policy is chosen). */
  policyIs24x7: boolean | null;
}

/**
 * The fields `POST /contracts/:id/activate` will refuse on, in the registry's words (`ENFORCEMENT_FIELD_LABELS` order is
 * the API's: services, SLA policy, support hours). Pure, so the form, the stepper and the Activate button agree, and the
 * test can pin the conditional hours rule: a 24x7 policy needs no support hours.
 */
export function activationMissing(d: ActivationInput, enf: Enforcement): string[] {
  const out: string[] = [];
  if (!enforcementIsRelaxed('enforcement.contract_services_required', enf['enforcement.contract_services_required']) && d.services.length === 0) out.push('services');
  const slaCovered = !!d.slaPolicyId || (d.services.length > 0 && d.services.every((s) => !!s.slaPolicyId));
  if (!enforcementIsRelaxed('enforcement.contract_sla_required', enf['enforcement.contract_sla_required']) && !slaCovered) out.push('SLA policy');
  const hoursNeeded = !!d.slaPolicyId && d.policyIs24x7 === false;
  if (!enforcementIsRelaxed('enforcement.contract_support_hours_required', enf['enforcement.contract_support_hours_required']) && hoursNeeded && !d.supportHoursCalendarId) out.push('support hours');
  return out;
}
