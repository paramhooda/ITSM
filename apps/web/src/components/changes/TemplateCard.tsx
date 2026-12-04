import { useNavigate } from 'react-router-dom';
import { ShieldCheck, ShieldQuestion, Clock, Layers, Info, Rocket } from 'lucide-react';
import { Badge, Button, Card } from '@/components/ui';
import { relativeTime } from '@/lib/format';
import { useLookups } from '@/hooks/useLookups';
import { pathLabel } from '@/lib/optionPath';
import type { ChangeTemplate } from './api';

/** Where "Raise this change" goes: the new-change form prefilled from the template (and the customer filter, when set). */
export const raiseUrl = (t: ChangeTemplate, customerId?: string) => `/tickets/new?type=change&templateId=${t.id}${customerId ? `&customerId=${customerId}` : ''}`;

export const TYPE_COLOR: Record<string, string> = { standard: 'green', normal: 'blue', emergency: 'red' };

/** "Candidate · Low" / "Candidate · Medium": a standard-change candidate of the change activity master, by its typical risk. Nothing for any other template. */
export function CandidateBadge({ t, className }: { t: Pick<ChangeTemplate, 'candidate' | 'candidateRisk'>; className?: string }) {
  if (!t.candidate) return null;
  const risk = t.candidateRisk === 'low' ? 'Low' : t.candidateRisk === 'high' ? 'High' : 'Medium';
  return <Badge color="blue" className={className} title="A standard-change candidate of the change activity master and its typical risk" data-testid="candidate-badge">Candidate · {risk}</Badge>;
}

/** "Used 14 times · last 3 d ago", "Used once · last 2 h ago" or "Never used". */
export function usageLine(t: Pick<ChangeTemplate, 'usageCount' | 'lastUsedAt'>) {
  if (!t.usageCount) return 'Never used';
  return `Used ${t.usageCount === 1 ? 'once' : `${t.usageCount} times`}${t.lastUsedAt ? ` · last ${relativeTime(t.lastUsedAt)}` : ''}`;
}

/** One standard change in the catalog: what it is, how it is approved, how often it is raised, and the two ways in. */
export function TemplateCard({ t, canRaise, customerId, onDetails }: { t: ChangeTemplate; canRaise: boolean; customerId?: string; onDetails: () => void }) {
  const navigate = useNavigate();
  const { byId } = useLookups();
  // The template's classification as a path (`Server › OS Administration › Restart Service`), from the API or walked through the lookups.
  const category = t.path ?? (t.categoryId ? pathLabel(byId(t.categoryId), byId) || t.categoryLabel : t.categoryLabel);
  const blurb = t.description && t.description !== t.path ? t.description : t.justification;
  return (
    <Card className="h-full" padded={false} data-testid="template-card" data-template-key={t.key}>
      <div className="flex flex-col gap-3 p-4 h-full">
      <div className="flex items-start justify-between gap-2 min-w-0">
        <div className="min-w-0">
          <div className="font-medium text-[14px] leading-snug truncate" title={t.name}>{t.name}</div>
          <div className="font-mono text-[11px] text-subtle truncate">{t.key}</div>
        </div>
        {t.skipApproval ? (
          <Badge color="green" className="shrink-0"><ShieldCheck className="h-3 w-3" /> Pre-approved</Badge>
        ) : (
          <Badge color="amber" className="shrink-0"><ShieldQuestion className="h-3 w-3" /> Needs approval</Badge>
        )}
      </div>
      {/* A loaded candidate's description is its path, which the classification line already shows: its justification names the source instead. */}
      <p className={blurb ? 'text-[12.5px] text-muted line-clamp-3 min-h-[3.75em]' : 'text-[12.5px] text-subtle italic min-h-[3.75em]'}>{blurb || 'No description'}</p>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge color={TYPE_COLOR[t.changeType] ?? 'slate'} className="capitalize">{t.changeType}</Badge>
        <CandidateBadge t={t} />
        {t.riskLabel && <Badge color="slate">Risk: {t.riskLabel}</Badge>}
        {t.downtimeExpectedMinutes != null && <Badge color="slate"><Clock className="h-3 w-3" /> {t.downtimeExpectedMinutes ? `${t.downtimeExpectedMinutes} min downtime` : 'No downtime'}</Badge>}
      </div>
      <div className="text-[12px] text-muted inline-flex items-center gap-1.5 min-w-0">
        <Layers className="h-3.5 w-3.5 text-subtle shrink-0" />
        <span className="truncate">{[category, t.serviceName].filter(Boolean).join(' · ') || 'Any category or service'}</span>
      </div>
      <div className="mt-auto text-[11.5px] text-subtle tabular-nums truncate" title={t.customerIds.length ? `Offered to ${t.customerIds.length} customer${t.customerIds.length === 1 ? '' : 's'}` : 'Offered to every customer'}>
        {usageLine(t)} · {t.customerIds.length ? `${t.customerIds.length} customer${t.customerIds.length === 1 ? '' : 's'}` : 'every customer'}
      </div>
      <div className="flex items-center justify-end gap-2 pt-2 border-t border-default">
        <div className="flex items-center gap-1.5 shrink-0">
          <Button size="sm" variant="ghost" icon={<Info className="h-3.5 w-3.5" />} onClick={onDetails}>Details</Button>
          {canRaise && (
            <Button size="sm" icon={<Rocket className="h-3.5 w-3.5" />} onClick={() => navigate(raiseUrl(t, customerId))} data-testid="raise-template">Raise this change</Button>
          )}
        </div>
      </div>
      </div>
    </Card>
  );
}
