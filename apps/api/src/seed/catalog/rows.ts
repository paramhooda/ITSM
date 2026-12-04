import type { TreeRow } from './tree';
import incidentTreeJson from './data/incident-tree.json';
import activityTreeJson from './data/activity-tree.json';
import changeActivitiesJson from './data/change-activities.json';
import reportJson from './data/report.json';

/**
 * The generated data files as typed rows, in a module of their own so the seed
 * (`index.ts`) and the routing table (`routing.ts`) can both read them without
 * importing each other.
 */

interface TreeFile {
  roots?: TreeRow[];
  categories?: TreeRow[];
  leaves?: TreeRow[];
}

const incidentTree = incidentTreeJson as unknown as TreeFile;
const activityTree = activityTreeJson as unknown as TreeFile;
const changeActivities = changeActivitiesJson as unknown as TreeFile;

/** The generator's report (`data/report.json`): counts, normalisations, inactive rows, platform rows. Tests and the seed log read it, never a typed-in number. */
export const CATALOG_REPORT = reportJson as unknown as {
  counts: {
    options: { roots: number; categories: number; leaves: number };
    platform: { roots: number; categories: number; leaves: number };
    totals: { roots: number; categories: number; leaves: number };
    incident: { areas: number; catalogs: number; types: number; other: number; inactiveCatalogs: number; inactiveTypes: number };
    activity: { mains: number; subs: number; shared: number; requestOnly: number; changeOnly: number; changeActivities: number };
    request: { items: number; approval: Record<string, number>; approvals: number; classes: Record<string, number>; portalHidden: number; formsApplied: number; formsByKind: Record<string, number>; teams: Record<string, number>; assignmentGroups: Record<string, number>; approvalAnomalies: number };
    change: { standardCandidates: number; lowRiskCandidates: number; mediumRiskCandidates: number; destructiveLowRisk: number; commercialFirst: number; sdwanAdditions: number };
  };
  roots: { key: string; label: string; domain: string; appliesTo: string[]; source: string; sourceNames: string[] }[];
  loadedInactive: { key: string; label: string; root: string; activeCopy: string; leaves: string[] }[];
  otherLeaves: string[];
  platformAdded: { type: string; key: string; parent?: string }[];
  request: { portalHidden: { key: string; id: string; path: string }[]; forms: Record<string, { title: string; fields: string[]; items: number; names: string[] }>; approvalAnomalies: Record<string, { id: string; key: string; path: string; approval: string; class: string }[]>; repeatedNames: { name: string; items: number }[] };
  changeAttributes: { standardCandidates: { id: string; key: string; path: string; risk: string; destructive: boolean }[]; commercialFirst: { id: string; key: string; path: string }[]; destructiveLowRisk: string[] };
  /** Template keys (`chg_NNNN`): the eight destructive Low-risk candidates, and the 33 non-destructive Low-risk ones the demo activates (Q11, amended). */
  flags: { destructiveLowRisk: string[]; readyToActivate: string[] };
};

/** The rows the three data files define, in load order: roots, categories, leaves. */
export const CLASSIFICATION_ROWS = {
  roots: [...(incidentTree.roots ?? []), ...(activityTree.roots ?? [])],
  categories: [...(incidentTree.categories ?? []), ...(activityTree.categories ?? [])],
  leaves: [...(incidentTree.leaves ?? []), ...(changeActivities.leaves ?? [])],
};
