import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Building2, User, Workflow, UserX } from 'lucide-react';
import { changeApprovalMissing } from '@itsm/shared';
import { Dialog, Button, Field, MissingLine, Select, Textarea, Input } from '@/components/ui';
import { get } from '@/api/client';
import { useEnforcement, useEngineers, useLookups } from '@/hooks/useLookups';
import { useAuthStore } from '@/stores/auth';
import { cn } from '@/lib/utils';
import { EntityPicker, type PickerItem } from '../EntityPicker';
import type { RequestApprovalBody, TicketDetail } from '../types';

type ApproverKind = 'customer' | 'person' | 'workflow';
const KINDS: { value: ApproverKind; label: string; hint: string; icon: typeof Building2 }[] = [
  { value: 'customer', label: "The customer's approver", hint: 'Anyone who may approve for the organisation; its named approvers are listed below.', icon: Building2 },
  { value: 'person', label: 'A person', hint: "One search over the engineers directory and the customer's portal users.", icon: User },
  { value: 'workflow', label: 'A workflow', hint: 'Sequential steps (roles, teams, people) as the administrator defined them.', icon: Workflow },
];

interface CustomerUser {
  id: string;
  name: string;
  email: string | null;
  status: string;
  canApprove: boolean;
}
interface WorkflowRow {
  id: string;
  name: string;
  description?: string | null;
  isActive: boolean;
}

const dateInput = (d: Date) => d.toISOString().slice(0, 10);
/** Today plus `days`, as the dialog's default due date (`approvals.default_due_days`). */
export const defaultDueDate = (days: number, now = new Date()) => dateInput(new Date(now.getTime() + Math.max(0, days) * 86_400_000));

/**
 * Asking for an approval from the record, on any ticket type: who approves (the customer's approver, a person, a
 * workflow), what needs approving (3-2000 characters) and by when (today plus `approvals.default_due_days`). Builds the
 * body of `POST /tickets/:id/request-approval` as the API takes it: `approver: { kind: 'customer' }` for the
 * organisation (or `{ kind: 'user', ref }` for one of its named approvers), `{ kind: 'user', ref }` for a person,
 * `approvalWorkflowId` for a workflow; roles and teams stay reachable through workflows. The customer's users and the
 * workflows are fetched only while the dialog is open; a viewer who may not read them simply sees the other choices.
 *
 * The gates the API refuses with are shown before the request is sent, as one "Missing: …" line under a disabled
 * submit: on a change the assessment texts and the plans (`enforcement.change_assessment_required`,
 * `enforcement.change_plans_required`, read by `changeApprovalMissing` as `planApproval` reads them) and the risk level
 * when `changes.require_assessment_for_approval` is on; the purpose (`enforcement.approval_purpose_required`); and,
 * for the customer's approver, someone at the organisation who may approve (`enforcement.approval_customer_approver_required`),
 * with the remedy: add a customer approver on the customer's Portal users, or ask a workflow instead.
 */
export function RequestApprovalDialog({ open, onClose, onSubmit, busy, ticket, defaultDueDays, onOpenPlan }: { open: boolean; onClose: () => void; onSubmit: (body: RequestApprovalBody) => void; busy: boolean; ticket: TicketDetail; defaultDueDays: number; /** Opens the change plan (the folded section with the texts and the plans) when the change still lacks them. */ onOpenPlan?: () => void }) {
  const can = useAuthStore((s) => s.can);
  const enf = useEnforcement();
  const { lookups } = useLookups();
  const [kind, setKind] = useState<ApproverKind>('customer');
  const [customerUserId, setCustomerUserId] = useState('');
  const [person, setPerson] = useState<PickerItem[]>([]);
  const [workflowId, setWorkflowId] = useState('');
  const [purpose, setPurpose] = useState('');
  const [dueAt, setDueAt] = useState('');
  useEffect(() => {
    if (open) {
      setKind(ticket.type === 'change' ? 'workflow' : 'customer');
      setCustomerUserId('');
      setPerson([]);
      setWorkflowId('');
      setPurpose(ticket.approvalStatus === 'rejected' ? `Resubmitted: ${ticket.title}` : '');
      setDueAt(defaultDueDate(defaultDueDays));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const customerUsers = useQuery({ queryKey: ['customers', ticket.customerId, 'users'], queryFn: () => get<CustomerUser[]>(`/customers/${ticket.customerId}/users`), enabled: open && can('customers:read'), staleTime: 60_000, retry: false });
  const workflows = useQuery({ queryKey: ['config', 'approval-workflows'], queryFn: () => get<WorkflowRow[]>('/config/approval-workflows'), enabled: open, staleTime: 60_000, retry: false });
  const engineers = useEngineers();
  const approvers = useMemo(() => (customerUsers.data ?? []).filter((u) => u.canApprove && u.status !== 'disabled'), [customerUsers.data]);
  const activeWorkflows = useMemo(() => (workflows.data ?? []).filter((w) => w.isActive), [workflows.data]);
  const searchPeople = async (q: string): Promise<PickerItem[]> => {
    const needle = q.trim().toLowerCase();
    const staff = (engineers.data ?? []).map((e) => ({ id: e.id, label: e.name, sublabel: e.email }));
    const portal = (customerUsers.data ?? []).filter((u) => u.status !== 'disabled').map((u) => ({ id: u.id, label: u.name, sublabel: `${ticket.customer?.name ?? 'Customer'} · ${u.email ?? 'portal user'}` }));
    return [...staff, ...portal].filter((p) => !needle || p.label.toLowerCase().includes(needle) || (p.sublabel ?? '').toLowerCase().includes(needle)).slice(0, 20);
  };
  // What the API would refuse the request with, in its order: the change's record, the risk level, the addressee, the purpose.
  const changeMissing = ticket.type === 'change' ? changeApprovalMissing(enf, ticket.change).flatMap((m) => m.labels) : [];
  const riskRequired = ticket.type === 'change' && lookups?.settings['changes.require_assessment_for_approval'] !== false && !ticket.change?.riskLevel;
  const approverRule = enf['enforcement.approval_customer_approver_required'];
  const noApprover = kind === 'customer' && approverRule && customerUsers.isSuccess && approvers.length === 0;
  const purposeRule = enf['enforcement.approval_purpose_required'];
  const purposeLen = purpose.trim().length;
  const purposeOk = purposeRule ? purposeLen >= 3 && purposeLen <= 2000 : purposeLen === 0 || (purposeLen >= 3 && purposeLen <= 2000);
  const targetOk = kind === 'customer' ? !noApprover : kind === 'person' ? person.length === 1 : !!workflowId;
  const missing = [
    ...changeMissing,
    ...(riskRequired ? ['an assessed risk level'] : []),
    ...(noApprover ? ['someone who may approve'] : []),
    ...(kind === 'person' && person.length !== 1 ? ['a person'] : kind === 'workflow' && !workflowId ? ['a workflow'] : []),
    ...(purposeRule && purposeLen === 0 ? ['a purpose'] : []),
  ];
  const ready = purposeOk && targetOk && missing.length === 0 && !busy;
  const submit = () => {
    const body: RequestApprovalBody = { ...(purpose.trim() ? { purpose: purpose.trim() } : {}), dueAt: dueAt ? new Date(`${dueAt}T23:59:59`).toISOString() : null };
    if (kind === 'workflow') body.approvalWorkflowId = workflowId;
    else if (kind === 'person') body.approver = { kind: 'user', ref: person[0]!.id };
    else body.approver = customerUserId ? { kind: 'user', ref: customerUserId } : { kind: 'customer' };
    onSubmit(body);
  };
  const who = kind === 'workflow' ? activeWorkflows.find((w) => w.id === workflowId)?.name ?? null : kind === 'person' ? person[0]?.label ?? null : customerUserId ? approvers.find((u) => u.id === customerUserId)?.name ?? null : `${ticket.customer?.name ?? 'the customer'} · any approver`;
  return (
    <Dialog open={open} onClose={onClose} title={`Request approval on ${ticket.number}`} width="max-w-lg" footer={<><MissingLine items={missing} className="flex-1 min-w-0" testId="request-approval-missing" /><Button variant="ghost" onClick={onClose}>Cancel</Button><Button onClick={submit} disabled={!ready} loading={busy} data-testid="request-approval-submit">Request approval</Button></>}>
      <div className="flex flex-col gap-3" data-testid="request-approval-dialog">
        {(changeMissing.length > 0 || riskRequired) && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[12.5px] text-amber-900 flex flex-wrap items-center gap-x-3 gap-y-1" role="status" data-testid="request-approval-record-gate">
            <span className="min-w-0 flex-1">
              {changeMissing.length > 0 && riskRequired ? 'The change record is not written up and its risk is not assessed' : changeMissing.length > 0 ? 'The change record is not written up' : 'The change is not risk-assessed yet'}: approval is asked once the approver has something to read. The line under the button names what is missing.
            </span>
            {onOpenPlan && <Button size="sm" variant="outline" onClick={onOpenPlan} data-testid="request-approval-open-plan">Open the change plan</Button>}
          </div>
        )}
        <Field label="Who approves" required /* ui-lint: schema-required (the request names a workflow or an approver; the kind picks which) */>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2" role="radiogroup">
            {KINDS.map((k) => (
              <button key={k.value} type="button" role="radio" aria-checked={kind === k.value} onClick={() => setKind(k.value)} className={cn('rounded-lg border px-3 py-2 text-left', kind === k.value ? 'border-brand-500 bg-brand-50/60' : 'border-default hover:bg-surface-2')} data-testid={`approver-kind-${k.value}`}>
                <span className="inline-flex items-center gap-1.5 text-[13px] font-medium"><k.icon className="h-3.5 w-3.5 text-subtle" /> {k.label}</span>
              </button>
            ))}
          </div>
          <p className="mt-1 text-[12px] text-muted">{KINDS.find((k) => k.value === kind)?.hint}</p>
        </Field>
        {kind === 'customer' && !noApprover && (
          <Field label="Approver" hint={approvers.length ? 'Any approver of the organisation, or one of them by name.' : customerUsers.isLoading ? 'Loading the organisation’s approvers…' : 'Every holder of the approval right for the organisation is asked.'}>
            <Select value={customerUserId} onChange={(e) => setCustomerUserId(e.target.value)} placeholder={`Any approver of ${ticket.customer?.name ?? 'the organisation'}`} options={approvers.map((u) => ({ value: u.id, label: `${u.name}${u.email ? ` · ${u.email}` : ''}` }))} data-testid="approver-customer-user" />
          </Field>
        )}
        {noApprover && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[12.5px] text-amber-900 flex items-start gap-2" role="status" data-rule="enforcement.approval_customer_approver_required" data-testid="approver-remedy">
            <UserX className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1">
              {ticket.customer?.name ?? 'The organisation'} has no one who may approve. {can('customers:read') ? <Link to={`/customers/${ticket.customerId}?tab=users`} className="font-medium underline underline-offset-2">Add a customer approver on its Portal users</Link> : 'Add a customer approver on its Portal users'}, or <button type="button" className="font-medium underline underline-offset-2" onClick={() => setKind('workflow')} data-testid="approver-remedy-workflow">ask a workflow instead</button>.
            </span>
          </div>
        )}
        {kind === 'person' && (
          <Field label="Person" required /* ui-lint: schema-required (a person request names the user) */ hint="A staff user or one of the customer's portal users.">
            <EntityPicker queryKey={`approvers-${ticket.customerId}`} placeholder="Search by name or e-mail…" value={person} onChange={setPerson} search={searchPeople} minChars={1} />
          </Field>
        )}
        {kind === 'workflow' && (
          <Field label="Workflow" required /* ui-lint: schema-required (a workflow request names the workflow) */ hint={workflows.isError ? 'The workflows could not be loaded; choose the customer’s approver or a person instead.' : undefined}>
            <Select value={workflowId} onChange={(e) => setWorkflowId(e.target.value)} placeholder={workflows.isLoading ? 'Loading…' : 'Choose a workflow…'} options={activeWorkflows.map((w) => ({ value: w.id, label: w.name }))} data-testid="approver-workflow" />
          </Field>
        )}
        <Field label="What needs approving" rule="enforcement.approval_purpose_required" hint={purposeRule ? 'Shown to the approver and the requester (3 to 2,000 characters).' : `Shown to the approver and the requester (3 to 2,000 characters); left blank, "Approval for ${ticket.title}" is used.`}>
          <Textarea value={purpose} onChange={(e) => setPurpose(e.target.value)} className="min-h-[80px]" maxLength={2000} placeholder="What is being asked for, and why" data-testid="request-approval-purpose" />
        </Field>
        <Field label="Decision needed by" hint={`Default: ${defaultDueDays === 0 ? 'today' : `${defaultDueDays} day${defaultDueDays === 1 ? '' : 's'} from today`} (approvals.default_due_days); the approvers are reminded before it passes.`}>
          <Input type="date" value={dueAt} onChange={(e) => setDueAt(e.target.value)} data-testid="request-approval-due" />
        </Field>
        <p className="text-[12.5px] text-muted" data-testid="request-approval-preview">{who ? `Asked of ${who}.` : 'Choose who approves.'} The ticket waits in Awaiting Approval{ticket.pauseRule?.waitingOn.includes('customer') && kind !== 'workflow' ? ' and the paused clocks follow the policy' : ''}.</p>
      </div>
    </Dialog>
  );
}
