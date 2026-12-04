import type { ConfigOption } from '@/hooks/useLookups';

/** The separator every path label uses ("Network › Firewall Incident › Firewall Down"), the same as the API's. */
export const PATH_SEP = ' › ';

/** Joins the labels present into one path label. */
export const joinPath = (parts: (string | null | undefined)[]) => parts.filter((p): p is string => !!p).join(PATH_SEP);

/** The option's parent chain, root first, read through `byId` (lookups for roots and categories; the session cache for leaves). */
export function ancestorsOf(option: ConfigOption | null | undefined, byId: (id?: string | null) => ConfigOption | undefined): ConfigOption[] {
  const out: ConfigOption[] = [];
  let cur = option?.parentId ? byId(option.parentId) : undefined;
  // Three levels at most (root › category › leaf); the guard keeps a cyclic parent from looping.
  while (cur && out.length < 4) {
    out.unshift(cur);
    cur = cur.parentId ? byId(cur.parentId) : undefined;
  }
  return out;
}

/**
 * "Root › Category" for a category, "Root › Category › Leaf" for a leaf, the label alone for a root or a parentless
 * category. A hit from the tree routes already carries its `pathLabel`; anything else is walked through `byId`.
 */
export function pathLabel(option: ConfigOption | null | undefined, byId: (id?: string | null) => ConfigOption | undefined): string {
  if (!option) return '';
  if (option.pathLabel) return option.pathLabel;
  return joinPath([...ancestorsOf(option, byId).map((a) => a.label), option.label]);
}

/** The path label for an id, or `fallback` while the option is not known yet. */
export const pathLabelOf = (id: string | null | undefined, byId: (id?: string | null) => ConfigOption | undefined, fallback = '…') => {
  if (!id) return '';
  const o = byId(id);
  return o ? pathLabel(o, byId) : fallback;
};

/** The root (top of the chain) of an option, or the option itself when it has no parent. */
export function rootOf(option: ConfigOption | null | undefined, byId: (id?: string | null) => ConfigOption | undefined): ConfigOption | undefined {
  if (!option) return undefined;
  return ancestorsOf(option, byId)[0] ?? option;
}

export interface RootGroup<T extends ConfigOption = ConfigOption> {
  /** The root option, or null for the categories that have no parent. */
  root: ConfigOption | null;
  label: string;
  items: T[];
}

export const UNCATEGORISED_LABEL = 'Uncategorised';

/**
 * Categories grouped by their root for an `optgroup` select or a grouped list: one group per root in the roots'
 * order, parentless categories last under "Uncategorised". Items keep the order they were given.
 */
export function groupByRoot<T extends ConfigOption>(options: T[], byId: (id?: string | null) => ConfigOption | undefined): RootGroup<T>[] {
  const groups = new Map<string, RootGroup<T>>();
  const loose: T[] = [];
  for (const o of options) {
    const root = o.parentId ? byId(o.parentId) : undefined;
    if (!root) {
      loose.push(o);
      continue;
    }
    const g = groups.get(root.id) ?? { root, label: root.label, items: [] };
    g.items.push(o);
    groups.set(root.id, g);
  }
  const ordered = [...groups.values()].sort((a, b) => (a.root!.sortOrder - b.root!.sortOrder) || a.label.localeCompare(b.label));
  if (loose.length) ordered.push({ root: null, label: UNCATEGORISED_LABEL, items: loose });
  return ordered;
}

/**
 * One line of the master's guidance for a change activity (`metadata` written by the generator): the typical risk, whether
 * it is a standard-change candidate, downtime when expected, the customer and security approvals, who validates and the
 * commercial route. Guidance the engineer reads, never a rule the platform enforces. Empty for any other option.
 */
export function attributeHint(metadata: Record<string, unknown> | undefined | null): string {
  if (!metadata) return '';
  const parts: string[] = [];
  const risk = metadata.risk;
  if (typeof risk === 'string') parts.push(`Typical risk ${risk.charAt(0).toUpperCase()}${risk.slice(1)}`);
  if (metadata.standardCandidate === 'yes') parts.push('Standard-change candidate');
  if (metadata.downtime === 'expected') parts.push('Downtime expected');
  if (metadata.customerApproval === 'required') parts.push('Customer approval required');
  else if (metadata.customerApproval === 'conditional') parts.push('Customer approval conditional');
  if (metadata.securityApproval === 'required') parts.push('Security approval required');
  if (metadata.independentTester === true) parts.push('Independent tester');
  else if (metadata.independentTester === false) parts.push('Implementer may validate');
  if (metadata.processRoute === 'commercial_first') parts.push('Commercial first: entitlement before a linked technical change where required');
  return parts.join(' · ');
}
