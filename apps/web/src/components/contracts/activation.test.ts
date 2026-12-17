import { describe, expect, it } from 'vitest';
import { enforcementOf } from '@itsm/shared';
import { activationMissing } from './activation';

const enf = enforcementOf({});
const relaxed = enforcementOf({ 'enforcement.contract_services_required': false, 'enforcement.contract_sla_required': false, 'enforcement.contract_support_hours_required': false });

describe('activationMissing', () => {
  it('names services and the SLA policy of an empty draft', () => {
    expect(activationMissing({ slaPolicyId: null, supportHoursCalendarId: null, services: [], policyIs24x7: null }, enf)).toEqual(['services', 'SLA policy']);
  });
  it('asks for support hours only under a business-hours policy', () => {
    const base = { supportHoursCalendarId: null, services: [{ serviceId: 's1' }] };
    expect(activationMissing({ ...base, slaPolicyId: 'p', policyIs24x7: false }, enf)).toEqual(['support hours']);
    expect(activationMissing({ ...base, slaPolicyId: 'p', policyIs24x7: true }, enf)).toEqual([]);
    expect(activationMissing({ ...base, slaPolicyId: 'p', supportHoursCalendarId: 'c', policyIs24x7: false }, enf)).toEqual([]);
  });
  it('accepts per-service SLA policies in place of the contract default', () => {
    expect(activationMissing({ slaPolicyId: null, supportHoursCalendarId: null, services: [{ serviceId: 's1', slaPolicyId: 'p' }], policyIs24x7: null }, enf)).toEqual([]);
  });
  it('is silent when the rules are relaxed', () => {
    expect(activationMissing({ slaPolicyId: null, supportHoursCalendarId: null, services: [], policyIs24x7: null }, relaxed)).toEqual([]);
  });
});
