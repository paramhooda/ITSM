import { useEffect, useMemo, useRef, useState, type ClipboardEvent } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, ClipboardList, ChevronDown, ChevronLeft, ChevronRight, Send, Search, ShieldCheck, ShieldOff, Clock, Timer, Star, Check, Info } from 'lucide-react';
import { PageHeader, Button, Card, Field, Input, Textarea, Select, Badge, LoadingBlock, ErrorBlock, EmptyState } from '@/components/ui';
import { useAuthStore } from '@/stores/auth';
import { cn } from '@/lib/utils';
import { CatalogForm } from '@/components/tickets/CatalogForm';
import { formComplete } from '@/components/tickets/types';
import { KbSuggestions } from '@/components/knowledge/KbSuggestions';
import { KnownErrorSuggestions } from '@/components/known-errors/KnownErrorSuggestions';
import { portalApi, pk, type PortalCatalogItem, type PortalTicketPreviewBody } from '@/components/portal/api';
import { usePortalMutationsRefused } from '@/components/portal/useOnboarding';
import { ChoiceCards } from '@/components/portal/ChoiceCards';
import { DevicePicker, assetDevice, ciDevice, type DeviceValue } from '@/components/portal/DevicePicker';
import { OTHER_AREA, ISSUE_FIELD_WORDS, IMPACT_WORDS, URGENCY_WORDS, issueFormRules, issueMissing, missingLine, choiceWords, isLowestImpact, categoryChoices, resolvePrefill, chosenPath, coverageNote, priorityLine } from '@/components/portal/issueForm';
import { FilePicker, pastedFiles } from '@/components/attachments/FilePicker';
import { addFiles, uploadAttachments, reportUploadFailures } from '@/components/attachments/upload';

type Kind = 'issue' | 'request';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Prefill parameters (from the assistant, the inventory pages or a link): ids must be well formed, text is capped. */
const idParam = (v: string | null) => (v && UUID.test(v) ? v : '');
const textParam = (v: string | null, max: number) => (v ?? '').slice(0, max);

const OTHER_MAIN = 'Other requests';
const PATH_SEP = ' › ';
/** How many items a search shows before asking for a narrower word. */
const SEARCH_LIMIT = 60;
/** The debounce on the priority-and-targets preview as the requester picks. */
const PREVIEW_DELAY = 300;

/** "Main › Sub" for a card, or the main alone when the sub is the main. */
const pathOf = (i: PortalCatalogItem) => [i.rootLabel, i.subLabel].filter((x, n, arr): x is string => !!x && arr.indexOf(x) === n).join(PATH_SEP);

function useDebounced<T>(value: T, ms: number) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return v;
}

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

/** A small uppercase label over a run of rows in the summary rail. */
function RailRow({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) {
  return (
    <div data-testid={testId}>
      <dt className="text-[11px] uppercase tracking-wide text-subtle font-medium">{label}</dt>
      <dd className="text-[12.5px]">{children}</dd>
    </div>
  );
}

export default function PortalNewTicketPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const [search, setSearch] = useSearchParams();
  const can = useAuthStore((s) => s.can);
  const kind = (search.get('kind') as Kind) || (search.get('type') === 'request' ? 'request' : 'issue');
  const setKind = (k: Kind) => setSearch(k === 'issue' ? {} : { kind: k }, { replace: true });

  const me = useQuery({ queryKey: pk.me, queryFn: portalApi.me, staleTime: 5 * 60_000 });
  const notLive = usePortalMutationsRefused();
  // The form's inputs come from the portal's own endpoints, never from /config/lookups (which serves a customer the labels only).
  const optionsQ = useQuery({ queryKey: pk.options, queryFn: portalApi.options, staleTime: 5 * 60_000 });
  const classification = useQuery({ queryKey: pk.classification, queryFn: portalApi.classification, staleTime: 5 * 60_000, enabled: kind === 'issue' });
  const catalog = useQuery({ queryKey: pk.catalog, queryFn: portalApi.catalog, staleTime: 5 * 60_000, enabled: kind === 'request' });
  const canDevices = can('portal:assets');
  const opts = optionsQ.data;
  const roots = useMemo(() => classification.data?.roots ?? [], [classification.data]);
  const rules = useMemo(() => issueFormRules(opts?.settings, opts?.sites.required ?? false), [opts]);

  // ---- issue form
  const [areaId, setAreaId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [title, setTitle] = useState(() => textParam(search.get('title'), 300));
  const [description, setDescription] = useState(() => textParam(search.get('description'), 20000));
  const [siteId, setSiteId] = useState(() => idParam(search.get('siteId')));
  const [serviceId, setServiceId] = useState(() => idParam(search.get('serviceId')));
  const [impactId, setImpactId] = useState(() => idParam(search.get('impactId')));
  const [urgencyId, setUrgencyId] = useState(() => idParam(search.get('urgencyId')));
  const [affectedUsers, setAffectedUsers] = useState('');
  const [contactPhone, setContactPhone] = useState<string | null>(null);
  // The inventory pages hand the device over in the router state (its words); a bare id in a link is labelled from the inventory below.
  const [device, setDevice] = useState<DeviceValue | null>(() => {
    const given = (location.state as { device?: DeviceValue } | null)?.device;
    if (given && UUID.test(given.id)) return given;
    const assetId = idParam(search.get('assetId'));
    if (assetId) return { kind: 'asset', id: assetId, label: '' };
    const ciId = idParam(search.get('ciId'));
    if (ciId) return { kind: 'ci', id: ciId, label: '' };
    return null;
  });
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

  // ---- prefills that wait for data: the area and category of ?categoryId=, the site default, the phone, the device's words
  const prefilledCategory = useRef(false);
  useEffect(() => {
    if (prefilledCategory.current || !roots.length) return;
    prefilledCategory.current = true;
    const given = idParam(search.get('categoryId'));
    const hit = given ? resolvePrefill(roots, given) : null;
    if (hit) {
      setAreaId(hit.areaId);
      setCategoryId(hit.categoryId);
    }
  }, [roots, search]);
  const sites = useMemo(() => me.data?.sites ?? [], [me.data]);
  useEffect(() => {
    // Both answers first: with the options in and the organisation's sites still loading, a link's ?siteId= would fail the membership test and be replaced by the default for good.
    if (!opts || !me.data) return;
    // The site the form starts on: the requester's own (a contact linked to the account), else the primary; a link's ?siteId= wins when it names one of the organisation's sites.
    setSiteId((cur) => (cur && sites.some((s) => s.id === cur) ? cur : opts.sites.defaultSiteId ?? ''));
    // A prefilled impact, urgency or service outside what the form offers is dropped rather than refused at submit.
    setImpactId((cur) => (cur && opts.impacts.some((o) => o.id === cur) ? cur : ''));
    setUrgencyId((cur) => (cur && opts.urgencies.some((o) => o.id === cur) ? cur : ''));
    setServiceId((cur) => (cur && opts.services.some((s) => s.id === cur) ? cur : ''));
  }, [opts, me.data, sites]);
  useEffect(() => {
    if (contactPhone === null && me.data) setContactPhone(me.data.user.phone ?? '');
  }, [me.data, contactPhone]);
  // A device that arrived as a bare id (a link, the assistant): its words from the inventory, so the chip never shows an id.
  const unlabelled = device && !device.label ? device : null;
  const deviceLookup = useQuery({
    queryKey: ['portal', 'device-label', unlabelled?.kind ?? '', unlabelled?.id ?? ''],
    queryFn: async () => {
      if (!unlabelled) return null;
      if (unlabelled.kind === 'asset') return (await portalApi.assets({ pageSize: 200, sort: 'name', order: 'asc' })).items.find((a) => a.id === unlabelled.id) ?? null;
      return (await portalApi.cis({ pageSize: 200, sort: 'name', order: 'asc' })).items.find((c) => c.id === unlabelled.id) ?? null;
    },
    enabled: !!unlabelled && canDevices,
    retry: false,
    staleTime: 5 * 60_000,
  });
  useEffect(() => {
    if (!unlabelled || deviceLookup.data === undefined) return;
    const row = deviceLookup.data;
    if (!row) setDevice(null);
    else setDevice('tag' in row ? assetDevice(row) : ciDevice(row));
  }, [unlabelled, deviceLookup.data]);

  const coveredServices = opts?.services ?? [];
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

  // ---- the words of the choices
  const impacts = useMemo(() => choiceWords(opts?.impacts ?? [], IMPACT_WORDS), [opts]);
  const urgencies = useMemo(() => choiceWords(opts?.urgencies ?? [], URGENCY_WORDS), [opts]);
  const askHowMany = rules.askAffectedUsers && !!impactId && !isLowestImpact(opts?.impacts ?? [], impactId);
  const root = roots.find((r) => r.id === areaId) ?? null;
  const categories = useMemo(() => categoryChoices(roots, areaId), [roots, areaId]);
  const chosenCategory = root?.categories.find((c) => c.id === categoryId) ?? null;
  const coverage = coverageNote(chosenCategory ?? root);
  const pickArea = (id: string) => {
    setAreaId(id);
    setCategoryId('');
  };

  // ---- the priority and targets the ticket would get, computed by the server the way creation computes them.
  // Only the fields that decide the result go in the body (and so in the query key): the summary and the details change nothing the page reads back, so typing in them never refetches.
  const previewBody = useMemo<PortalTicketPreviewBody>(
    () => ({ siteId: siteId || null, serviceId: serviceId || null, categoryId: areaId && areaId !== OTHER_AREA ? categoryId || areaId : null, areaOther: areaId === OTHER_AREA, impactId: impactId || null, urgencyId: urgencyId || null, assetId: device?.kind === 'asset' ? device.id : null, ciId: device?.kind === 'ci' ? device.id : null }),
    [siteId, serviceId, areaId, categoryId, impactId, urgencyId, device],
  );
  const debouncedBody = useDebounced(previewBody, PREVIEW_DELAY);
  const targetsReady = !!impactId && !!urgencyId;
  const preview = useQuery({ queryKey: pk.ticketPreview(debouncedBody), queryFn: () => portalApi.previewTicket(debouncedBody), enabled: kind === 'issue' && !!debouncedBody.impactId && !!debouncedBody.urgencyId, staleTime: 60_000, retry: false, placeholderData: keepPreviousData });
  const line = targetsReady && (preview.isPending || (preview.isFetching && !preview.data)) ? 'Working out the priority and the targets…' : preview.isError && targetsReady ? 'The targets could not be worked out right now; your contract decides them when the ticket is raised.' : priorityLine(preview.data, targetsReady);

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
      // The ticket page says what happens next; the toast only names the number (and the files that went with it).
      toast.success(`${t.number} raised`, attached ? { description: `${attached} file${attached === 1 ? '' : 's'} attached.` } : undefined);
      navigate(`/portal/tickets/${t.id}?created=1`);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  function raise() {
    if (kind === 'issue') {
      const count = Number(affectedUsers);
      return portalApi.createTicket({
        type: 'incident',
        title: title.trim(),
        description: description.trim() || null,
        siteId: siteId || null,
        serviceId: serviceId || null,
        categoryId: areaId && areaId !== OTHER_AREA ? categoryId || areaId : null,
        areaOther: areaId === OTHER_AREA,
        impactId: impactId || null,
        urgencyId: urgencyId || null,
        assetId: device?.kind === 'asset' ? device.id : null,
        ciId: device?.kind === 'ci' ? device.id : null,
        affectedUsers: askHowMany && Number.isInteger(count) && count >= 1 ? Math.min(count, 100000) : null,
        contactPhone: rules.askContactPhone && contactPhone?.trim() ? contactPhone.trim().slice(0, 50) : null,
      });
    }
    return portalApi.createTicket({ type: 'request', title: reqSummary.trim(), description: reqNotes.trim() || null, siteId: siteId || null, catalogItemId: itemId || null, formData, serviceId: item?.serviceId ?? (serviceId || null) });
  }

  // ---- what is still missing: the same rules the server enforces, in the same words
  const missing = useMemo(() => issueMissing({ areaId, categoryId, title, description, impactId, urgencyId, siteId, assetId: device?.kind === 'asset' ? device.id : '', ciId: device?.kind === 'ci' ? device.id : '' }, rules), [areaId, categoryId, title, description, impactId, urgencyId, siteId, device, rules]);
  const issueValid = !!opts && missing.length === 0;
  const requestSiteMissing = rules.siteRequired && !siteId;
  const requestValid = !!item && !!detail.data && reqSummary.trim().length >= 3 && formComplete(schema, formData) && !requestSiteMissing;
  const valid = kind === 'issue' ? issueValid : requestValid;
  const missingText = kind === 'issue' ? missingLine(missing) : requestSiteMissing ? `Missing: ${ISSUE_FIELD_WORDS.site}` : null;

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

  // ---- the site field, shared by both paths: auto when one, required when the rule says so, a note when none
  const siteField = (testId: string) =>
    sites.length === 0 ? (
      <Field label="Site" hint="Your organisation has no site on record yet; mention the location in the details if it matters.">
        <Select value="" disabled placeholder="No sites on record" options={[]} data-testid={testId} />
      </Field>
    ) : sites.length === 1 ? (
      <Field label="Site" hint="Your organisation's only site on record.">
        <Select value={siteId} onChange={(e) => setSiteId(e.target.value)} options={sites.map((s) => ({ value: s.id, label: s.name }))} data-testid={testId} />
      </Field>
    ) : (
      <Field label="Site" required={rules.siteRequired} hint="Where the problem is; your own site is chosen for you.">
        <Select value={siteId} onChange={(e) => setSiteId(e.target.value)} placeholder="Select site…" options={sites.map((s) => ({ value: s.id, label: s.name }))} data-testid={testId} />
      </Field>
    );

  const pathWords = chosenPath(roots, areaId, categoryId);
  const p = preview.data;
  const target = (metric: string) => p?.targets.find((t) => t.metric === metric)?.words ?? null;

  // A portal that is not live yet takes no ticket: say so here rather than refuse a filled form on submit.
  if (notLive) {
    return (
      <div className="max-w-5xl" data-testid="portal-new-not-live">
        <PageHeader title="Raise a ticket" breadcrumb={<button className="inline-flex items-center gap-1 hover:underline" onClick={() => navigate('/portal/tickets')}><ChevronLeft className="h-3 w-3" /> My tickets</button>} />
        <EmptyState icon={<Clock className="h-5 w-5" />} title="Raising tickets opens at go-live" description="Your organisation's portal is not live yet. Your account manager is completing the setup; contact them for anything urgent." />
      </div>
    );
  }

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
        <button onClick={() => setKind('issue')} className={cn('card text-left px-4 py-3 transition-colors', kind === 'issue' ? 'border-brand-500 ring-2 ring-brand-500/20' : 'hover:border-brand-300')} data-testid="kind-issue">
          <div className="flex items-center gap-2 font-medium">
            <span className="h-7 w-7 rounded-md bg-red-100 text-red-700 flex items-center justify-center">
              <AlertTriangle className="h-4 w-4" />
            </span>
            Report an issue
          </div>
          <div className="text-[12.5px] text-muted mt-1">Something is broken, slow or not working as expected.</div>
        </button>
        <button onClick={() => setKind('request')} className={cn('card text-left px-4 py-3 transition-colors', kind === 'request' ? 'border-brand-500 ring-2 ring-brand-500/20' : 'hover:border-brand-300')} data-testid="kind-request">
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
          <div className="flex flex-col gap-4" data-testid="issue-form">
            <Card title="What is wrong?">
              {optionsQ.isError || classification.isError ? (
                <ErrorBlock error={optionsQ.error ?? classification.error} retry={() => { void optionsQ.refetch(); void classification.refetch(); }} />
              ) : (
                <div className="flex flex-col gap-4">
                  <Field label="What is it about?" required={rules.areaRequired} hint={areaId === OTHER_AREA ? 'We will classify it for you when it arrives.' : 'The area the problem belongs to; the ticked areas are covered by your contract.'}>
                    <Select
                      value={areaId}
                      onChange={(e) => pickArea(e.target.value)}
                      placeholder={classification.isLoading ? 'Loading…' : 'Choose an area…'}
                      disabled={classification.isLoading}
                      options={[...roots.map((r) => ({ value: r.id, label: `${r.covered === true ? '✓ ' : ''}${r.customerLabel}${r.covered === false ? ' · not covered by your contract' : ''}` })), { value: OTHER_AREA, label: 'Something else' }]}
                      data-testid="issue-area"
                      autoFocus={!title}
                    />
                  </Field>
                  {root && (
                    <Field label="More precisely" required={rules.categoryRequired} hint={rules.categoryRequired ? undefined : 'Optional; leave Not sure and we will narrow it down.'}>
                      <Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} placeholder="Not sure" options={categories.map((c) => ({ value: c.id, label: `${c.label}${c.covered === false ? ' · not covered' : ''}` }))} data-testid="issue-category" />
                    </Field>
                  )}
                  {coverage && (
                    <div className={cn('-mt-2 inline-flex items-start gap-1.5 text-[12px]', coverage.tone === 'good' ? 'text-emerald-700' : 'text-amber-800')} data-testid="issue-coverage" data-tone={coverage.tone}>
                      {coverage.tone === 'good' ? <ShieldCheck className="h-3.5 w-3.5 mt-0.5 shrink-0" aria-hidden /> : <ShieldOff className="h-3.5 w-3.5 mt-0.5 shrink-0" aria-hidden />}
                      <span>{coverage.text}</span>
                    </div>
                  )}
                  <Field label="Summary" required hint="One line, as you would say it to the service desk.">
                    <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Internet is down at the Pune office" maxLength={300} data-testid="issue-title" />
                  </Field>
                  <Field label="What happened?" required={rules.detailsRequired} hint={`What you see, since when, what you tried.${rules.detailsRequired && rules.detailsMinChars > 1 ? ` At least ${rules.detailsMinChars} characters.` : ''} A pasted screenshot is attached.`}>
                    <Textarea value={description} onChange={(e) => setDescription(e.target.value)} className="min-h-[120px]" onPaste={pasteFiles} data-testid="issue-description" />
                  </Field>
                </div>
              )}
            </Card>

            <Card title="Who is affected, and how urgent is it?">
              <div className="flex flex-col gap-4">
                <Field label="Who is affected?" required={rules.impactUrgencyRequired}>
                  <ChoiceCards name="Who is affected?" options={impacts.map((o) => ({ value: o.id, label: o.label, hint: o.hint }))} value={impactId} onChange={setImpactId} data-testid="issue-impact" />
                </Field>
                {askHowMany && (
                  <Field label="How many people, roughly?" hint="Optional; it helps us judge the size of the problem." className="sm:max-w-[200px]">
                    <Input type="number" inputMode="numeric" min={1} max={100000} value={affectedUsers} onChange={(e) => setAffectedUsers(e.target.value)} placeholder="e.g. 25" data-testid="issue-affected-users" />
                  </Field>
                )}
                <Field label="How urgent is it?" required={rules.impactUrgencyRequired}>
                  <ChoiceCards name="How urgent is it?" options={urgencies.map((o) => ({ value: o.id, label: o.label, hint: o.hint }))} value={urgencyId} onChange={setUrgencyId} data-testid="issue-urgency" />
                </Field>
                <div className={cn('rounded-lg border px-3 py-2.5 text-[13px] flex items-start gap-2', targetsReady && p?.priority ? 'border-default bg-surface-2' : 'border-dashed border-default text-muted')} data-testid="issue-priority-line" data-ready={targetsReady && !!p?.priority}>
                  {targetsReady && p?.priority ? <Check className="h-4 w-4 text-emerald-700 mt-0.5 shrink-0" aria-hidden /> : <Info className="h-4 w-4 text-subtle mt-0.5 shrink-0" aria-hidden />}
                  <span>{line}</span>
                </div>
              </div>
            </Card>

            <Card title="Where, and what else helps">
              <div className="flex flex-col gap-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {siteField('issue-site')}
                  <Field label="Service" hint={coveredServices.length ? 'Optional; the service your contract covers that this concerns.' : 'No covered services on record; leave it and we will route the ticket.'}>
                    <Select value={serviceId} onChange={(e) => setServiceId(e.target.value)} placeholder="Not sure / general" options={coveredServices.map((s) => ({ value: s.id, label: s.name }))} disabled={!coveredServices.length} data-testid="issue-service" />
                  </Field>
                </div>
                {canDevices && (
                  <Field label="Affected device or system" required={rules.deviceRequired} hint={rules.deviceRequired ? 'Search your inventory by name, tag or hostname.' : 'Optional; search your inventory by name, tag or hostname.'}>
                    <div data-testid="issue-device">
                      <DevicePicker value={device} onChange={setDevice} siteId={siteId || null} disabled={create.isPending || deviceLookup.isFetching} />
                    </div>
                  </Field>
                )}
                {rules.askContactPhone && (
                  <Field label="Best number to call" hint="Optional; from your profile, change it for this ticket if needed." className="sm:max-w-[280px]">
                    <Input type="tel" value={contactPhone ?? ''} onChange={(e) => setContactPhone(e.target.value)} maxLength={50} placeholder="+91 …" data-testid="issue-phone" />
                  </Field>
                )}
                <Field label="Screenshots or files" hint="Optional; a screenshot pasted into the details box is attached too.">
                  <FilePicker files={files} onChange={setFiles} disabled={create.isPending} />
                </Field>
              </div>
            </Card>
          </div>

          <div className="flex flex-col gap-3">
            <Card title="Your ticket" data-testid="portal-issue-summary">
              <dl className="flex flex-col gap-2">
                <RailRow label="About" testId="summary-about">{pathWords ?? <span className="text-muted">Choose what it is about</span>}</RailRow>
                <RailRow label="Priority" testId="summary-priority">{targetsReady && p?.priority ? <span className="font-medium">{p.priority.label}</span> : <span className="text-muted">From who is affected and how urgent</span>}</RailRow>
                <RailRow label="Targets" testId="summary-targets">
                  {targetsReady && p && (target('response') || target('resolution')) ? (
                    <>
                      {target('response') && <span>First response within {target('response')}</span>}
                      {target('response') && target('resolution') && <span className="text-subtle"> · </span>}
                      {target('resolution') && <span>resolution within {target('resolution')}</span>}
                      {p.contract && <span className="block text-[11.5px] text-muted">{[p.contract.slaPolicyName, p.contract.name].filter(Boolean).join(' · ')}</span>}
                    </>
                  ) : (
                    <span className="text-muted">Set by your contract</span>
                  )}
                </RailRow>
                {p && targetsReady && (
                  <RailRow label="Contract" testId="summary-scope">
                    <span className={cn('inline-flex items-center gap-1', p.scope.status === 'in_scope' ? 'text-emerald-700' : p.scope.status === 'out_of_scope' ? 'text-amber-800' : 'text-muted')}>
                      {p.scope.status === 'in_scope' ? <ShieldCheck className="h-3.5 w-3.5" aria-hidden /> : p.scope.status === 'out_of_scope' ? <ShieldOff className="h-3.5 w-3.5" aria-hidden /> : null}
                      {p.scope.label}
                    </span>
                  </RailRow>
                )}
                <RailRow label="Site" testId="summary-site">{sites.find((s) => s.id === siteId)?.name ?? <span className="text-muted">{sites.length ? 'Not chosen' : 'None on record'}</span>}</RailRow>
                {canDevices && <RailRow label="Device" testId="summary-device">{device?.label ? device.label : <span className="text-muted">None named</span>}</RailRow>}
                <RailRow label="Handled by" testId="summary-handled-by">{targetsReady && p ? p.handledBy : <span className="text-muted">Routed when it is raised</span>}</RailRow>
                <RailRow label="Approval" testId="summary-approval">Not needed</RailRow>
              </dl>
            </Card>
            <KnownErrorSuggestions q={title} serviceId={serviceId || null} title="Known issues with a workaround" />
            <KbSuggestions q={title} serviceId={serviceId || null} title="This might help right away" />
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
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">{siteField('request-site')}</div>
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

      <div className="sticky bottom-0 mt-4 -mx-4 md:-mx-5 px-4 md:px-5 py-3 bg-surface/90 backdrop-blur border-t border-default flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
        {missingText && <span className="text-[12.5px] text-muted mr-auto min-w-0 truncate" data-testid="issue-missing">{missingText}</span>}
        <Button variant="ghost" onClick={() => navigate('/portal/tickets')}>
          Cancel
        </Button>
        <Button onClick={() => create.mutate()} loading={create.isPending} disabled={!valid} icon={<Send className="h-4 w-4" />} title={missingText ?? undefined} data-testid="issue-submit">
          {uploadNote ?? (kind === 'issue' ? 'Report issue' : 'Submit request')}
        </Button>
      </div>
    </div>
  );
}
