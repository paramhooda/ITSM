#!/usr/bin/env node
/**
 * UI consistency guard. Fails when a page breaks the contract in docs/DESIGN.md:
 *   - full page reloads (window.location.href) instead of router navigation
 *   - arbitrary hex colours in class names instead of tokens
 *   - the retired "secondary" button variant
 *   - an <h1> outside the shared headers
 *   - a page file without a shared header (PageHeader, RecordHeader, DashboardHero, DashboardFrame, ListShell, AdminLayout) or redirect
 *   - a ListShell page without an empty state
 *   - a page rendering a ConfigTable without the ConfigToolbar (search, filters, breadcrumb, count); a small
 *     sub-panel table opts out with a `// ui-lint: no-toolbar` comment
 *   - the ticket record growing a ribbon or related tabs back (record-ribbon-on-ticket): its anatomy is header,
 *     state banner, conversation and the property groups
 *   - a bare required mark on an enforcement-aware page (required-without-rule): in a file that reads `useEnforcement`,
 *     a `<Field required>` must name the `enforcement.*` setting its mark follows (`rule="enforcement.…"`), so the mark
 *     goes when an administrator relaxes the rule; a column the API cannot do without (a title, a customer) says so
 *     with a `/* ui-lint: schema-required … *\/` comment inside the tag
 * Run: node scripts/ui-lint.mjs   (also `npm run lint:ui` from apps/web, part of the root `verify`)
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'src');
const files = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.tsx?$/.test(name)) files.push(p);
  }
};
walk(root);

/** Files allowed to own an <h1>: the shared headers and the logged-out pages. */
const H1_ALLOWED = [/components\/ui\/index\.tsx$/, /components\/record\/RecordHeader\.tsx$/, /components\/dashboards\/Hero\.tsx$/, /pages\/auth\//];
/** Page files that are not pages in the contract's sense (redirects, logged-out, tab bodies hosted by a page). */
const PAGE_EXEMPT = [/Redirect\.tsx$/, /pages\/auth\//, /Tab\.tsx$/, /FindingsTable\.tsx$/];
const HEADER_MARKERS = ['<PageHeader', '<RecordHeader', '<DashboardHero', '<DashboardFrame', '<ListShell', '<AdminLayout', '<SectionHeader', '<Navigate', '<RecordLayout'];
/** A page that only renders another page (a module alias such as /portal/services/sla) inherits that page's header. */
const isAlias = (src) => /^import \w+Page from '\.\/\w+Page';/m.test(src) && /return <\w+Page\b/.test(src);

const problems = [];
const report = (file, line, rule, text) => problems.push(`${relative(process.cwd(), file)}:${line}  ${rule}  ${text.trim().slice(0, 110)}`);

/** Every `<Field …>` opening tag of a source with its attribute text and line (braces balanced, so an arrow in a prop never ends the tag early). */
export function fieldTags(src) {
  const tags = [];
  const re = /<Field[\s/>]/g;
  let m;
  while ((m = re.exec(src))) {
    let depth = 0;
    let i = m.index + 6;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      else if (ch === '>' && depth === 0) break;
    }
    tags.push({ attrs: src.slice(m.index + 6, i), line: src.slice(0, m.index).split('\n').length });
  }
  return tags;
}
/** A `required` attribute (bare or with a value) without a `rule=` and without the schema-required note. */
export const bareRequired = (attrs) => /(^|\s)required(\s|=|$|\/)/.test(attrs) && !/\brule=/.test(attrs) && !/ui-lint: schema-required/.test(attrs);

for (const file of files) {
  const src = readFileSync(file, 'utf8');
  const lines = src.split('\n');
  const rel = relative(root, file);
  lines.forEach((l, i) => {
    const n = i + 1;
    if (/window\.location\.href\s*=/.test(l)) report(file, n, 'no-reload', l);
    if (/(bg|text|border|ring|from|to|via)-\[#[0-9a-fA-F]{3,8}\]/.test(l)) report(file, n, 'no-hex-colour', l);
    if (/variant=["']secondary["']/.test(l)) report(file, n, 'no-secondary-variant', l);
    if (/<h1[\s>]/.test(l) && !H1_ALLOWED.some((re) => re.test(file))) report(file, n, 'h1-outside-header', l);
  });
  const isPage = /\/pages\/.*Page\.tsx$/.test(file) && !PAGE_EXEMPT.some((re) => re.test(file));
  if (isPage) {
    if (!HEADER_MARKERS.some((m) => src.includes(m)) && !isAlias(src)) report(file, 1, 'page-without-shared-header', rel);
    if (src.includes('<ListShell')) {
      // The table may live in a sibling component (./FindingsTable); its empty state counts.
      const siblings = [...src.matchAll(/from '\.\/(\w+)'/g)].map((m) => join(file, '..', `${m[1]}.tsx`)).filter((p) => { try { return statSync(p).isFile(); } catch { return false; } });
      const sources = [src, ...siblings.map((p) => readFileSync(p, 'utf8'))];
      if (!sources.some((t) => /EmptyState|empty=/.test(t))) report(file, 1, 'list-without-empty-state', rel);
    }
    // Every configuration list gets the same toolbar (search, filters, breadcrumb, count); a page whose
    // ConfigTable is a small sub-panel says so with `// ui-lint: no-toolbar`.
    if (src.includes('<ConfigTable') && !src.includes('<ConfigToolbar') && !/\/\/ ui-lint: no-toolbar\b/.test(src)) report(file, 1, 'config-table-without-toolbar', rel);
    // A page that reads the enforcement registry marks its fields through `rule=`, never with a bare `required` (DESIGN.md).
    if (/\buseEnforcement\b/.test(src)) {
      for (const t of fieldTags(src)) if (bareRequired(t.attrs)) report(file, t.line, 'required-without-rule', `<Field${t.attrs.split('\n')[0]}`);
    }
    // The ticket record is header, state banner, conversation and property groups: no six-tile ribbon, no related-list tabs.
    if (/pages\/tickets\/TicketDetailPage\.tsx$/.test(file)) {
      lines.forEach((l, i) => {
        if (/<RecordRibbon\b|<RelatedTabs\b|<RailTabs\b/.test(l)) report(file, i + 1, 'record-ribbon-on-ticket', l);
      });
      if (!src.includes('<TicketStateBanner')) report(file, 1, 'record-ribbon-on-ticket', 'the ticket record must render <TicketStateBanner');
    }
  }
}

if (problems.length) {
  console.error(`ui-lint: ${problems.length} problem${problems.length === 1 ? '' : 's'}\n` + problems.map((p) => `  ${p}`).join('\n'));
  process.exit(1);
}
console.log(`ui-lint: ${files.length} files, no problems`);
