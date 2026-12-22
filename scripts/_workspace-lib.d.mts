export interface DeliveryProfile {
  compress?: 'on' | 'off';
  /** DISPLAY name ("Acme 3D HMI") — never a key. */
  project?: string;
  /** Repository-level slug; defaults to the config file name. */
  customer?: string;
  /** Every project folder this customer repository carries (§2.10). Empty for a `standard` customer. */
  projects?: string[];
  /** Register `delivery.managedProjects`: folders every delivery replaces without a prompt. */
  managedProjects?: string[];
  /** Relationship kind from the customer register; a `standard` customer is delivered projectless. */
  kind?: 'development' | 'standard';
  /**
   * True when this delivery goes into the ONE repository shared by all standard
   * customers (plan-434 §2.7). Nothing customer-specific may be generated into it —
   * above all no `connectLicensePrefill`.
   */
  sharedRepo?: boolean;
  /** Operator lock copied from the register; absent for all other deliveries. */
  share?: { allowed: false };
  /** The one project a resolving load was asked for; `null` for a projectless delivery. */
  projectKey?: string | null;
  configName?: string;
  path?: string;
  tier: 'core' | 'commercial';
  restrictedFeatures: string[];
  remote?: string;
  mirror?: string | null;
  connectChannel?: 'stable' | 'beta';
  connectLicenseKey?: string;
}

/** What one delivery wrote into a customer repository (plan-738 §2.4). */
export interface DeliverySnapshot {
  version: string;
  generatedAt: string;
  remoteEmpty: boolean;
  /** The remote was EMPTY, so every project folder was seeded. */
  firstDelivery: boolean;
  /**
   * The remote had content but no `delivery/*` tag. Not a first delivery: only
   * the project folders genuinely missing from the clone are seeded.
   */
  untagged: boolean;
  /** Newest existing delivery tag; the tier gate reads its inventory from it. */
  baselineTag: string | null;
  /** Project folders written because they did not exist in the clone. */
  seeded: string[];
  /** Project folders replaced because `--projects` named them. */
  replaced: string[];
  /** Leftover pre-738 `.vendor-*` conflict sidecars removed from `projects/` (F11). */
  sidecarsRemoved: string[];
}

/** The baseline of a customer clone, decided by a real tag scan (§2.4.5). */
export interface DeliveryBaseline {
  remoteEmpty: boolean;
  tags: string[];
  /** Content, but no `delivery/*` tag — an existing delivery whose tags are gone. */
  untagged: boolean;
  /** The remote is empty. The ONLY case that seeds every project folder. */
  firstDelivery: boolean;
  baselineTag: string | null;
}

/** One project folder's answer to "what would a `--projects` replace destroy?" */
export interface ProjectReplacePreviewEntry {
  name: string;
  diff: { added: string[]; changed: string[]; removed: string[] };
  affected: number;
}

export interface ProjectReplacePreview {
  projects: ProjectReplacePreviewEntry[];
  total: number;
}
export interface FeatureRegistration { adapter: string; requires: string[]; status: 'stable' | 'beta' | 'development'; activation: string[]; sources: string[]; docs: string[]; internalBody?: string; sync?: true; after?: string[] }
export interface TierManifest { defaults: string; rules: Array<Record<string, any>>; registrations: Record<string, FeatureRegistration>; path: string }
export function loadTierManifest(path: string): TierManifest;
export { resolveTier, featureTier, deliverableFeatures, deliverableSourceExcludes } from './lib/rv-deliverable-features.mjs';
/** Same delivery source selection as {@link stageFilteredSourceTree}. */
export function sourceAllowed(resolved: ReturnType<typeof import('./lib/rv-deliverable-features.mjs').resolveTier>, profile: { tier: DeliveryProfile['tier']; restrictedFeatures?: DeliveryProfile['restrictedFeatures'] }): boolean;
/** plan-679 Phase 3: the delivery tiers of a customer workspace. */
export const DELIVERY_TIERS: readonly string[];
/** plan-679 Phase 3: the private package.json as a customer workspace receives it (pruned). */
export function prunedPrivateManifest<T extends Record<string, any>>(manifest: T): T;
/** One row of the public feature catalog `features.catalog.json` (plan-646 §2.3). */
export interface FeatureCatalogRow {
  id: string;
  label: string;
  group: 'visualize' | 'simulate' | 'build' | 'connect' | 'interfaces' | 'integrate';
  summary: string;
  edition?: 'community';
  status?: 'beta';
  ids?: string[];
  docs?: string;
  demo?: { doc: string; mode?: string };
  public?: boolean;
  /** Fixed column texts (e.g. the CONNECT interfaces); such a row carries no edition, ids, status or demo. */
  cells?: FeatureCatalogCells;
}
/** The three column texts of a `cells` row, each a non-empty string. */
export interface FeatureCatalogCells { community: string; commercial: string; demo: string }
export interface FeatureCatalog {
  version: 1;
  editions: { community: string; commercial: string; demo: string };
  groups: Array<{ id: FeatureCatalogRow['group']; label: string; note?: string }>;
  rows: FeatureCatalogRow[];
}
export const FEATURE_CATALOG_FILE: string;
/** Generated build inputs the staging copies as-is when present (plan-646 F3b). */
export const CORE_GENERATED_FILES: string[];
export function loadFeatureCatalog(catalogPath?: string): FeatureCatalog;
export function validateFeatureCatalog(catalog: unknown): FeatureCatalog;
export function coreCapabilities(catalog?: FeatureCatalog): string[];
export function coreCapabilityProse(catalog?: FeatureCatalog): string;
export function catalogLabelsByRegistration(catalog?: FeatureCatalog): Map<string, string>;
export function loadDeliveryConfig(privateRoot: string, projectKey: string, manifest?: TierManifest): DeliveryProfile;
export function loadDeliveryConfigByCustomer(privateRoot: string, customer: string, manifest?: TierManifest): DeliveryProfile;
export function listDeliveryConfigs(privateRoot: string, manifest?: TierManifest): DeliveryProfile[];
export function hasDeliveryConfig(privateRoot: string, projectKey: string): boolean;
export interface SharedDeliveryTarget {
  org: string;
  repo: string;
  remote: string;
  /** Slugs of every customer receiving this one repository, sorted. */
  customers: string[];
}
export function sharedDeliveryTarget(privateRoot: string, manifest?: TierManifest): SharedDeliveryTarget | null;
/** Why this register entry has no git delivery, or `null` when it has one. The ONE rule. */
export function undeliverableReason(customer: { customer: string; delivery: { channel: string } }): string | null;
export function generateCustomerPrivatePlugins(manifest: TierManifest, profile: DeliveryProfile, audience?: string): string;
export function renderFeatureMatrix(
  manifest: TierManifest,
  deliveries: DeliveryProfile[],
  customerProjectKey?: string | null,
  projectPlugins?: Array<{ file: string; name: string }> | null,
  /** `catalog` (plan-2588): the feature catalog of the delivered core; default this checkout's. */
  options?: { customerScoped?: boolean; audience?: string; catalog?: FeatureCatalog },
): string;
/**
 * Stages public/demo-realvirtual/ into <destinationRoot>/projects/demo-realvirtual/,
 * DELETING whatever was there first (plan-737 F4: always overwrite).
 * Returns false when the core tree carries no demo folder.
 */
export function copyDemoRealvirtualFolder(coreRoot: string, destinationRoot: string): boolean;
/**
 * Documents delivered only with a matching tier entitlement. EMPTY since plan-739 — the mechanism
 * is kept, its two former members are unconditional now.
 */
export const CONDITIONAL_DELIVERED_DOCS: Map<string, string>;
/**
 * Rewrites links in the copied core Markdown so a target the delivery does not carry degrades to
 * plain text instead of reaching {@link assertNoBrokenDocLinks} as a hard failure. `workspaceRoot`
 * is the delivery destination root; `coreOutput` the `realvirtual-web/` tree inside it.
 */
export function curateCoreMarkdownLinks(workspaceRoot: string, coreOutput: string): void;
/** Fails when a delivered Markdown file links a relative path that is absent from the tree. */
export function assertNoBrokenDocLinks(stagingRoot: string): void;
export function stageFilteredSourceTree(options: Record<string, any> & {
  onlinePublish?: boolean;
  selfHosted?: GeneratedSettingsOptions['selfHosted'];
}): { workspaceRoot: string; coreRoot: string; privateRoot: string | null; project: any; projectKey: string | null; projectKeys: string[]; delivery: any; manifest: TierManifest };
export function compressWorkspaceProjects(
  staged: { workspaceRoot: string; coreRoot: string; delivery?: { compress?: 'on' | 'off' } | null },
  options?: Partial<import('./lib/rv-publish-draco.mjs').PublishDracoContext> & { log?: (line: string) => void },
): Promise<import('./lib/rv-publish-draco.mjs').PublishDracoReport[]>;
export function assertNoCrossTierLeak(workspaceRoot: string, manifest: TierManifest, profile: DeliveryProfile, audience?: string): void;
export function assertWorkspaceGuards(workspaceRoot: string, options?: Record<string, any>): void;
export function buildEnvironment(workspaceRoot: string, coreRoot: string, options?: Record<string, any>, inherited?: Record<string, string | undefined>): Record<string, string | undefined>;
export function assertLfsPointer(repoRoot: string): void;
/** Fails when a tracked file of `projects/<key>` is still an unfetched Git LFS pointer. */
export function assertNoUnfetchedLfsObjects(privateRoot: string, key: string, files: Iterable<string>): void;
/** Fails when `projects/<key>` carries any change or untracked, unignored file. */
export function assertProjectTreeClean(privateRoot: string, key: string): void;
export function libraryGitGuard(privateRoot: string): (folder: string) => void;
export function assertNoSentinelInArtifacts(distRoot: string, sentinels: string[]): void;
export function gitProvenance(repoRoot: string, options?: { requireTag?: boolean }): { commit: string; tags: string[] };
/** plan-2588: the source roots of a delivery (see `lib/rv-source-roots.mjs`). */
export { SOURCE_ROOT_FLAGS, resolveSourceRoots, sourceRootArgv, sourceRootArgvSlots } from './lib/rv-source-roots.mjs';
export type { SourceRoots } from './lib/rv-source-roots.mjs';
export function readPlasticChangeset(workspaceRoot: string): number | null;
export function hashTree(root: string, excludes?: string[]): string;
/** plan-2329: whether `@rv-ext` is wired (tsconfig paths/include + generated vite config). Demo/public never;
 *  hosted (or a `hosted-link` delivery) only when the register enables it; every customer workspace delivery
 *  ALWAYS (the stub covers a missing folder); no delivery (an unscoped build) never. */
export function extensionsWiringEnabled(
  delivery: { extensions?: { enabled?: unknown } | null; sharedRepo?: boolean; channel?: string; [key: string]: unknown } | null | undefined,
  options?: { hosted?: boolean; publicDemo?: boolean },
): boolean;
/** plan-2329: writes the workspace `tsconfig.json` paths and the `tsconfig.full.json` include (with `../extensions` when wired). */
export function writeWorkspaceTsconfig(coreOutput: string, extensionsEnabled?: boolean): void;
export function runBuild(workspaceRoot: string, options?: Record<string, any>): { coreRoot: string; distDir: string; dryRun: boolean };
export function assertBuildProvenance(distDir: string, expected?: Record<string, any>): Record<string, any>;
export function applySnapshot(
  stagedRoot: string,
  cloneRoot: string,
  options?: {
    version?: string;
    /** Project folders to replace as an exact snapshot; ignored on a first delivery. */
    replaceProjects?: string[];
    log?: (line: string) => void;
  },
): DeliverySnapshot;
export function detectDeliveryBaseline(clone: string): DeliveryBaseline;
/**
 * Resolves `--projects` names against what this delivery carries. `all` means
 * every vendor project plus the demo, never a folder the customer created.
 * Throws on an unknown name, naming the right spelling for a case-only miss.
 */
export function resolveRequestedProjects(requested: string[] | string, available: string[]): string[];
/** Lists what a `--projects` replace would overwrite or delete — call BEFORE applySnapshot. */
export function previewProjectReplace(
  stagedRoot: string,
  cloneRoot: string,
  names: string[],
  options?: { log?: (line: string) => void },
): ProjectReplacePreview;
/** Thrown when a `--projects` replace was neither confirmed nor forced; carries exitCode 1. */
export class ProjectReplaceAbort extends Error {
  exitCode: number;
}
export function confirmProjectReplace(
  preview: ProjectReplacePreview,
  options?: {
    force?: boolean;
    log?: (line: string) => void;
    interactive?: boolean;
    ask?: (question: string) => string;
  },
): { confirmed: boolean; reason: 'no-deviation' | 'force' | 'interactive' };
export function formatSnapshotSummary(snapshot: DeliverySnapshot): string;
/** The paragraph the first delivery under the new model puts in its commit message (F9). */
export function changeoverCommitNote(
  previousManifestVersion: number | null,
  snapshot?: DeliverySnapshot | { sidecarsRemoved?: string[] } | null,
): string;
export function createDeliveryManifest(options: Record<string, any>): Record<string, any>;

// ─── delivery-manifest baseline (plan-738 §2.8) ──────────────────────────
export const DELIVERY_MANIFEST_VERSION: number;
export function baselineTagFor(version: string): string;
export function readDeliveryManifest(raw: unknown): {
  manifestVersion: number;
  baselineTag: string | null;
  projects: Record<string, any>;
  [key: string]: any;
};
export function withDeliveryBaseline(
  base: Record<string, any>,
  // Extra keys on a project entry are accepted and ignored: a caller may still be
  // handing over an old-shaped entry, and v3 simply has nowhere to put the rest.
  options: { version: string; projects?: Record<string, { schemaVersion?: number | null; [key: string]: any }> },
): Record<string, any>;
export function parseLsFiles(output: string): Record<string, string>;
export function parseLsTree(output: string): Record<string, string>;
export interface PrivateSourceInventory { count: number; sha256: string; paths: string[] }
export interface BaselineSourceInventory { paths: string[]; trusted: boolean; reason: string | null }
export interface PrivateSourceDiff {
  gated: boolean;
  trusted: boolean;
  reason: string | null;
  added: string[];
  removed: string[];
  /** plan-679: approved paths that no longer arrive as new (only with `approved`). */
  approvedUnused?: string[];
}
export function inventoryDigest(paths: readonly string[]): string;
/** plan-679 Phase 4: the baseline tag from the existing delivery tags and the HEAD manifest's name. */
export function selectBaselineTag(tags: readonly string[], namedTag: string | null | undefined): string | null;
/** plan-679 Phase 4: the baseline inventory of a remote, via a bare blob-filtered clone (read-only). */
export function readRemoteBaselineInventory(remote: string, options?: { tmpBase?: string; timeoutMs?: number }): {
  remoteEmpty: boolean;
  untagged: boolean;
  baselineTag: string | null;
  inventory: BaselineSourceInventory | null;
  damage: string | null;
};
export function collectPrivateSourceInventory(workspaceRoot: string): PrivateSourceInventory;
export function parseBaselineSourceInventory(baseline: string | Record<string, any> | null | undefined): BaselineSourceInventory | null;
export function diffPrivateSourceInventory(baseline: BaselineSourceInventory | null, current: PrivateSourceInventory): PrivateSourceDiff;
export function assertPrivateSourceInventory(
  baseline: BaselineSourceInventory | null,
  current: PrivateSourceInventory,
  options?: { acceptNew?: boolean; approved?: readonly string[] | null },
): PrivateSourceDiff;
export function readBaselineSourceInventory(clone: string, baselineTag: string | null): BaselineSourceInventory | null;
export function deliveryChangelog(coreRoot: string, previousCoreCommit: string | null, options?: { limit?: number }): string;
/** plan-679 Phase 5/6: CHANGELOG.md sections, byte-preserving. */
export function parseChangelogSections(text: string): {
  preamble: string;
  sections: Array<{ unreleased: boolean; version: string | null; date: string | null; heading: string; body: string }>;
};
export function stripInternalBlock(body: string): string;
export function normalizeReleaseNotes(text: string): string;
export function releaseNotesFromChangelog(text: string, fromVersion: string | null, toVersion: string): string;
export function releaseNotesBetween(coreRoot: string, fromVersion: string | null, toVersion: string): string;
export function versionOfBaselineTag(tag: string | null | undefined): string | null;
/** `null` when `after` promotes `## Unreleased` into exactly the approved `version` section; else the reason. */
export function changelogPromotionProblem(before: string, after: string, version: string, approvedText: string): string | null;

/**
 * Options for {@link generatedSettings} (plan-721 F7).
 *
 * Both are opt-in and both default to "behave exactly as before": a delivery
 * that passes neither produces the file this function has always produced.
 */
export interface GeneratedSettingsOptions {
  /**
   * Leave `defaultModel` OUT of the delivered `settings.json` entirely — not
   * blank, absent. An appliance boots from `project.json`, and a second copy of
   * "which document opens first" baked into the runtime is the LOP-116 class of
   * bug: two answers that drift, with the stale one winning.
   */
  omitDefaultModel?: boolean;
  /**
   * Workspace mode to lock the deployment into (`"hmi"` for a kiosk). Written
   * as `mode: { lock }` and read by `main.ts` BEFORE the boot resolves what to
   * open. A blank value writes nothing.
   */
  modeLock?: string;
  /** Dedicated origin only. true writes "./", a string specifies the directory. */
  selfHosted?: boolean | string;
}

export function generatedSettings(
  project: Record<string, any> | null | undefined,
  delivery: Record<string, any>,
  connectPin: Record<string, any> | null | undefined,
  options?: GeneratedSettingsOptions,
): Record<string, any>;
