import { useEffect, useMemo, useState, type ClipboardEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, ClipboardList, ChevronDown, ChevronLeft, ChevronRight, Send, Search, ShieldCheck, Clock, Timer, Star } from 'lucide-react';
import { PageHeader, Button, Card, Field, Input, Textarea, Select, Badge, LoadingBlock, ErrorBlock } from '@/components/ui';
import { useLookups } from '@/hooks/useLookups';
import { useAuthStore } from '@/stores/auth';
import { cn } from '@/lib/utils';
import { CatalogForm } from '@/components/tickets/CatalogForm';
import { formComplete } from '@/components/tickets/types';
import { KbSuggestions } from '@/components/knowledge/KbSuggestions';
import { KnownErrorSuggestions } from '@/components/known-errors/KnownErrorSuggestions';
import { portalApi, pk, type PortalCatalogItem } from '@/components/portal/api';
import { FilePicker, pastedFiles } from '@/components/attachments/FilePicker';
import { addFiles, uploadAttachments, reportUploadFailures } from '@/components/attachments/upload';

type Kind = 'issue' | 'request';

const IMPACT_HINT: Record<string, string> = { high: 'Everyone, or a whole site, is affected', medium: 'A team or several people are affected', low: 'Only I am affected' };
const URGENCY_HINT: Record<string, string> = { high: 'Work has stopped — I need this now', medium: 'It is slowing us down', low: 'It can wait a few days' };

const plain = (label: string, hints: Record<string, string>, key: string) => hints[key] ?? label;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Prefill parameters (from the assistant or a link): ids must be well formed, text is capped. */
const idParam = (v: string | null) => (v && UUID.test(v) ? v : '');
const textParam = (v: string | null, max: number) => (v ?? '').slice(0, max);

const OTHER_MAIN = 'Other requests';
const PATH_SEP = ' › ';
/** How many items a search shows before asking for a narrower word. */
const SEARCH_LIMIT = 60;

/** "Main › Sub" for a card, or the main alone when the sub is the main. */
const pathOf = (i: PortalCatalogItem) => [i.rootLabel, i.subLabel].filter((x, n, arr): x is string => !!x && arr.indexOf(x) === n).join(PATH_SEP);

/** The resolution clock in the requester's words: "2 business days", "4 hours, 24x7"; the class code and label as the tooltip. */
function TargetChip({ item, className }: { item: PortalCatalogItem; className?: string }) {
  const t = item.fulfilmentTarget;
  if (!t) return null;
  return (
    <span className={cn('inline-flex items-center gap-1 text-[11.5px] text-muted whitespace-nowrap', className)} title={`${t.classLabel} · ${t.label}${t.agreedDate ? ' · or agreed date' : ''}`} data-testid="catalog-card-target">
      <Timer className="h-3 w-3 text-subtle shrink-0" aria-hidden />
      {t.words}
      {t.agreedDate && <span className="text-subtle">· or agreed date</span>}
    </span>
  );
}

function ItemCard({ item, onPick, compact }: { item: PortalCatalogItem; onPick: () => void; compact?: boolean }) {
  return (
    <button type="button" onClick={onPick} data-testid="catalog-card" data-item={item.id} className={cn('card text-left hover:border-brand-400 transition-colors min-w-0', compact ? 'px-3 py-2' : 'px-3 py-2.5')}>
      {/* A compact card (the frequent strip, four to a row) stacks the badge under the name; a full card keeps it beside the name. */}
      <div className={cn('flex gap-2', compact ? 'flex-col items-start gap-1' : 'items-start justify-between')}>
        <span className="font-medium text-[13px] leading-5">{item.name}</span>
        {item.requiresApproval && <Badge color="purple" className="py-0 text-[10.5px] shrink-0">Needs approval</Badge>}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
        {!compact && pathOf(item) && <Badge color="slate" className="font-normal max-w-full"><span className="truncate">{pathOf(item)}</span></Badge>}
        <TargetChip item={item} />
        {/* The strip has no room for the chip, but a name alone can mislead (the master repeats "User Creation" and "Compliance Report"): the path goes under in small type. */}
        {compact && pathOf(item) && <span className="basis-full text-[11px] text-subtle truncate" title={pathOf(item)}>{pathOf(item)}</span>}
      </div>
    </button>
  );
}

/** Groups the visible items Main → Sub in the catalog's order. */
function groupItems(items: PortalCatalogItem[]) {
  const mains = new Map<string, { id: string | null; subs: Map<string, PortalCatalogItem[]>; count: number }>();
  for (const i of items) {
    const main = i.rootLabel ?? OTHER_MAIN;
    const sub = i.rootLabel ? i.subLabel ?? '' : '';
    const g = mains.get(main) ?? { id: i.rootId, subs: new Map<string, PortalCatalogItem[]>(), count: 0 };
    g.subs.set(sub, [...(g.subs.get(sub) ?? []), i]);
    g.count += 1;
    mains.set(main, g);
  }
  return [...mains].map(([main, g]) => ({ main, id: g.id, count: g.count, subs: [...g.subs].map(([sub, list]) => ({ sub, items: list })) }));
}

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4);

/**
 * The mains that open by themselves: the mains of the organisation's frequently requested items, then any main
 * whose name shares a word with a covered service ("Network Management" names Network, "Backup Management" names
 * Backup & Recovery); the first main when neither says anything.
 */
function defaultOpenMains(groups: ReturnType<typeof groupItems>, frequent: PortalCatalogItem[], serviceNames: string[]): Set<string> {
  // Only one main opens by itself: the directory of mains with their counts stays readable above the fold (an open main
  // can hold 85 cards), and the strip already answers the frequent requests. The one that opens is the main of the
  // organisation's most requested item (the strip is ordered by request count), else the first main, in the catalog's
  // order, that a covered service names, else the first main.
  const serviceWords = new Set(serviceNames.flatMap(words));
  const main = (frequent[0] ? (frequent[0].rootLabel ?? OTHER_MAIN) : undefined) ?? groups.find((g) => words(g.main).some((w) => serviceWords.has(w)))?.main ?? groups[0]?.main;
  return new Set(main ? [main] : []);
}

export default function PortalNewTicketPage() {
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const can = useAuthStore((s) => s.can);
  const kind = (search.get('kind') as Kind) || (search.get('type') === 'request' ? 'request' : 'issue');
  const setKind = (k: Kind) => setSearch(k === 'issue' ? {} : { kind: k }, { replace: true });
  const { options } = useLookups();

  const me = useQuery({ queryKey: pk.me, queryFn: portalApi.me, staleTime: 5 * 60_000 });
  const services = useQuery({ queryKey: pk.services, queryFn: portalApi.services, staleTime: 5 * 60_000, enabled: can('portal:contracts') });
  const catalog = useQuery({ queryKey: pk.catalog, queryFn: portalApi.catalog, staleTime: 5 * 60_000, enabled: kind === 'request' });
  const canDevices = can('portal:assets');
  const assets = useQuery({ queryKey: pk.assets({ picker: true }), queryFn: () => portalApi.assets({ pageSize: 200, sort: 'name', order: 'asc' }), enabled: canDevices && kind === 'issue', staleTime: 5 * 60_000 });
  const cis = useQuery({ queryKey: pk.cis({ picker: true }), queryFn: () => portalApi.cis({ pageSize: 200, sort: 'name', order: 'asc' }), enabled: canDevices && kind === 'issue', staleTime: 5 * 60_000 });

  // ---- issue form
  const [title, setTitle] = useState(() => textParam(search.get('title'), 300));
  const [description, setDescription] = useState(() => textParam(search.get('description'), 20000));
  const [siteId, setSiteId] = useState(() => idParam(search.get('siteId')));
  const [serviceId, setServiceId] = useState(() => idParam(search.get('serviceId')));
  const [impactId, setImpactId] = useState('');
  const [urgencyId, setUrgencyId] = useState('');
  const [device, setDevice] = useState('');
  // ---- request form
  const [itemQ, setItemQ] = useState('');
  const [itemId, setItemId] = useState(() => idParam(search.get('catalogItemId')));
  const [openMains, setOpenMains] = useState<Set<string> | null>(null);
  const [formData, setFormData] = useState<Record<string, unknown>>({});
  const [reqSummary, setReqSummary] = useState('');
  const [reqNotes, setReqNotes] = useState(() => (search.get('type') === 'request' || search.get('kind') === 'request' ? textParam(search.get('description'), 20000) : ''));
  // Screenshots and files chosen now go onto the ticket as soon as it is raised.
  const [files, setFiles] = useState<File[]>([]);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const pasteFiles = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const fs = pastedFiles(e);
    if (fs.length) {
      e.preventDefault();
      setFiles((cur) => addFiles(cur, fs));
    }
  };

  const sites = me.data?.sites ?? [];
  useEffect(() => {
    if (!siteId && sites.length === 1) setSiteId(sites[0].id);
  }, [sites, siteId]);
  const coveredServices = services.data?.services ?? [];
  const allItems = useMemo(() => catalog.data?.items ?? [], [catalog.data]);
  const item = useMemo(() => allItems.find((i) => i.id === itemId) ?? null, [allItems, itemId]);
  // The fields the chosen item asks for (its own form, or the one required Details field) come with the item itself.
  const detail = useQuery({ queryKey: pk.catalogItem(itemId), queryFn: () => portalApi.catalogItem(itemId), enabled: kind === 'request' && !!itemId, staleTime: 5 * 60_000, retry: false });
  const schema = detail.data?.formSchema ?? [];
  useEffect(() => {
    setFormData({});
    setReqSummary(item ? item.name : '');
    if (item?.serviceId) setServiceId(item.serviceId);
  }, [item]);

  const impacts = options('ticket_impact');
  const urgencies = options('ticket_urgency');
  const devices = useMemo(() => {
    const a = (assets.data?.items ?? []).map((x) => ({ value: `asset:${x.id}`, label: `${x.name} (${x.tag})${x.siteName ? ` · ${x.siteName}` : ''}` }));
    const c = (cis.data?.items ?? []).map((x) => ({ value: `ci:${x.id}`, label: `${x.name}${x.hostname ? ` · ${x.hostname}` : x.ipAddress ? ` · ${x.ipAddress}` : ''}` }));
    return [...a, ...c];
  }, [assets.data, cis.data]);

  const create = useMutation({
    mutationFn: async () => {
      const t = await raise();
      let attached = 0;
      if (files.length) {
        const r = await uploadAttachments(files, { entityType: 'ticket', entityId: t.id, customerVisible: true }, (done, total, name) => setUploadNote(name ? `Uploading ${done + 1}/${total}…` : null));
        reportUploadFailures(r);
        attached = r.ok.length;
      }
      return { ticket: t, attached };
    },
    onSuccess: ({ ticket: t, attached }) => {
      toast.success(`${t.number} raised. We will keep you posted here.`, { description: attached ? `${attached} file${attached === 1 ? '' : 's'} attached.` : 'You can add screenshots or files on the ticket page.' });
      navigate(`/portal/tickets/${t.id}`);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  function raise() {
    if (kind === 'issue') {
      return portalApi.createTicket({
        type: 'incident',
        title: title.trim(),
        description: description.trim() || null,
        siteId: siteId || null,
        serviceId: serviceId || null,
        impactId: impactId || null,
        urgencyId: urgencyId || null,
        assetId: device.startsWith('asset:') ? device.slice(6) : null,
        ciId: device.startsWith('ci:') ? device.slice(3) : null,
      });
    }
    return portalApi.createTicket({ type: 'request', title: reqSummary.trim(), description: reqNotes.trim() || null, siteId: siteId || null, catalogItemId: itemId || null, formData, serviceId: item?.serviceId ?? (serviceId || null) });
  }

  const issueValid = title.trim().length >= 3;
  const requestValid = !!item && !!detail.data && reqSummary.trim().length >= 3 && formComplete(schema, formData);
  const valid = kind === 'issue' ? issueValid : requestValid;

  // ---- browsing: search first, then Main → Sub groups, with the frequently requested strip above them
  const needle = itemQ.trim().toLowerCase();
  const terms = needle.split(/\s+/).filter(Boolean);
  const matches = useMemo(() => {
    if (!terms.length) return allItems;
    return allItems.filter((i) => {
      const hay = `${i.name} ${i.rootLabel ?? ''} ${i.subLabel ?? ''} ${i.description ?? ''} ${i.key}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }, [allItems, terms.join(' ')]); // eslint-disable-line react-hooks/exhaustive-deps
  const groups = useMemo(() => groupItems(terms.length ? matches.slice(0, SEARCH_LIMIT) : allItems), [matches, allItems, terms.length]);
  const frequent = useMemo(() => {
    const byId = new Map(allItems.map((i) => [i.id, i]));
    return (catalog.data?.frequentItemIds ?? []).map((id) => byId.get(id)).filter((i): i is PortalCatalogItem => !!i);
  }, [allItems, catalog.data]);
  const defaultsKey = `${allItems.length}|${frequent.map((f) => f.id).join(',')}|${coveredServices.map((s) => s.id).join(',')}`;
  const open = useMemo(() => openMains ?? defaultOpenMains(groupItems(allItems), frequent, coveredServices.map((s) => s.name)), [openMains, defaultsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggleMain = (main: string) =>
    setOpenMains((cur) => {
      const next = new Set(cur ?? open);
      if (next.has(main)) next.delete(main);
      else next.add(main);
      return next;
    });

  return (
    <div className="max-w-5xl">
      <PageHeader
        title="Raise a ticket"
        breadcrumb={
          <button className="inline-flex items-center gap-1 hover:underline" onClick={() => navigate('/portal/tickets')}>
            <ChevronLeft className="h-3 w-3" /> My tickets
          </button>
        }
        subtitle="Tell us what you need. We confirm every ticket by e-mail and track it to a target."
      />

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">
        <button onClick={() => setKind('issue')} className={cn('card text-left px-4 py-3 transition-colors', kind === 'issue' ? 'border-brand-500 ring-2 ring-brand-500/20' : 'hover:border-brand-300')}>
          <div className="flex items-center gap-2 font-medium">
            <span className="h-7 w-7 rounded-md bg-red-100 text-red-700 flex items-center justify-center">
              <AlertTriangle className="h-4 w-4" />
            </span>
            Report an issue
          </div>
          <div className="text-[12.5px] text-muted mt-1">Something is broken, slow or not working as expected.</div>
        </button>
        <button onClick={() => setKind('request')} className={cn('card text-left px-4 py-3 transition-colors', kind === 'request' ? 'border-brand-500 ring-2 ring-brand-500/20' : 'hover:border-brand-300')}>
          <div className="flex items-center gap-2 font-medium">
            <span className="h-7 w-7 rounded-md bg-blue-100 text-blue-700 flex items-center justify-center">
              <ClipboardList className="h-4 w-4" />
            </span>
            Request something
          </div>
          <div className="text-[12.5px] text-muted mt-1">Access, a new user, equipment, a change or scheduled work.</div>
        </button>
      </div>

      {kind === 'issue' ? (
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-4 items-start">
          <Card title="What is wrong?">
            <div className="flex flex-col gap-3">
              <Field label="Summary" required hint="One line, as you would say it to the service desk.">
                <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Internet is down at the Pune office" autoFocus maxLength={300} />
              </Field>
              <Field label="Details" hint="What happened, since when, what you already tried, who is affected.">
                <Textarea value={description} onChange={(e) => setDescription(e.target.value)} className="min-h-[120px]" onPaste={pasteFiles} />
              </Field>
              <Field label="Screenshots or files" hint="Optional · a screenshot pasted into the details box is attached too.">
                <FilePicker files={files} onChange={setFiles} disabled={create.isPending} />
              </Field>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label="Site">
                  <Select value={siteId} onChange={(e) => setSiteId(e.target.value)} placeholder={sites.length ? 'Select site…' : 'No sites on record'} options={sites.map((s) => ({ value: s.id, label: s.name }))} />
                </Field>
                <Field label="Service" hint={coveredServices.length ? 'Optional — helps route the ticket to the right team.' : undefined}>
                  <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)} placeholder="Not sure / general" options={coveredServices.map((s) => ({ value: s.id, label: s.name }))} />
                </Field>
                <Field label="Who is affected?">
                  <Select value={impactId} onChange={(e) => setImpactId(e.target.value)} placeholder="Select…" options={impacts.map((o) => ({ value: o.id, label: plain(o.label, IMPACT_HINT, o.key) }))} />
                </Field>
                <Field label="How urgent is it?">
                  <Select value={urgencyId} onChange={(e) => setUrgencyId(e.target.value)} placeholder="Select…" options={urgencies.map((o) => ({ value: o.id, label: plain(o.label, URGENCY_HINT, o.key) }))} />
                </Field>
                {canDevices && (
                  <Field label="Affected device" hint="Optional" className="sm:col-span-2">
                    <Select value={device} onChange={(e) => setDevice(e.target.value)} placeholder={devices.length ? 'Pick a device or system…' : 'No devices on record'} options={devices} />
                  </Field>
                )}
              </div>
            </div>
          </Card>
          <div className="flex flex-col gap-3">
            <KnownErrorSuggestions q={title} serviceId={serviceId || null} title="Known issues with a workaround" />
            <KbSuggestions q={title} serviceId={serviceId || null} title="This might help right away" />
            <Card title="What happens next">
              <ul className="text-[12.5px] text-muted flex flex-col gap-2">
                <li className="flex gap-2">
                  <Clock className="h-4 w-4 text-subtle shrink-0" /> Your ticket gets a priority and response targets from your contract.
                </li>
                <li className="flex gap-2">
                  <ShieldCheck className="h-4 w-4 text-subtle shrink-0" /> An engineer picks it up and keeps you updated here and by e-mail.
                </li>
                <li className="flex gap-2">
                  <Send className="h-4 w-4 text-subtle shrink-0" /> Reply on the ticket any time; attach screenshots or files now or later.
                </li>
              </ul>
            </Card>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-4 items-start">
          <div className="flex flex-col gap-4">
            {!item ? (
              <Card title="What would you like to request?" data-testid="portal-catalog">
                {catalog.isLoading ? (
                  <LoadingBlock />
                ) : catalog.isError ? (
                  <ErrorBlock error={catalog.error} retry={() => catalog.refetch()} />
                ) : (
                  <div className="flex flex-col gap-4">
                    {/* The search comes first: five hundred request types are found by name or by their Main › Sub path. */}
                    <div className="relative">
                      <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-subtle" aria-hidden />
                      <input className="input pl-9 h-10 text-[14px]" placeholder="Search request types, e.g. new user, VPN, DNS record, backup restore…" value={itemQ} onChange={(e) => setItemQ(e.target.value)} autoFocus aria-label="Search request types" data-testid="portal-catalog-search" />
                    </div>
                    {itemId && !item && <div className="text-[12.5px] text-muted">The request type in the link is not available to your organisation; pick one below.</div>}
                    {!terms.length && frequent.length > 0 && (
                      <div data-testid="portal-catalog-frequent">
                        <div className="text-[11.5px] uppercase tracking-wide text-subtle font-semibold mb-2 inline-flex items-center gap-1.5"><Star className="h-3.5 w-3.5" aria-hidden /> Frequently requested</div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                          {frequent.map((i) => (
                            <ItemCard key={i.id} item={i} onPick={() => setItemId(i.id)} compact />
                          ))}
                        </div>
                      </div>
                    )}
                    {groups.length === 0 ? (
                      <div className="text-[13px] text-muted">No request types match. Try another word, or report an issue instead.</div>
                    ) : (
                      <div className="flex flex-col gap-2" data-testid="portal-catalog-groups">
                        {terms.length > 0 && <div className="text-[12px] text-muted">{matches.length > SEARCH_LIMIT ? `Showing the first ${SEARCH_LIMIT} of ${matches.length} matches; add a word to narrow it.` : `${matches.length} request type${matches.length === 1 ? '' : 's'} match.`}</div>}
                        {groups.map((g) => {
                          const expanded = terms.length > 0 || open.has(g.main);
                          return (
                            <section key={g.main} className="card" data-testid="portal-catalog-main" data-main={g.main} data-open={expanded}>
                              <button type="button" onClick={() => toggleMain(g.main)} aria-expanded={expanded} className="w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left">
                                <span className="font-semibold text-[13px] inline-flex items-center gap-2">
                                  {g.main}
                                  <span className="text-[11.5px] font-normal text-subtle">{g.count}</span>
                                </span>
                                {expanded ? <ChevronDown className="h-4 w-4 text-subtle shrink-0" aria-hidden /> : <ChevronRight className="h-4 w-4 text-subtle shrink-0" aria-hidden />}
                              </button>
                              {expanded && (
                                <div className="border-t border-default px-4 py-3 flex flex-col gap-3">
                                  {g.subs.map((s) => (
                                    <div key={s.sub || '_'}>
                                      {s.sub && <div className="text-[11.5px] uppercase tracking-wide text-subtle font-semibold mb-2">{s.sub}</div>}
                                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                        {s.items.map((i) => (
                                          <ItemCard key={i.id} item={i} onPick={() => setItemId(i.id)} />
                                        ))}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </section>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </Card>
            ) : (
              <Card
                title={item.name}
                actions={
                  <Button size="sm" variant="ghost" onClick={() => setItemId('')}>
                    Choose another
                  </Button>
                }
              >
                <div className="flex flex-wrap items-center gap-2 mb-3">
                  {pathOf(item) && <Badge color="slate" className="font-normal">{pathOf(item)}</Badge>}
                  <TargetChip item={item} />
                  {item.requiresApproval && <Badge color="purple" className="py-0 text-[10.5px]">Needs approval</Badge>}
                </div>
                {item.requiresApproval && (
                  <div className="mb-3 rounded-md bg-purple-50 text-purple-800 text-[12.5px] px-3 py-2">This request needs approval from one of your organisation&apos;s approvers before we start work.</div>
                )}
                <div className="flex flex-col gap-3">
                  <Field label="Summary" required>
                    <Input value={reqSummary} onChange={(e) => setReqSummary(e.target.value)} maxLength={300} />
                  </Field>
                  {detail.isLoading ? (
                    <LoadingBlock label="Loading the form…" />
                  ) : detail.isError ? (
                    <ErrorBlock error={detail.error} retry={() => detail.refetch()} />
                  ) : (
                    <CatalogForm schema={schema} value={formData} onChange={setFormData} />
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Site">
                      <Select value={siteId} onChange={(e) => setSiteId(e.target.value)} placeholder={sites.length ? 'Select site…' : 'No sites on record'} options={sites.map((s) => ({ value: s.id, label: s.name }))} />
                    </Field>
                  </div>
                  {/* A request type without a form of its own asks for Details above; the free-text notes would ask the same thing twice. */}
                  {item.hasOwnForm && (
                    <Field label="Anything else we should know?">
                      <Textarea value={reqNotes} onChange={(e) => setReqNotes(e.target.value)} onPaste={pasteFiles} />
                    </Field>
                  )}
                  <Field label="Screenshots or files" hint="Optional">
                    <FilePicker files={files} onChange={setFiles} disabled={create.isPending} />
                  </Field>
                </div>
              </Card>
            )}
          </div>
          <div className="flex flex-col gap-3">
            {item && (
              <Card title="Your request" data-testid="portal-request-summary">
                <dl className="text-[12.5px] flex flex-col gap-2">
                  <div>
                    <dt className="text-[11px] uppercase tracking-wide text-subtle font-medium">Request type</dt>
                    <dd className="font-medium">{item.name}</dd>
                  </div>
                  {pathOf(item) && (
                    <div>
                      <dt className="text-[11px] uppercase tracking-wide text-subtle font-medium">Where it sits</dt>
                      <dd>{pathOf(item)}</dd>
                    </div>
                  )}
                  <div>
                    <dt className="text-[11px] uppercase tracking-wide text-subtle font-medium">Target</dt>
                    <dd>
                      {item.fulfilmentTarget ? (
                        <span title={item.fulfilmentTarget.label}>
                          {item.fulfilmentTarget.classKey.toUpperCase()} · {item.fulfilmentTarget.words}
                          {item.fulfilmentTarget.agreedDate && ' · or agreed date'}
                        </span>
                      ) : (
                        <span className="text-muted">Set by your contract when the request is raised</span>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] uppercase tracking-wide text-subtle font-medium">Approval</dt>
                    <dd>{item.requiresApproval ? 'One of your organisation’s approvers decides first' : 'Not needed'}</dd>
                  </div>
                </dl>
              </Card>
            )}
            <Card title="How requests work">
              <ul className="text-[12.5px] text-muted flex flex-col gap-2">
                <li className="flex gap-2">
                  <ClipboardList className="h-4 w-4 text-subtle shrink-0" /> Pick a request type; the form asks only for what we need.
                </li>
                <li className="flex gap-2">
                  <ShieldCheck className="h-4 w-4 text-subtle shrink-0" /> Some requests are approved by your own organisation first.
                </li>
                <li className="flex gap-2">
                  <Clock className="h-4 w-4 text-subtle shrink-0" /> Each request type carries a target; you can follow progress and reply on the ticket page.
                </li>
              </ul>
            </Card>
          </div>
        </div>
      )}

      <div className="sticky bottom-0 mt-4 -mx-4 md:-mx-5 px-4 md:px-5 py-3 bg-surface/90 backdrop-blur border-t border-default flex items-center justify-end gap-2">
        <Button variant="ghost" onClick={() => navigate('/portal/tickets')}>
          Cancel
        </Button>
        <Button onClick={() => create.mutate()} loading={create.isPending} disabled={!valid} icon={<Send className="h-4 w-4" />}>
          {uploadNote ?? (kind === 'issue' ? 'Report issue' : 'Submit request')}
        </Button>
      </div>
    </div>
  );
}
