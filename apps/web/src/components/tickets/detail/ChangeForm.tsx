import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Panel } from '../Panel';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { GitBranch, Save, Gavel, CheckCircle2 } from 'lucide-react';
import { changeApprovalMissing, isStandardChange, type EnforcementKey } from '@itsm/shared';
import { Button, Field, Textarea, Select, Input, Badge, MissingLine } from '@/components/ui';
import { useEnforcement, useLookups } from '@/hooks/useLookups';
import { useAuthStore } from '@/stores/auth';
import { fmtDateTime, titleCase, toLocalInput, fromLocalInput } from '@/lib/format';
import { CAB_DECISION_COLORS } from '@/lib/statusColors';
import { changesApi } from '@/components/changes/api';
import { ConflictList } from '@/components/changes/ChangeRiskCard';
import { CabPickerDialog } from '@/components/changes/CabPickerDialog';
import { ticketsApi } from '../api';
import type { ChangeDetails } from '../types';

// The planned window is typed in the viewer's own time zone (datetime-local carries no offset).
const toLocal = (v: string | null | undefined) => toLocalInput(v);
const toIso = fromLocalInput;

/**
 * The texts of the record by group, each with the `enforcement.*` list rule whose value marks it: the assessment texts
 * (14, before approval is requested), the plans (15, before approval and before Scheduled) and the review (22, before
 * Closed; the implementation notes are written by Mark implemented under 21 and shown here).
 */
const TEXT_FIELDS: { key: keyof ChangeDetails; label: string; wide?: boolean; group: 'assessment' | 'plans' | 'review'; rule?: EnforcementKey }[] = [
  { key: 'justification', label: 'Justification', wide: true, group: 'assessment', rule: 'enforcement.change_assessment_required' },
  { key: 'riskAssessment', label: 'Risk assessment', group: 'assessment', rule: 'enforcement.change_assessment_required' },
  { key: 'impactAssessment', label: 'Impact assessment', group: 'assessment', rule: 'enforcement.change_assessment_required' },
  { key: 'implementationPlan', label: 'Implementation plan', group: 'plans', rule: 'enforcement.change_plans_required' },
  { key: 'testPlan', label: 'Test plan', group: 'plans', rule: 'enforcement.change_plans_required' },
  { key: 'backoutPlan', label: 'Backout plan', group: 'plans', rule: 'enforcement.change_plans_required' },
  { key: 'communicationPlan', label: 'Communication plan', group: 'plans', rule: 'enforcement.change_plans_required' },
  { key: 'cabNotes', label: 'CAB notes', wide: true, group: 'review' },
  { key: 'implementationNotes', label: 'Implementation notes', wide: true, group: 'review' },
  { key: 'pirNotes', label: 'Post-implementation review', wide: true, group: 'review', rule: 'enforcement.change_pir_required' },
];

/**
 * The change record: type, risk, window, plans and review notes. While the window or the type is
 * edited the clashes are previewed before Save (the API refuses a window inside a blackout when
 * the blocking setting is on); the CAB row says which meeting the change is on, or offers one.
 * The marks follow the Enforcement group: the assessment texts and the plans the list rules name
 * (`change_assessment_required`, `change_plans_required`), the window (`change_window_before_scheduled`),
 * the review outcome and notes when the review rule holds this change (`change_pir_required`: all, or
 * high_risk on a high-risk change; a standard change is exempt). Each group heading says which move
 * needs it, so the fields read as gates rather than paperwork.
 */
export function ChangeForm({ ticketId, ticketNumber, details, canEdit, customerId, ciIds = [], primaryCiId = null }: { ticketId: string; ticketNumber?: string; details: ChangeDetails | null; canEdit: boolean; customerId?: string; ciIds?: string[]; primaryCiId?: string | null }) {
  const qc = useQueryClient();
  const can = useAuthStore((s) => s.can);
  const { options, lookups } = useLookups();
  const enf = useEnforcement();
  const [f, setF] = useState<Partial<ChangeDetails>>(details ?? {});
  const [dirty, setDirty] = useState(false);
  const [picker, setPicker] = useState(false);
  // The clashes of the window being edited, before it is saved: same preview the create form uses.
  const windowChanged = dirty && ((f.scheduledStart ?? null) !== (details?.scheduledStart ?? null) || (f.scheduledEnd ?? null) !== (details?.scheduledEnd ?? null) || (f.changeType ?? 'normal') !== (details?.changeType ?? 'normal'));
  const previewBody = useMemo(
    () => (canEdit && windowChanged && customerId && f.scheduledStart ? { ticketId, customerId, scheduledStart: new Date(f.scheduledStart).toISOString(), scheduledEnd: f.scheduledEnd ? new Date(f.scheduledEnd).toISOString() : undefined, changeType: f.changeType ?? 'normal', ciIds, primaryCiId } : null),
    [canEdit, windowChanged, customerId, ticketId, f.scheduledStart, f.scheduledEnd, f.changeType, ciIds, primaryCiId],
  );
  const preview = useQuery({ queryKey: ['changes', 'preview', ticketId, previewBody], queryFn: () => changesApi.previewConflicts(previewBody!), enabled: !!previewBody, staleTime: 10_000 });
  const cab = details?.cabMeeting && details.cabMeeting.status !== 'cancelled' ? details.cabMeeting : null;
  const canTable = can('changes:cab') && (!cab || (cab.status === 'closed' && cab.decision !== 'approved'));
  // The CAB takes a change only as ready as an approval request needs it (the API's `assertCabReady`): the assessment texts
  // and the plans (`changeApprovalMissing`, the same labels as the Request approval dialog) and the risk level while
  // `changes.require_assessment_for_approval` is on. Read over the saved record, which is what the API reads.
  const tableMissing = [
    ...changeApprovalMissing(enf, details).flatMap((m) => m.labels),
    ...(lookups?.settings['changes.require_assessment_for_approval'] !== false && !details?.riskLevel ? ['an assessed risk level'] : []),
  ];
  useEffect(() => {
    setF(details ?? {});
    setDirty(false);
  }, [details]);
  const set = (k: keyof ChangeDetails, v: unknown) => {
    setF((s) => ({ ...s, [k]: v }));
    setDirty(true);
  };
  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = { changeType: f.changeType ?? 'normal', riskId: f.riskId ?? null, downtimeExpectedMinutes: f.downtimeExpectedMinutes ?? null, pirOutcome: f.pirOutcome ?? null };
      for (const t of TEXT_FIELDS) body[t.key] = (f[t.key] as string) ?? null;
      for (const k of ['scheduledStart', 'scheduledEnd', 'actualStart', 'actualEnd'] as const) body[k] = f[k] ? new Date(f[k]!).toISOString() : null;
      return ticketsApi.change(ticketId, body);
    },
    onSuccess: () => {
      toast.success('Change details saved');
      setDirty(false);
      qc.invalidateQueries({ queryKey: ['tickets', ticketId] });
      qc.invalidateQueries({ queryKey: ['changes'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });
  // Which marks this change carries: the list rules name the texts; the review rule bites by its value and the risk level, never on a standard change.
  const standard = isStandardChange({ type: 'change', changeType: f.changeType ?? details?.changeType ?? 'normal', changeTemplateId: details?.templateId ?? null });
  const pirValue = enf['enforcement.change_pir_required'];
  const pirRequired = !standard && (pirValue === 'all' || (pirValue === 'high_risk' && details?.riskLevel === 'high'));
  const requiredBy = (rule: EnforcementKey | undefined, key: keyof ChangeDetails): boolean | undefined => {
    if (rule === 'enforcement.change_assessment_required') return (enf[rule] as readonly string[]).includes(key);
    if (rule === 'enforcement.change_plans_required') return (enf[rule] as readonly string[]).includes(key);
    if (rule === 'enforcement.change_pir_required') return pirRequired;
    return undefined;
  };
  const text = (t: (typeof TEXT_FIELDS)[number]) => (
    <Field key={t.key} label={t.label} rule={t.rule} required={t.rule ? requiredBy(t.rule, t.key) : undefined} className={t.wide ? 'sm:col-span-2' : undefined}>
      {canEdit ? <Textarea value={(f[t.key] as string) ?? ''} onChange={(e) => set(t.key, e.target.value)} className="min-h-[64px]" data-testid={`change-${t.key}`} /> : <div className="text-[13px] whitespace-pre-wrap">{(f[t.key] as string) || <span className="text-subtle">—</span>}</div>}
    </Field>
  );
  const dt = (key: 'scheduledStart' | 'scheduledEnd' | 'actualStart' | 'actualEnd', label: string, rule?: EnforcementKey) => (
    <Field key={key} label={label} rule={rule}>
      {canEdit ? <Input type="datetime-local" value={toLocal(f[key])} onChange={(e) => set(key, toIso(e.target.value))} data-testid={`change-${key}`} /> : <div className="text-[13px]">{f[key] ? new Date(f[key]!).toLocaleString() : '—'}</div>}
    </Field>
  );
  const heading = (title: string, when: string) => (
    <div className="sm:col-span-2 flex flex-wrap items-baseline gap-x-2 pt-1">
      <span className="text-[11.5px] uppercase tracking-wide text-subtle font-medium">{title}</span>
      <span className="text-[12px] text-muted">{when}</span>
    </div>
  );
  return (
    <Panel
      title={<span className="inline-flex items-center gap-2"><GitBranch className="h-4 w-4 text-subtle" /> Change record <Badge color={f.changeType === 'emergency' ? 'red' : f.changeType === 'standard' ? 'green' : 'blue'} className="capitalize">{f.changeType ?? 'normal'}</Badge></span>}
      actions={canEdit ? <Button size="sm" icon={<Save className="h-3.5 w-3.5" />} onClick={() => save.mutate()} disabled={!dirty} loading={save.isPending}>Save</Button> : undefined}
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="Change type">
          <Select value={f.changeType ?? 'normal'} disabled={!canEdit} onChange={(e) => set('changeType', e.target.value)} options={[{ value: 'standard', label: 'Standard (pre-approved)' }, { value: 'normal', label: 'Normal' }, { value: 'emergency', label: 'Emergency' }]} />
        </Field>
        <Field label="Risk">
          <Select value={f.riskId ?? ''} disabled={!canEdit} onChange={(e) => set('riskId', e.target.value || null)} placeholder="—" options={options('change_risk').map((o) => ({ value: o.id, label: o.label }))} />
        </Field>
        {dt('scheduledStart', 'Planned start', 'enforcement.change_window_before_scheduled')}
        {dt('scheduledEnd', 'Planned end', 'enforcement.change_window_before_scheduled')}
        {previewBody && (
          <div className="sm:col-span-2" data-testid="window-preview">
            {preview.isFetching && !preview.data ? (
              <div className="text-[12.5px] text-subtle">Checking the window…</div>
            ) : preview.data?.conflicts.length ? (
              <ConflictList conflicts={preview.data.conflicts} />
            ) : preview.data ? (
              <div className="text-[12.5px] text-emerald-700 inline-flex items-center gap-1.5"><CheckCircle2 className="h-3.5 w-3.5" /> No clash with another change or a blackout window.</div>
            ) : null}
          </div>
        )}
        {dt('actualStart', 'Actual start')}
        {dt('actualEnd', 'Actual end')}
        <Field label="Expected downtime (minutes)">
          {canEdit ? <Input type="number" min={0} value={f.downtimeExpectedMinutes ?? ''} onChange={(e) => set('downtimeExpectedMinutes', e.target.value === '' ? null : Number(e.target.value))} /> : <div className="text-[13px]">{f.downtimeExpectedMinutes ?? '—'}</div>}
        </Field>
        <Field label="Review outcome" rule="enforcement.change_pir_required" required={pirRequired} hint={pirRequired ? 'Needed before the change is closed.' : standard ? 'A standard change closes without a review.' : undefined}>
          <Select value={f.pirOutcome ?? ''} disabled={!canEdit} onChange={(e) => set('pirOutcome', e.target.value || null)} placeholder="—" options={[{ value: 'successful', label: 'Successful' }, { value: 'successful_with_issues', label: 'Successful with issues' }, { value: 'failed', label: 'Failed' }, { value: 'backed_out', label: 'Backed out' }]} data-testid="change-pirOutcome" />
        </Field>
        {save.isError && <div className="sm:col-span-2 text-[12.5px] text-red-700" role="alert" data-testid="change-save-error">{(save.error as Error).message}</div>}
        <div className="sm:col-span-2 flex flex-wrap items-center gap-2 rounded-md border border-default bg-surface-2 px-3 py-2 text-[12.5px]" data-testid="change-cab-row">
          <Gavel className="h-3.5 w-3.5 text-subtle shrink-0" />
          {cab ? (
            <>
              <span className="text-muted">CAB:</span>
              <Link to={`/operations/cab/${cab.id}`} className="font-medium text-brand-700 hover:underline">{cab.title}</Link>
              <span className="text-muted">· {fmtDateTime(cab.scheduledAt)}</span>
              <Badge color={CAB_DECISION_COLORS[cab.decision] ?? 'slate'} dot>{titleCase(cab.decision)}</Badge>
              {cab.notes && <span className="text-muted truncate max-w-full" title={cab.notes}>· {cab.notes}</span>}
            </>
          ) : (
            <span className="text-muted">Not on a CAB agenda</span>
          )}
          {canTable && (
            <span className="ml-auto flex flex-col items-end gap-1">
              <Button size="sm" variant="outline" onClick={() => setPicker(true)} disabled={tableMissing.length > 0} data-testid="change-cab-add">Add to a CAB meeting…</Button>
              <MissingLine items={tableMissing} testId="change-cab-missing" />
            </span>
          )}
        </div>
        {heading('Assessment', 'before approval is requested')}
        {TEXT_FIELDS.filter((t) => t.group === 'assessment').map(text)}
        {heading('Plans', 'before approval is requested and before the change is scheduled')}
        {TEXT_FIELDS.filter((t) => t.group === 'plans').map(text)}
        {heading('Review', pirRequired ? 'the implementation notes are written by Mark implemented; the review before the change is closed' : 'the implementation notes are written by Mark implemented')}
        {TEXT_FIELDS.filter((t) => t.group === 'review').map(text)}
      </div>
      <CabPickerDialog open={picker} onClose={() => setPicker(false)} ticketId={ticketId} ticketNumber={ticketNumber} />
    </Panel>
  );
}
