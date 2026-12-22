// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-model-plugin-manager.ts — Per-model dynamic plugin loading.
 *
 * Each model can have a `plugins/index.ts` that registers model-specific plugins.
 * When a new model loads, the previous model's plugins are unloaded and the new
 * model's plugins are loaded. Core plugins and global private plugins are unaffected.
 *
 * Plugin modules are discovered at build time via import.meta.glob so Vite
 * code-splits them into separate chunks.
 */

import { debug, logInfo, debugWarn } from './engine/rv-debug';
import { applyAppProfile, openStartWindow, type AppIdentity, type AppProfile } from './rv-app-profile';
import { clearProblem, reportProblem } from './hmi/problems-store';
import { codeOpeningOf, sharedHostedPage, trustedPageCodeOrigin, type ByteOrigin } from './engine/rv-script-trust';
import type { RVViewer } from './rv-viewer';
import { applyEnvironmentPreset, hasUserEnvironmentOverride, type EnvironmentPresetName } from './hmi/environment-presets';
import { isContextActive, _subscribe as subscribeUiContext } from './hmi/ui-context-store';
import { modeContext, type ModeId, type ModeLockHandle } from './rv-mode-manager';
import { peekPersistedActivePanels } from './hmi/left-panel-manager';
import type { RuntimeScriptConsent, RuntimeScriptSource } from './rv-script-runtime-loader';
import {
  clearPluginBindingState,
  reportPluginBinding,
  reportPluginFailed,
  reportPluginLoaded,
  type PluginBindingFailure,
} from './rv-plugin-binding-state';

// ─── Types ─────────────────────────────────────────────────────────────

export interface ModelPluginModule {
  /** Document policy, active even while authoring suppresses plugin registration. */
  appProfile?: AppProfile;
  /**
   * Which model filenames (without .glb extension) this module handles.
   *
   * @deprecated Since plan-718: the binding lives on the document row
   * (`documents[].scriptRef`) instead, so it survives a rename and allows one
   * module to serve several documents. Still READ for one release generation so
   * an unmigrated project keeps working (F10); new modules omit it.
   */
  models?: string[];
  /**
   * Optional environment preset applied each time this model loads. Overrides
   * any persisted user values; the user can still adjust them afterwards via
   * the Environment settings tab (changes persist for the session).
   */
  defaultEnvironmentPreset?: EnvironmentPresetName;
  /**
   * Authoring modes (e.g. `['des']`) in which this module stays registered
   * although the planner context is active. Without it, every authoring mode
   * suppresses model plugins for a clean planning workspace — which also drops
   * project simulation logic a DES run needs (an AGV work plan, a dispatcher).
   * The plain planner mode keeps suppressing unless it is listed here too.
   */
  runInAuthoringModes?: readonly ModeId[];
  /** Register all plugins for this model. */
  registerModelPlugins(viewer: RVViewer): void;
  /** Unregister (remove) all plugins that were registered. */
  unregisterModelPlugins(viewer: RVViewer): void;
}

/**
 * The same value seen as a model-plugin module, or null.
 *
 * Structural on purpose: a runtime module may arrive as a class that was
 * `new`-ed, as an exported instance, or as a namespace of two named exports.
 * What makes it usable is the pair of methods, not the export style.
 */
export function asModelPluginModule(value: unknown): ModelPluginModule | null {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return null;
  const candidate = value as Partial<ModelPluginModule>;
  if (typeof candidate.registerModelPlugins !== 'function') return null;
  if (typeof candidate.unregisterModelPlugins !== 'function') return null;
  return candidate as ModelPluginModule;
}

/**
 * Stable model identity used by model plugins and signature-unlock storage.
 * Query strings, a `rvproject:` scheme, and the final .glb suffix are ignored.
 */
export function resolveModelName(url: string): string {
  // A project document opens as `rvproject:<project-relative path>` (plan-726).
  // A ROOT-LEVEL document has no slash in that path, so without stripping the
  // scheme the "basename" came out as `rvproject:DemoRealvirtualWeb` and no
  // model plugin matched — the public demo lost its failure-message show and
  // every other model-specific plugin (2026-09-02, /demo after plan-737 made
  // the demo documents root-level).
  const withoutScheme = url.replace(/^rvproject:/, '');
  const withoutQuery = withoutScheme.split('?')[0];
  const lastSlash = withoutQuery.lastIndexOf('/');
  const fileName = lastSlash >= 0 ? withoutQuery.substring(lastSlash + 1) : withoutQuery;
  return fileName.replace(/\.glb$/i, '');
}

// ─── Plugin Module Discovery ───────────────────────────────────────────

// Vite resolves these globs at build time and code-splits each match.
// Public model plugins (in the main project)
//
// MUST be gated behind __RV_EMBED__, for the same reason the private glob below
// is gated behind __RV_HAS_PRIVATE__: the glob is lazy, so every model plugin
// becomes its own async chunk that is EMITTED even when nothing ever fetches it.
// The embed build never loads a model plugin, but two of them (DemoRealvirtualWeb,
// DemoProcessIndustry) pull FpvPlugin, which is a React component — so React landed
// in dist-embed and broke the plan-326 AP1 guard "no React anywhere in the output"
// (found 2026-08-30). The dead branch and every chunk behind it is eliminated by Rollup.
const pluginModuleImporters: Record<string, () => Promise<ModelPluginModule>> =
  __RV_EMBED__
    ? {}
    : import.meta.glob<ModelPluginModule>([
        '/src/plugins/models/*/index.ts',
        '/src/plugins/models/*/index.tsx',
      ], { eager: false });

// Private project plugin modules
// Glob paths in Vite are relative to the importing file's location (src/core/).
// MUST be gated behind __RV_HAS_PRIVATE__: import.meta.glob matches whatever is
// on disk, so on a machine WITH the private folder a forced-public build
// (VITE_PUBLIC_BUILD=1) would otherwise bundle customer project plugins into
// the public bundle — and break on @rv-private imports that have no stub. The
// dead branch (and every chunk behind it) is eliminated by Rollup.
//
// The roots of the canonical checkout (`realvirtual-WebViewer-Private~/projects`,
// `realvirtual-web-pro/projects`) hold EVERY private project — Development and
// every customer. They are searched by the dev server only (plan-2828): a
// production build from the canonical checkout used to emit the plugins of all
// of them, customer projects included, plus their sources (the `?raw` glob
// below). A delivered or hosted build runs in a generated workspace whose own
// `projects/` holds just the shipped project; that root stays in every build.
const privatePluginModuleImporters: Record<string, () => Promise<ModelPluginModule>> = {
  ...(__RV_HAS_PRIVATE__ && import.meta.env.DEV && __RV_DEV_SERVER__
    ? import.meta.glob<ModelPluginModule>([
        '../../../realvirtual-WebViewer-Private~/projects/*/plugins/**/*.ts',
        '../../../realvirtual-WebViewer-Private~/projects/*/plugins/**/*.tsx',
        '../../../realvirtual-web-pro/projects/*/plugins/**/*.ts',
        '../../../realvirtual-web-pro/projects/*/plugins/**/*.tsx',
      ], { eager: false })
    : {}),
  ...(__RV_HAS_PRIVATE__
    ? import.meta.glob<ModelPluginModule>([
        '../../../projects/*/plugins/**/*.ts',
        '../../../projects/*/plugins/**/*.tsx',
      ], { eager: false })
    : {}),
};

// Merge both sets
const allImporters: Record<string, () => Promise<ModelPluginModule>> = {
  ...pluginModuleImporters,
  ...privatePluginModuleImporters,
};

if (import.meta.env.DEV) {
  debug('plugins', `Discovered ${Object.keys(allImporters).length} model plugin module(s)`);
}

/**
 * The SOURCE of each private project plugin module, as text.
 *
 * Same paths as the importer glob above, imported `?raw`. It exists so the
 * migration of §2.7 can read a module's `models: string[]` declaration **without
 * executing the module** — importing every plugin of every project just to read
 * one array would run their side effects and pull their chunks, at project open,
 * for a step that runs once in a project's life.
 *
 * Only the private project roots: a public model plugin lives outside every
 * project and therefore has no project-relative path to become a `scriptRef`.
 *
 * DEV SERVER ONLY, every root (contract-tier-boundary rule 4). A `?raw` glob emits one
 * chunk per file even with `eager: false`, and that chunk IS the file's full TypeScript
 * as a JS string: production builds (deploy:private, customer delivery, CONNECT
 * `-Project`) used to ship the source of every project plugin. Production reads
 * {@link privatePluginMetaImporters} instead: the build extracts the answers the
 * consumers need and ships nothing else.
 */
const privatePluginSourceImporters: Record<string, () => Promise<string>> = {
  ...(__RV_HAS_PRIVATE__ && import.meta.env.DEV && __RV_DEV_SERVER__
    ? import.meta.glob<string>([
        '../../../realvirtual-WebViewer-Private~/projects/*/plugins/**/*.ts',
        '../../../realvirtual-WebViewer-Private~/projects/*/plugins/**/*.tsx',
        '../../../realvirtual-web-pro/projects/*/plugins/**/*.ts',
        '../../../realvirtual-web-pro/projects/*/plugins/**/*.tsx',
      ], { eager: false, query: '?raw', import: 'default' })
    : {}),
  ...(__RV_HAS_PRIVATE__ && import.meta.env.DEV && __RV_DEV_SERVER__
    ? import.meta.glob<string>([
        '../../../projects/*/plugins/**/*.ts',
        '../../../projects/*/plugins/**/*.tsx',
      ], { eager: false, query: '?raw', import: 'default' })
    : {}),
};

/** What the build keeps of a project plugin file: answers, never text. */
export interface PluginSourceMeta {
  /** The `models: [...]` of an aggregator, as {@link declaredModelsIn} reads it. */
  declaredModels: string[];
  hasRegister: boolean;
  hasUnregister: boolean;
}

/**
 * The production counterpart of {@link privatePluginSourceImporters}: the workspace
 * root only, each file reduced AT BUILD TIME (`scripts/_rv-plugin-source-meta.mjs`, via
 * the `rv-plugin-meta` query) to a {@link PluginSourceMeta} literal. Same patterns as the
 * execution glob's workspace root (parity test). Dev uses the raw importers above.
 */
const privatePluginMetaImporters: Record<string, () => Promise<PluginSourceMeta>> = {
  ...(__RV_HAS_PRIVATE__ && !(import.meta.env.DEV && __RV_DEV_SERVER__)
    ? import.meta.glob<PluginSourceMeta>([
        '../../../projects/*/plugins/**/*.ts',
        '../../../projects/*/plugins/**/*.tsx',
      ], { eager: false, query: '?rv-plugin-meta', import: 'default' })
    : {}),
};

/** One reader for both builds: dev reduces the raw text on demand, production gets the literal. */
const pluginSourceInfoImporters: Record<string, () => Promise<PluginSourceMeta>> = {
  ...Object.fromEntries(
    Object.entries(privatePluginSourceImporters).map(([path, load]) => [
      path,
      async (): Promise<PluginSourceMeta> => {
        const source = await load();
        const scan = scanPluginExportsIn(source);
        return {
          declaredModels: declaredModelsIn(source),
          hasRegister: scan.hasRegister,
          hasUnregister: scan.hasUnregister,
        };
      },
    ]),
  ),
  ...privatePluginMetaImporters,
};

/**
 * The `models: [...]` names a plugin source declares; a module it cannot parse yields [].
 * Mirrored at build time by `extractPluginSourceMeta` (scripts/_rv-plugin-source-meta.mjs).
 */
export function declaredModelsIn(source: string): string[] {
  const match = /\bmodels\s*[:=]\s*\[([^\]]*)\]/.exec(String(source ?? ''));
  return match ? [...match[1].matchAll(/['"`]([^'"`]+)['"`]/g)].map(m => m[1]) : [];
}

// Raw aliases avoid pre-consent execution (plugins 5a, D-sec2b-deploy-dir-and-match).
const aggregatorNames: Record<string, () => Promise<string[]>> = {
  ...(__RV_EMBED__ ? {} : import.meta.glob<string[]>([
    '/src/plugins/models/*/index.{ts,tsx}',
  ], { eager: false, query: '?rv-model-names', import: 'default' })),
  // Canonical-checkout roots: dev server only (plan-2828), like the globs above.
  ...(__RV_HAS_PRIVATE__ && import.meta.env.DEV && __RV_DEV_SERVER__ ? import.meta.glob<string[]>([
    '../../../realvirtual-WebViewer-Private~/projects/*/plugins/**/index.{ts,tsx}',
    '../../../realvirtual-web-pro/projects/*/plugins/**/index.{ts,tsx}',
  ], { eager: false, query: '?rv-model-names', import: 'default' }) : {}),
  ...(__RV_HAS_PRIVATE__ ? import.meta.glob<string[]>([
    '../../../projects/*/plugins/**/index.{ts,tsx}',
  ], { eager: false, query: '?rv-model-names', import: 'default' }) : {}),
};

/**
 * What the project's own plugin module declares, ready for the migration.
 *
 * `projectFolder` is matched case-INSENSITIVELY on the folder before `plugins/`,
 * because a project's folder and its `canonicalName` legitimately differ in case
 * (`Contoso` / `contoso`) and `validate-project.mjs` accepts that on purpose.
 *
 * The regex accepts both spellings in the tree — `export const models = [...]`
 * and `models: [...]` — and a module it cannot parse yields an empty list, which
 * costs a manual binding rather than producing a wrong one.
 */
export async function discoverDeclaredScriptRefs(
  projectFolder: string,
): Promise<Array<{ scriptRef: string; models: string[] }>> {
  const wanted = String(projectFolder ?? '').trim().toLowerCase();
  if (wanted === '') return [];
  const out: Array<{ scriptRef: string; models: string[] }> = [];
  for (const [path, load] of Object.entries(pluginSourceInfoImporters)) {
    // Aggregators only (plan-479 Phase 3, R11). The migration reads exactly one
    // thing — a `models: []` declaration — and that only ever appears in a
    // collecting `index.ts`. With the glob opened this loop would otherwise
    // FETCH the source text of every helper file of the project on every
    // project open (nine of them for a CAD-import showcase model), for an answer none of them can
    // give. Not an execution cost, but a real one, and the `index.` filter in
    // `_findByModelName` does not cover it: that one walks a different glob.
    if (!isAggregatorModulePath(path)) continue;
    const segments = path.replace(/\\/g, '/').split('/');
    const pluginsIdx = segments.indexOf('plugins');
    if (pluginsIdx <= 0) continue;
    if (segments[pluginsIdx - 1].toLowerCase() !== wanted) continue;
    try {
      const { declaredModels } = await load();
      out.push({ scriptRef: segments.slice(pluginsIdx).join('/'), models: declaredModels });
    } catch (e) {
      debugWarn('plugins', `Could not read the declaration in ${path}: ${e}`);
    }
  }
  return out;
}

/**
 * The module paths the build discovered, for tests and diagnostics.
 *
 * Exported so the `__RV_HAS_PRIVATE__` gate is checkable without a build: the
 * one thing that must never be true is a private project path in a public
 * build, and that is a statement about this list.
 */
export function discoveredPluginModulePaths(): string[] {
  return Object.keys(allImporters);
}

/**
 * The exports a project script must carry to be a plugin module (plan-479 F4).
 *
 * `export function registerModelPlugins`, `export const registerModelPlugins =`
 * and `export async function …` are the three spellings that occur in the tree.
 * Deliberately NOT exhaustive: `export { x as registerModelPlugins }` is not
 * matched, exactly as `discoverDeclaredScriptRefs` does not match every
 * spelling of `models: []`. The consequence of a miss is a warning chip on a
 * plugin that works — visible, wrong in the harmless direction, and corrected
 * by the runtime verdict the moment the module actually loads.
 */
function exportRegex(name: string): RegExp {
  return new RegExp(`\\bexport\\s+(?:async\\s+)?(?:function|const|let|var)\\s+${name}\\b`);
}

const REGISTER_EXPORT = exportRegex('registerModelPlugins');
const UNREGISTER_EXPORT = exportRegex('unregisterModelPlugins');

/** What {@link scanPluginExports} found in a file's source text. */
export interface PluginExportScan {
  /** Both halves of the pair are exported — this file can be a plugin module. */
  isPluginModule: boolean;
  hasRegister: boolean;
  hasUnregister: boolean;
  /** The scan could not read the file at all (not in the build, or unreadable). */
  unreadable: boolean;
}

/**
 * {@link scanPluginExports} against a source text that is already in hand.
 *
 * Split out so the RULE is testable without a glob — the glob resolves to
 * whatever happens to be on the machine running the test, which is the one
 * thing a test of the rule must not depend on.
 */
export function scanPluginExportsIn(source: string): PluginExportScan {
  const text = String(source ?? '');
  const hasRegister = REGISTER_EXPORT.test(text);
  const hasUnregister = UNREGISTER_EXPORT.test(text);
  return {
    isPluginModule: hasRegister && hasUnregister,
    hasRegister,
    hasUnregister,
    unreadable: false,
  };
}

/**
 * Does the file at this `scriptRef` export the plugin pair — WITHOUT running it?
 *
 * The same `?raw` mechanism {@link discoverDeclaredScriptRefs} uses, and the
 * reason F4 is answerable at all: the question "is this file a plugin" must not
 * be answered by importing the file, because importing it is precisely what a
 * user who bound the wrong file does not want to happen.
 *
 * `projectFolder` narrows to the open project's copy, case-insensitively on the
 * one segment, exactly like {@link pathIsInProject}. A reference nothing matches
 * comes back `unreadable` — "no answer", which the chip must not paint as "no
 * exports": a project whose code is not in this build resolves at runtime.
 */
export async function scanPluginExports(
  scriptRef: string,
  projectFolder: string | null = null,
): Promise<PluginExportScan> {
  const miss: PluginExportScan = {
    isPluginModule: false, hasRegister: false, hasUnregister: false, unreadable: true,
  };
  const ref = normalizeScriptRef(scriptRef);
  if (ref === '') return miss;
  for (const [path, load] of Object.entries(pluginSourceInfoImporters)) {
    if (!moduleMatchesScriptRef(path, ref)) continue;
    if (!pathIsInProject(path, projectFolder)) continue;
    try {
      const { hasRegister, hasUnregister } = await load();
      return { isPluginModule: hasRegister && hasUnregister, hasRegister, hasUnregister, unreadable: false };
    } catch (e) {
      debugWarn('plugins', `Could not read the source of ${path}: ${e}`);
      return miss;
    }
  }
  return miss;
}

/** What a {@link ModelPluginManager} needs from the outside world. */
export interface ModelPluginManagerOptions {
  /**
   * Override the build-time glob result.
   *
   * The globs resolve to whatever is on disk, which makes the matching rules
   * untestable against a fixed set. Production passes nothing.
   */
  importers?: Record<string, () => Promise<ModelPluginModule>>;
  /**
   * The `scriptRef` of the document being loaded, or null when the model is not
   * a document of the open project (plan-718 §2.6).
   *
   * A seam, not a lookup: the manager must not import the project store — it
   * runs inside `loadModel()` and the composition root already knows both.
   */
  scriptRefProvider?: (ctx: { modelUrl: string; modelName: string }) => string | null | undefined;
  /**
   * The folder of the OPEN project, or null when no project is open (plan-477
   * Phase 0 / F15).
   *
   * A `scriptRef` is project-RELATIVE, and the only entry the discovery glob
   * loads is `plugins/index.ts` — so every project that carries code carries the
   * identical reference, and the reference alone names one module per project.
   * Without this the resolver took whichever of them the glob happened to list
   * first, which is a defect three shipped projects have been carrying silently.
   *
   * A function, and a seam, for the same reason `scriptRefProvider` is one: the
   * manager must not import the project store, and the open project changes
   * underneath a long-lived manager. Returning null keeps the old behaviour,
   * which is what a model that is not a document of any project wants.
   */
  projectFolderProvider?: (ctx: { modelUrl: string; modelName: string }) => string | null | undefined;
  /**
   * Where the project's own files can be read from — the runtime mode of stage
   * 2b (§2.6 mode 2).
   *
   * A function rather than a value because the open project changes underneath a
   * long-lived manager; production hands over the active backend of the moment.
   * Absent (or returning null) means "build mode only", which is exactly what a
   * bundled deploy with no writable project wants.
   */
  runtimeScriptSource?: () => RuntimeScriptSource | null | undefined;
  /**
   * The per-project consent gate (2b.3, R8). Omitting it DENIES: unsandboxed
   * project code must not run because a wiring step was forgotten.
   */
  runtimeScriptConsent?: RuntimeScriptConsent;
  /** Optional run-level gate, before either bundled or runtime project code is imported. */
  projectCodeAllowed?: () => boolean;
}

// ─── scriptRef ↔ module resolution ─────────────────────────────────────

/** One spelling for a reference: `/`-separated, no leading `./` or `/`. */
export function normalizeScriptRef(ref: string): string {
  return String(ref ?? '').trim().replace(/\\/g, '/').replace(/^\.?\//, '');
}

/**
 * Whether a discovered module path IS the file a `scriptRef` names.
 *
 * The reference is project-relative (`scripts/linie1/index.ts`); the glob key is
 * build-relative and spelled differently for each of the four roots
 * (`/src/plugins/models/…`, `../../../realvirtual-WebViewer-Private~/projects/…`).
 * The only thing the two share is the tail, so the match is a **segment-aligned
 * suffix**: `plugins/index.ts` matches `…/Showcase/plugins/index.ts` but never
 * `…/other-plugins/index.ts`.
 *
 * Case-sensitive, like every other match in this module (K3). A reference that
 * differs only in case is a reference to a file that does not exist, and saying
 * so is the migration's job — not something to paper over at resolve time.
 */
export function moduleMatchesScriptRef(modulePath: string, scriptRef: string): boolean {
  const ref = normalizeScriptRef(scriptRef);
  if (ref === '') return false;
  const path = normalizeScriptRef(modulePath).replace(/^(\.\.\/)+/, '');
  return path === ref || path.endsWith(`/${ref}`);
}

/**
 * Whether a discovered module path belongs to the named project (plan-477 F15).
 *
 * `projectFolder === null` means "no open project" and accepts everything —
 * the pre-Phase-0 behaviour, kept for models that are not a document of any
 * project and for the bundled public model plugins, which have no project
 * folder to be in.
 *
 * The comparison is on the folder segment that precedes `plugins/`, matched
 * case-insensitively: a project folder (`Contoso`) and the `canonicalName` the
 * caller holds (`contoso`) legitimately differ in case, and
 * `validate-project.mjs` accepts that on purpose.
 */
export function pathIsInProject(modulePath: string, projectFolder: string | null): boolean {
  const wanted = String(projectFolder ?? '').trim().toLowerCase();
  if (wanted === '') return true;
  const segments = normalizeScriptRef(modulePath).replace(/^(\.\.\/)+/, '').split('/');
  // plan-539 F6b: a bundled public model plugin (`/src/plugins/models/<X>/index.ts`)
  // has no project folder to be in — it ships with every build, the public deploy
  // included, so a project's `scriptRef` may name it from any project.
  if (segments[0] === 'src' && segments[1] === 'plugins' && segments[2] === 'models') return true;
  const pluginsIdx = segments.indexOf('plugins');
  if (pluginsIdx <= 0) return false;
  return segments[pluginsIdx - 1].toLowerCase() === wanted;
}

/**
 * Is this glob path an AGGREGATOR module — a file named `index.*`?
 *
 * The one shape that may carry a legacy `models: string[]` declaration, and
 * therefore the only shape the deprecated name resolver has any reason to
 * IMPORT. Both halves of `_findByModelName` ask this, so the fast path's "which
 * folder is this" and the slow path's "may I execute this" cannot drift apart
 * (plan-479 Phase 3).
 *
 * Exported so a test can assert the rule against the paths Vite really
 * produced, rather than only against injected ones (Finding T6).
 */
export function isAggregatorModulePath(modulePath: string): boolean {
  const segments = String(modulePath ?? '').replace(/\\/g, '/').split('/');
  return segments.findIndex(s => s.startsWith('index.')) > 0;
}

// ─── Manager ───────────────────────────────────────────────────────────

interface HeldProfile {
  readonly docRef: string;
  readonly profile: AppProfile;
  readonly modes: RVViewer['modes'];
  release: () => void;
  modeHandle: ModeLockHandle | null;
}

export class ModelPluginManager {
  private activeModule: ModelPluginModule | null = null;
  private activeModelName: string | null = null;
  private _request = 0;
  private _activeCurrent?: () => boolean;
  private readonly _openingIds = new WeakMap<object, number>();
  /**
   * Loaded modules, keyed by the MODULE's own glob path (plan-718 §2.6, F8).
   *
   * It used to be keyed by model name, which is wrong the moment two documents
   * share one module: the N:1 case imported the same file twice and cached it
   * under two names, so an invalidation could only ever reach one of them. The
   * module path is what `scriptRef` resolves TO, and it is the canonical form of
   * "keyed by scriptRef" — two references to one file collapse onto one entry,
   * and the legacy name paths get the same benefit for free.
   */
  private moduleCache = new Map<string, ModelPluginModule>();
  /** `ref:<scriptRef>` / `name:<modelName>` → module path. The lookup index. */
  private _moduleKeyByLookup = new Map<string, string>();
  private readonly _importers: Record<string, () => Promise<ModelPluginModule>>;
  private readonly _scriptRefProvider: ModelPluginManagerOptions['scriptRefProvider'];
  private readonly _projectFolderProvider: ModelPluginManagerOptions['projectFolderProvider'];
  private readonly _runtimeScriptSource: ModelPluginManagerOptions['runtimeScriptSource'];
  private readonly _runtimeScriptConsent: RuntimeScriptConsent | undefined;
  private readonly _projectCodeAllowed?: () => boolean;
  /**
   * Where the module of the resolution in flight came from, and whether that
   * resolution already published a specific failure (plan-479 Phase 4).
   *
   * Per-resolution scratch rather than durable state: the published state lives
   * in `rv-plugin-binding-state`, and these two only exist so the outer
   * `_findByScriptRef` does not overwrite the inner runtime path's more precise
   * diagnosis with its own vaguer one.
   */
  private _resolvedFrom: 'bundle' | 'runtime' = 'bundle';
  private _reportedFailure = false;

  /** Publish one failure and remember that a specific one was published. */
  private _fail(scriptRef: string, reason: PluginBindingFailure, detail: string): void {
    this._reportedFailure = true;
    reportPluginFailed(scriptRef, reason, detail);
  }

  constructor(opts: ModelPluginManagerOptions = {}) {
    this._importers = opts.importers ?? allImporters;
    this._scriptRefProvider = opts.scriptRefProvider;
    this._projectFolderProvider = opts.projectFolderProvider;
    this._runtimeScriptSource = opts.runtimeScriptSource;
    this._runtimeScriptConsent = opts.runtimeScriptConsent;
    this._projectCodeAllowed = opts.projectCodeAllowed;
  }

  // Share project grants with runtime code (plugins 5a, D-sec3-grant-key).
  externalPluginGate() {
    if (!sharedHostedPage()) return;
    try { return { source: this._runtimeScriptSource?.(), consent: this._runtimeScriptConsent }; }
    catch { return undefined; } // No ID, no grant (plugins 5a, D-5a).
  }

  /**
   * Forget a cached module so the next load re-imports it (R13).
   *
   * The seam the runtime mode of stage 2b needs: saving a new version of a
   * script has to be able to say "the thing you have is stale". Accepts either a
   * `scriptRef` or a module path — a caller that saved a file knows the former.
   */
  invalidateScript(scriptRefOrModulePath: string): void {
    const ref = normalizeScriptRef(scriptRefOrModulePath);
    // Since plan-477 the lookup key carries the project (`ref:<folder>:<ref>`),
    // so one reference can have several entries — invalidate ALL of them, or a
    // saved script would go stale in every project but the one that happened to
    // resolve last.
    const viaLookup = new Set(
      [...this._moduleKeyByLookup]
        .filter(([lookup]) => lookup.startsWith('ref:') && lookup.endsWith(`:${ref}`))
        .map(([, moduleKey]) => moduleKey),
    );
    const keys = [...this.moduleCache.keys()].filter(
      key => viaLookup.has(key)
        || key === scriptRefOrModulePath
        || key === `runtime:${ref}`
        || moduleMatchesScriptRef(key, ref),
    );
    for (const key of keys) {
      this.moduleCache.delete(key);
      for (const [lookup, moduleKey] of [...this._moduleKeyByLookup]) {
        if (moduleKey === key) this._moduleKeyByLookup.delete(lookup);
      }
    }
  }

  // ─── Planner-aware registration state ────────────────────────────────
  // Model plugins are suppressed while the layout planner is active so the
  // user gets a clean planning workspace. Registration deferred until they
  // exit planner mode; unregistered again on re-entry. The state machine:
  //   plannerActive  ⇒  no model plugins registered (regardless of model)
  //   plannerInactive ⇒ activeModule's plugins registered (if a module exists)

  /** True when activeModule's registerModelPlugins has been called and
   *  unregisterModelPlugins has not yet run. */
  private _registered = false;
  /** Most recent viewer ref — needed by the UI-context subscription so it
   *  can register/unregister between model loads. */
  private _lastViewer: RVViewer | null = null;
  /** Current planner-active state, tracked to detect transitions. */
  private _plannerActive = false;
  /**
   * Has the FIRST model of this session been loaded? The persisted left-panel
   * peek in `onModelLoading` is a boot-only prediction and is consulted only
   * while this is false (see the comment there).
   */
  private _bootLoadSeen = false;
  /** Unsub for the UI-context store subscription. */
  private _ctxUnsub: (() => void) | null = null;

  /**
   * The app profile of the open document (plan-2852 D5/D8/D13). It follows the DOCUMENT, not
   * the registration: planner/DES suppression of `registerModelPlugins` never touches it, and a
   * rebuild of the same document (test run, restore) keeps it without a gap.
   */
  private _profile: HeldProfile | null = null;
  /** A registration with a profile failed for this load; the deferred path does not retry it. */
  private _rolledBack = false;

  /** Release the held app profile and its mode lock. Idempotent. */
  releaseAppProfile(): void {
    const held = this._profile;
    if (!held) return;
    this._profile = null;
    try { held.release(); } catch (e) { console.error('[ModelPluginManager] app profile release failed:', e); }
    if (held.modeHandle) held.modes.unlock(held.modeHandle);
    held.modeHandle = null;
    clearProblem('app-profile-mode-lock');
  }

  /** Teardown with the viewer: drop the profile and the context subscription (the viewer disposes the plugins itself). */
  dispose(): void {
    this._request++;
    this.releaseAppProfile();
    this._ctxUnsub?.();
    this._ctxUnsub = null;
    this.activeModule = null;
    this.activeModelName = null;
    this._registered = false;
  }

  /**
   * Install (or keep, or drop) the profile of the module resolved for this document. The same
   * document and the same profile object is a rebuild: nothing changes. Throws when the profile
   * cannot be applied (the caller's registration rollback handles it).
   */
  private _holdAppProfile(
    viewer: RVViewer, mod: ModelPluginModule | null, docRef: string, identity: AppIdentity, current: () => boolean,
  ): void {
    const profile = mod?.appProfile;
    if (!profile) { this.releaseAppProfile(); return; }
    if (this._profile?.docRef === docRef && this._profile.profile === profile) return;
    this.releaseAppProfile();
    const held: HeldProfile = {
      docRef, profile, modes: viewer.modes, modeHandle: null,
      release: applyAppProfile(`model-plugin:${identity.projectId}:${identity.documentId}`, profile, identity),
    };
    this._profile = held;
    if (profile.lockMode) void this._enterLockedMode(viewer, held, profile.lockMode, current);
    if (profile.startWindow) void this._openStartWindow(viewer, held, profile.startWindow.panelId, current);
  }

  /**
   * The automatic first-visit opening of the application's start window (plan-2852 D19), under the same
   * conditions as the Welcome window it replaces, after scene readiness and never awaited by the load.
   * The HMI registers the opener (`setStartWindowOpener`, welcome-modal-store), so the manager imports no HMI
   * module; seen once per browser: the Welcome window's dismissed flag is set when it opens.
   */
  private async _openStartWindow(viewer: RVViewer, held: HeldProfile, panelId: string, current: () => boolean): Promise<void> {
    try {
      await viewer.whenSceneReady();
      if (this._profile !== held || !current()) return;
      await openStartWindow(panelId, viewer);
    } catch (e) {
      if (this._profile === held) console.error('[ModelPluginManager] opening the start window failed:', e);
    }
  }

  /**
   * Pin the mode after consent (the module only resolves behind it) and scene readiness, never
   * awaited by the model load. A lock already held by deployment, restricted view or a share
   * wins: the app then does not lock and says so in the Problems window.
   */
  private async _enterLockedMode(viewer: RVViewer, held: HeldProfile, mode: ModeId, current: () => boolean): Promise<void> {
    try {
      await viewer.whenSceneReady();
      if (this._profile !== held || !current()) return;
      const outcome = await viewer.modes.lock(mode, { source: 'app', acquired: (handle) => { held.modeHandle = handle; } });
      if (outcome === false) {
        held.modeHandle = null;
        if (this._profile === held) reportProblem({
          id: 'app-profile-mode-lock', code: 'app-profile-mode-lock', severity: 'warning',
          title: 'This app could not lock the workspace mode.',
          detail: viewer.modes.lastRefusal ?? 'The workspace is already locked by the deployment, a restricted view or a share link.',
        });
      } else if (this._profile !== held && held.modeHandle) {
        viewer.modes.unlock(held.modeHandle);
        held.modeHandle = null;
      }
    } catch (e) {
      if (this._profile === held) console.error('[ModelPluginManager] entering the locked mode failed:', e);
    }
  }

  /** Undo a partly failed registration: unregister what the module may have registered, drop the profile. */
  private _rollbackRegistration(viewer: RVViewer, mod: ModelPluginModule): void {
    try { mod.unregisterModelPlugins(viewer); } catch { /* best effort: the module threw while registering */ }
    this._registered = false;
    // The profile's own release notifies the context subscribers: no deferred retry for this load.
    if (this._profile) this._rolledBack = true;
    this.releaseAppProfile();
  }

  /**
   * A module for the current model was resolved, but its plugins have NOT been
   * registered yet — the planner-mode deferral above.
   *
   * Read by `RVViewer._collectBakeClaims()`: in that state no plugin exists to
   * answer `bakeClaims()`, so the bake's D17 claim set is not empty, it is
   * UNKNOWN (plan-754 Phase 1c). Resolved before `loadGLB` runs, because
   * `onModelLoading` is awaited first.
   */
  hasDeferredModelPlugins(): boolean {
    return this.activeModule !== null && !this._registered;
  }

  /** Extract the project folder name from a private plugin path, or null for public plugins. */
  private extractProjectFolder(path: string): string | null {
    const segments = path.replace(/\\/g, '/').split('/');
    const pluginsIdx = segments.indexOf('plugins');
    if (pluginsIdx > 0 && segments.includes('projects')) {
      return segments[pluginsIdx - 1];
    }
    return null;
  }

  /** Import one module, cache it under its own path, and record the lookup that found it. */
  private async _loadModule(
    path: string,
    importer: () => Promise<ModelPluginModule>,
    lookups: string[],
  ): Promise<{ mod: ModelPluginModule; projectFolder: string | null } | null> {
    const cached = this.moduleCache.get(path);
    const mod = cached ?? await importer();
    const projectFolder = this.extractProjectFolder(path);
    this.moduleCache.set(path, mod);
    for (const lookup of lookups) this._moduleKeyByLookup.set(lookup, path);
    return { mod, projectFolder };
  }

  /** A cache hit for an already-resolved lookup key, or null. */
  private _cached(lookup: string): { mod: ModelPluginModule; projectFolder: string | null } | null {
    const key = this._moduleKeyByLookup.get(lookup);
    if (!key) return null;
    // Native project code must revisit its source/consent gate on EVERY lookup.
    // A copied project id/folder/scriptRef must never reuse somebody else's grant.
    if (key.startsWith('runtime:')) return null;
    const mod = this.moduleCache.get(key);
    if (!mod) return null;
    // Derived, not remembered: every key in the lookup index came from
    // `_loadModule`, which stored exactly `extractProjectFolder(key)` and only
    // when it was truthy — so `|| null` reproduces the former map byte for byte
    // without a third map to keep in step with the other two (plan-461 V5).
    return { mod, projectFolder: this.extractProjectFolder(key) || null };
  }

  /**
   * Find the plugin module for the model being loaded.
   *
   * Two resolvers, one binding. `scriptRef` — the manifest's answer — is
   * AUTHORITATIVE: when the row names a script, that script is the module, and a
   * `scriptRef` that resolves to nothing yields no plugins rather than falling
   * back to the name match. The fallback would silently restore precisely the
   * filename binding the reference model removes, and binding the wrong code is
   * worse than binding none.
   *
   * Without a `scriptRef` the two legacy resolvers run unchanged, and
   * deliberately so — both stay **case-sensitive** (K3). Normalising case here
   * would change which module an existing project resolves to, which is not a
   * compatibility path, it is a different behaviour wearing one.
   */
  private async findModuleWithPath(
    modelName: string,
    scriptRef: string | null,
    projectFolder: string | null,
    source: RuntimeScriptSource | undefined,
    current: () => boolean,
  ): Promise<{ mod: ModelPluginModule; projectFolder: string | null } | null> {
    if (!current()) return null;
    // Cache hits need consent for this opening (plugins 5a, D-sec3-grant-key).
    const ref = scriptRef ?? modelName;
    const permit = source?.projectIdentity && source.projectIdentity.sourceOrigin !== null
      ? async () => {
        if (!current() || !this._runtimeScriptConsent) return false;
        const { nativeCodeContext } = await import('./rv-script-runtime-loader');
        if (!current()) return false;
        return await this._runtimeScriptConsent(nativeCodeContext(source, ref, ref)) && current();
      } : undefined;
    if (!scriptRef) return this._findByModelName(modelName, current, permit);
    if (permit && Object.keys(this._importers).some(path =>
      moduleMatchesScriptRef(path, scriptRef) && pathIsInProject(path, projectFolder))
      && !await permit()) return null;
    return this._findByScriptRef(scriptRef, projectFolder, source);
  }

  /**
   * Resolve a `scriptRef` to a module, within the open project when one is known.
   *
   * `projectFolder` narrows the candidate set to modules that live under
   * `/projects/<projectFolder>/` — the fix of plan-477 Phase 0. It is matched
   * case-INSENSITIVELY on that one segment, for the same reason
   * {@link discoverDeclaredScriptRefs} does: a project's folder and its
   * `canonicalName` legitimately differ in case (`Contoso` / `contoso`), and the
   * caller has the latter. The reference TAIL stays case-sensitive (K3) — that
   * is a statement about a filename, and unchanged.
   *
   * `projectFolder === null` is the old behaviour, unchanged: the first module
   * whose path ends with the reference wins. That is what a model outside every
   * project gets, and a bundled public model plugin has no project folder at all.
   */
  private async _findByScriptRef(
    scriptRef: string,
    projectFolder: string | null = null,
    source?: RuntimeScriptSource,
  ): Promise<{ mod: ModelPluginModule; projectFolder: string | null } | null> {
    const ref = normalizeScriptRef(scriptRef);
    this._resolvedFrom = 'bundle';
    // Per project: two projects legitimately reference the same file NAME and
    // must not share one cache entry (the whole point of the fix).
    const lookup = `ref:${projectFolder ?? ''}:${ref}`;
    const hit = this._cached(lookup);
    if (hit) return hit;

    for (const [path, importer] of Object.entries(this._importers)) {
      if (!moduleMatchesScriptRef(path, ref)) continue;
      if (!pathIsInProject(path, projectFolder)) continue;
      try {
        return await this._loadModule(path, importer, [lookup]);
      } catch (e) {
        debugWarn('plugins', `Failed to load model plugins from ${path} (scriptRef "${ref}"): ${e}`);
        // plan-479 F6: the same diagnosis, on the chip instead of in the
        // console — this is the one place the user can see it.
        this._fail(ref, 'import-failed', `Importing ${path} failed: ${e}`);
        return null;
      }
    }
    // Nothing in this build carries that file. Stage 2b: the project may carry
    // it itself, compiled, next to the source — read it out of the project and
    // import it. Still no name fallback; the reference is still authoritative.
    this._resolvedFrom = 'runtime';
    const runtime = await this._findByRuntimeScript(ref, lookup, source);
    // Ignore stale binding errors (plugins 5, D-5a).
    if (runtime || source?.isCurrent?.() === false) return runtime;

    // Only when the runtime path had nothing more specific to say: it reports
    // `import-failed` and `no-exports` itself, and overwriting those with the
    // vaguer "resolves to nothing" would lose the useful half.
    if (!this._reportedFailure) {
      this._fail(
        ref,
        'unresolved',
        `"${ref}" matches no module in this build and no compiled .js sibling in `
        + 'the project.',
      );
    }
    debugWarn(
      'plugins',
      `scriptRef "${ref}" resolves to no bundled module and no runnable .js sibling in the `
      + 'project — this project\'s code is not in this build. No model plugins were loaded '
      + '(the name-based match is deliberately NOT used as a fallback).',
    );
    return null;
  }

  /**
   * The runtime resolver (§2.6 mode 2, stage 2b.1).
   *
   * Cached under `runtime:<scriptRef>` — a key that cannot collide with a glob
   * path, and which `invalidateScript` reaches through the `ref:` lookup index
   * it registers here. That is what makes "save a new version, the next load
   * picks it up" true (R13): the invalidation drops the entry, and the reload
   * builds a fresh Blob URL from the new bytes, which the browser's module map
   * has never seen.
   */
  private async _findByRuntimeScript(
    ref: string,
    lookup: string,
    source?: RuntimeScriptSource,
  ): Promise<{ mod: ModelPluginModule; projectFolder: string | null } | null> {
    if (!source) return null;
    const { loadRuntimeScript, lastRuntimeScriptFailure } = await import('./rv-script-runtime-loader');
    if (source.isCurrent?.() === false) return null;
    const identity = source.projectIdentity;
    const owner = JSON.stringify([identity?.sourceOrigin, identity?.projectId,
      source.opening && this._openingIds.get(source.opening)]);

    const loaded = await loadRuntimeScript(ref, {
      source,
      consent: this._runtimeScriptConsent,
      // Reuse code only AFTER the loader rechecked consent and hashed this read.
      importer: async (url, version) => this.moduleCache.get(`runtime:${owner}:${ref}:${version}`)
        ?? import(/* @vite-ignore */ url),
    });
    if (source.isCurrent?.() === false) return null;
    if (!loaded) {
      const why = lastRuntimeScriptFailure();
      if (why === 'denied' || why === 'import-failed') {
        debugWarn('plugins', `Runtime script for "${ref}" was not loaded (${why}).`);
        this._fail(ref, 'import-failed', `The project's compiled script for "${ref}" `
          + `was not loaded (${why}).`);
      }
      return null;
    }

    // Class, instance or namespace — all three arrive here as one object; what
    // decides is whether it can register plugins, not how it was exported.
    const mod = asModelPluginModule(loaded.value) ?? asModelPluginModule(loaded.namespace);
    if (!mod) {
      debugWarn(
        'plugins',
        `Runtime script "${loaded.jsRef}" exports no registerModelPlugins/unregisterModelPlugins `
        + 'pair — nothing to register.',
      );
      this._fail(ref, 'no-exports', `"${ref}" exports no registerModelPlugins/`
        + 'unregisterModelPlugins pair — there is nothing to register.');
      return null;
    }
    logInfo(`Model plugins for "${ref}" loaded from the project at runtime (v${loaded.version}).`);
    return this._loadModule(`runtime:${owner}:${ref}:${loaded.version}`, () => Promise.resolve(mod), [lookup]);
  }

  private async _findByModelName(
    modelName: string,
    current: () => boolean,
    permit?: () => Promise<boolean>,
  ): Promise<{ mod: ModelPluginModule; projectFolder: string | null } | null> {
    const lookup = `name:${modelName}`;
    const hit = this._cached(lookup);
    if (hit) return (permit && !await permit()) ? null : hit;

    // Try each importer — check folder name match first (fast path).
    //
    // Aggregators only, like the slow path below (plan-479 Phase 3, R2). The
    // `folderName` half already implied it — it is null for a non-index file —
    // but the `projectName` half did NOT: it reads the segment before
    // `plugins/`, which every helper file of a project shares with its
    // aggregator. So with the glob opened, a model named after its project
    // would have imported whichever helper `Object.entries` happened to list
    // first, and a helper that throws would have aborted the whole resolution
    // (the catch below returns null rather than continuing). Every real match
    // in the tree is an `index.` module, so nothing legitimate is lost.
    for (const [path, importer] of Object.entries(this._importers)) {
      if (!isAggregatorModulePath(path)) continue;
      // Extract folder name from path: /src/plugins/models/DemoRealvirtualWeb/index.ts → DemoRealvirtualWeb
      const segments = path.replace(/\\/g, '/').split('/');
      const indexIdx = segments.findIndex(s => s.startsWith('index.'));
      const folderName = indexIdx > 0 ? segments[indexIdx - 1] : null;

      // For project paths, the folder before "plugins" is the project name
      const pluginsIdx = segments.indexOf('plugins');
      const projectName = pluginsIdx > 0 ? segments[pluginsIdx - 1] : null;

      // Quick match on folder/project name — case-sensitive, as it has always been.
      if (folderName === modelName || projectName === modelName) {
        if (permit && !await permit()) return null;
        try {
          return await this._loadModule(path, importer, [lookup]);
        } catch (e) {
          debugWarn('plugins', `Failed to load model plugins from ${path}: ${e}`);
          return null;
        }
      }
    }

    // Legacy models[] lookup (plugins 5, D-5a). DEPRECATED —
    // `documents[].scriptRef` replaces it, and this path is read for one release
    // generation so an unmigrated project keeps working (F10/F5).
    //
    // Restricted to `index.` modules, exactly like the fast path above
    // (plan-479 Phase 3, R2). Match before import to avoid execution (plugins 5a, D-sec2b-deploy-dir-and-match).
    for (const [path, importer] of Object.entries(this._importers)) {
      if (!isAggregatorModulePath(path)) continue;
      try {
        if (!current()) return null;
        if (permit) {
          const names = this.moduleCache.get(path)?.models ?? await aggregatorNames[path]?.();
          if (!Array.isArray(names) || !names.includes(modelName)) continue;
          if (!await permit()) return null;
        }
        const mod = await importer();
        if (!current()) return null;
        if (mod.models && mod.models.includes(modelName)) {
          logInfo(
            `Model plugins for '${modelName}' were matched through the deprecated `
            + `models[] declaration in ${path}. Set "scriptRef" on the document row `
            + 'in project.json instead — models[] is read for one more release.',
          );
          // Every name the module declares is a lookup that resolves to it, so a
          // switch between two of its models is one cached module, not two.
          return await this._loadModule(
            path,
            () => Promise.resolve(mod),
            [lookup, ...mod.models.map(name => `name:${name}`)],
          );
        }
      } catch (e) {
        debugWarn('plugins', `Failed to load model plugins from ${path}: ${e}`);
      }
    }

    return null;
  }

  /**
   * Called from RVViewer.loadModel() before the onModelLoaded plugin loop.
   * Unloads the previous model's plugins and loads the new model's plugins.
   *
   * If planner mode is active, plugin REGISTRATION is deferred — the module
   * is still resolved & cached as `activeModule`, but its
   * `registerModelPlugins` is not called until the user exits planner mode.
   * (See `_handleContextChange` for the deferred-register path.)
   */
  async onModelLoading(
    modelUrl: string, viewer: RVViewer, documentOrigin?: ByteOrigin,
    stillLoading: () => boolean = () => true, shareLoad = false,
  ): Promise<void> {
    const request = ++this._request;
    this._rolledBack = false;
    // loadModel already passes the logical identity. A pending boot URL
    // can outlive that open and must never override a later project document.
    const resolveUrl = modelUrl.startsWith('rvproject:') ? modelUrl : viewer.pendingModelUrl || modelUrl;
    const modelName = resolveModelName(resolveUrl);

    // Cache viewer + subscribe to planner-context changes (idempotent).
    this._lastViewer = viewer;
    // Predict planner state. The live UI context lags behind on the very
    // first boot — the planner's onModelLoaded sets it AFTER this method
    // runs (it's the planner that reads its persisted open state). So we
    // also peek the persisted left-panel state directly to decide whether
    // to skip plugin registration up-front, avoiding a register→unregister
    // flash of the demo HMI on reload-while-planner-was-open.
    //
    // BOOT ONLY. After the first load the live context is the truth: the
    // planner plugin has read its persisted state by then, and a stale
    // `layout-planner` in localStorage (left behind by an earlier visit to the
    // planner demo) would otherwise defer the plugins of every later model
    // switch that is not followed by a mode change — a recents click onto the
    // demo from HMI mode loaded the model with none of its HMI (2026-09-26).
    // The boot case is safe on its own: main.ts applies the workspace mode
    // AFTER the load, and that context change replays the deferred
    // registration through `_handleContextChange`.
    const persistedPlannerOpen =
      !this._bootLoadSeen && peekPersistedActivePanels().has('layout-planner');
    this._bootLoadSeen = true;
    this._plannerActive = isContextActive('planner') || persistedPlannerOpen;
    this._ensureContextSubscription();

    let captured: RuntimeScriptSource | null | undefined;
    try { captured = this._runtimeScriptSource?.(); } catch { captured = null; }
    const current = () => request === this._request && stillLoading()
      && !captured?.opening?.closed && captured?.isCurrent?.() !== false
      && this._projectCodeAllowed?.() !== false;
    const source = captured ? { ...captured, documentOrigin, isCurrent: current } : undefined;
    if (source?.opening && !this._openingIds.has(source.opening)) this._openingIds.set(source.opening, request);

    // Unload previous model plugins (only if currently registered — when
    // we switch models inside planner mode they were never registered).
    if (this.activeModule) {
      if (this._registered) {
        debug('plugins', `Unloading model plugins for '${this.activeModelName}'`);
        try {
          this.activeModule.unregisterModelPlugins(viewer);
        } catch (e) {
          console.error(`[ModelPluginManager] Error unloading plugins for '${this.activeModelName}':`, e);
        }
      }
      this.activeModule = null;
      this.activeModelName = null;
      this._registered = false;
      viewer.projectAssetsPath = null; // Reset so next model gets fresh resolution
    }

    // Find and load new model plugins. The manifest's answer first (§2.6).
    let scriptRef: string | null = null;
    try {
      scriptRef = this._scriptRefProvider?.({ modelUrl: resolveUrl, modelName }) ?? null;
    } catch (e) {
      // A provider that throws must not stop a model from loading — the
      // consequence of no reference is "no project code", which is a normal state.
      debugWarn('plugins', `scriptRef provider failed for '${modelName}': ${e}`);
    }
    // …and WHICH project's copy of that reference (plan-477 Phase 0). Same
    // contract as above: a provider that throws leaves the resolution
    // project-less, which is the pre-Phase-0 behaviour, not a failed load.
    let openProjectFolder: string | null = null;
    try {
      openProjectFolder = this._projectFolderProvider?.({ modelUrl: resolveUrl, modelName }) ?? null;
    } catch (e) {
      debugWarn('plugins', `project folder provider failed for '${modelName}': ${e}`);
    }
    // plan-479 F6: the chip says "bound" from here on, and is corrected the
    // moment the resolution has an answer. Reported BEFORE resolving so a slow
    // or hanging resolution shows this document's state, not the last one's.
    this._reportedFailure = false;
    if (scriptRef) reportPluginBinding(scriptRef);
    else clearPluginBindingState();

    if (!current()) return;
    // No project code runs for this document (a share, an untrusted origin, a closed opening): no profile either.
    if (shareLoad
      || (documentOrigin && !source?.projectIdentity && !trustedPageCodeOrigin(documentOrigin, 'bundle')
        && documentOrigin.originClass !== 'local-input')
      || (documentOrigin && codeOpeningOf(documentOrigin)?.closed)) { this.releaseAppProfile(); return; }
    const findResult = await this.findModuleWithPath(modelName, scriptRef, openProjectFolder, source, current);
    if (!current()) return;
    const profileIdentity: AppIdentity = { projectId: source?.projectIdentity?.projectId ?? openProjectFolder ?? '', documentId: resolveUrl };
    const profileDoc = `${profileIdentity.projectId}|${resolveUrl}|${scriptRef ?? ''}`;
    if (findResult) {
      const { mod, projectFolder } = findResult;
      try {
        // Set project assets path so plugins can resolve assets via viewer.projectAssetsPath.
        // In dev mode: Vite serves at /private-assets/<folder>/. In production: settings.json has it.
        if (projectFolder) {
          const cfgPath = viewer.projectAssetsPath;
          // Only override if settings.json didn't already provide a project-specific path
          if (cfgPath === import.meta.env.BASE_URL) {
            viewer.projectAssetsPath = `/private-assets/${projectFolder}/`;
          }
        }
        // Apply the model's default environment preset so each model loads with
        // its intended look — but NOT when the user has an explicit environment
        // override (set via the Environment/Visual settings, or by applying a
        // visual preset, which calls markEnvironmentUserModified). A page reload
        // is indistinguishable from a model switch here; without this guard the
        // reload would re-clobber the environment portion (ground/floor/background)
        // of an active visual preset, so it no longer matched and the preset
        // dropdown fell back to "Custom". A fresh user (no override) is unaffected.
        // Lighting changes regardless of planner state — it's a scene visual,
        // not a plugin UI.
        if (!hasUserEnvironmentOverride()) {
          applyEnvironmentPreset(viewer, mod.defaultEnvironmentPreset ?? 'Bright');
        }

        // Before the module becomes active: installing the layer notifies the context subscribers,
        // and the deferred-registration handler must not register this module ahead of the flow below.
        this._holdAppProfile(viewer, mod, profileDoc, profileIdentity, current);
        this._activeCurrent = current;
        this.activeModule = mod;
        this.activeModelName = modelName;

        if (this._isSuppressed(mod)) {
          debug('plugins', `Skipped model plugins for '${modelName}' (planner active — will register on exit)`);
        } else {
          debug('plugins', `Loading model plugins for '${modelName}'${projectFolder ? ` (project: ${projectFolder})` : ''}`);
          try {
            viewer.withDefaultOrigin('project', () => mod.registerModelPlugins(viewer));
          } catch (e) {
            // The one failure the manager only ever wrote to `console.error`:
            // the module is there, it imported, and its own registration threw.
            // Nothing else can tell the user that (plan-479 F6).
            if (scriptRef) this._fail(scriptRef, 'register-threw',
              `registerModelPlugins threw: ${e}`);
            this._rollbackRegistration(viewer, mod);
            throw e;
          }
          this._registered = true;
          if (scriptRef) reportPluginLoaded(scriptRef, this._resolvedFrom);
          logInfo(`Model plugins loaded for '${modelName}'`);
        }
      } catch (e) {
        console.error(`[ModelPluginManager] Error loading plugins for '${modelName}':`, e);
      }
    } else {
      this.releaseAppProfile();
      debug('plugins', `No model-specific plugins found for '${modelName}'`);
      // Apply the generic 'Bright' fallback so a fresh model load leaves the
      // environment in a predictable state — but never override an explicit user
      // environment choice (see note above), else a reload would reset it and an
      // active visual preset's environment would stop matching ("Custom").
      if (!hasUserEnvironmentOverride()) {
        applyEnvironmentPreset(viewer, 'Bright');
      }
    }
  }

  /**
   * Subscribe to UI-context changes once. The handler reacts to planner
   * toggles by registering/unregistering the active module's plugins so
   * the workspace state stays consistent with the rule:
   *   plannerActive ⇒ no model plugins; plannerInactive ⇒ active module's
   *   plugins registered.
   */
  private _ensureContextSubscription(): void {
    if (this._ctxUnsub) return;
    this._ctxUnsub = subscribeUiContext(() => this._handleContextChange());
  }

  /**
   * Should `mod` stay unregistered right now? Planner context active, and no
   * mode the module opted into via `runInAuthoringModes` is active. A mode's
   * `mode:<id>` context is set BEFORE the planner's activate hook raises the
   * `planner` context, so entering an opted-in mode never unregisters first.
   */
  private _isSuppressed(mod: ModelPluginModule): boolean {
    if (!this._plannerActive) return false;
    return !mod.runInAuthoringModes?.some((m) => isContextActive(modeContext(m)));
  }

  private _handleContextChange(): void {
    this._plannerActive = isContextActive('planner');

    const viewer = this._lastViewer;
    const mod = this.activeModule;
    if (!viewer || !mod) return;

    // Reconcile on EVERY context change, not only planner toggles: a switch
    // between two authoring modes (DES ↔ planner) keeps `planner` on but
    // flips the mode context an opt-in depends on.
    const suppressed = this._isSuppressed(mod);
    if (suppressed && this._registered) {
      // Planner just activated — pull model plugins out of the workspace.
      debug('plugins', `Planner active — unregistering model plugins for '${this.activeModelName}'`);
      try {
        mod.unregisterModelPlugins(viewer);
      } catch (e) {
        console.error(`[ModelPluginManager] Error unloading plugins for '${this.activeModelName}':`, e);
      }
      this._registered = false;
    } else if (!suppressed && !this._registered && !this._rolledBack && this._activeCurrent?.()) {
      // Planner deactivated (or an opted-in mode entered) — register the deferred plugins. Each
      // plugin's onModelLoaded fires retroactively via viewer.use() (see
      // RVViewer.use → retroactive call when _lastLoadResult is set).
      debug('plugins', `Planner inactive — registering model plugins for '${this.activeModelName}'`);
      try {
        viewer.withDefaultOrigin('project', () => mod.registerModelPlugins(viewer));
        this._registered = true;
        logInfo(`Model plugins loaded for '${this.activeModelName}' (deferred from planner mode)`);
      } catch (e) {
        this._rollbackRegistration(viewer, mod);
        console.error(`[ModelPluginManager] Error loading plugins for '${this.activeModelName}':`, e);
      }
    }
  }
}
