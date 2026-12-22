// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { reportSceneOpenFailure } from '../core/hmi/scene/scene-store-open-owner';
import type { BootContext } from './boot-context';
import { applyConnectRegisterArrival } from './rv-connect-register-arrival';
import { whenInteractionReleased, needsTermsForAction, requireTermsForAction } from '../core/hmi/usage-gate';
import { runDocumentOpen, documentOpenContext, currentOpenIntent, assertOwns, owns, type DocumentOpenContext } from '../core/engine/rv-document-open';
import { isUseCaseEntry, isPlannerEntry, isGuidedEntry, entryViewPreset } from '../core/rv-entry-intent';
import type { RVViewer } from '../core/rv-viewer';
import { debug } from '../core/engine/rv-debug';
import { isFreshLoad } from '../core/engine/rv-fresh-load';
import { isSessionOnly } from '../core/rv-session-policy';
import { runLegacyCleanup } from '../core/project/rv-project-legacy-cleanup';
import { lockedModeOf } from '../core/rv-app-config';
import { isLoopbackOrigin } from '../core/hmi/connect-state';
import { readLocalStorage, removeLocalStorage } from '../core/hmi/rv-storage-keys';
import { canonicalModelUrl, modelFileName, setModelRevision } from '../core/rv-model-catalog';
import { showInstruction } from '../core/hmi/instruction-store';
import { flushSync } from 'react-dom';
import { initHMI } from '@rv-private/custom/hmi-entry';
import { resolveBootMode } from '../core/rv-boot-mode';
import type { BootModeHost } from './boot-mode-apply';
import { commandRegistry } from '../core/hmi/rv-command-registry';
import { registerModelOptionModules, withOptionParam } from '../plugins/models/model-option-plugin';
import { MODEL_OPTION_MODULES } from '../plugins/models/model-options.index';
import { initSceneStore } from '../core/hmi/scene/scene-store-singleton';
import { installEditRefusalWiring } from '../core/hmi/edit-refusal-wiring';
import { migrateLegacyAutosave } from '../core/hmi/scene/layout-registry';
import { resolvePublishedSceneParam } from '../core/hmi/scene/rv-published-scenes';
import { readActiveId, readScene } from '../core/hmi/scene/rv-scene-storage';
import { getProjectStore } from '../core/project/project-store';
import { setServedDeploy } from '../core/project/rv-document-link-project';
import type { BundledModelEntry } from '../core/project/rv-bundled-document-routing';
import { createDocument } from '../core/project/rv-document-ops';
import { newDocumentFolderFor, newDocumentNameFor } from '../core/hmi/projects/dashboard-documents';
import { setPendingAssetOpen } from '@rv-private/plugins/asset-editor/shared/pending-open-store';
import { clearAllOverrides as clearAllPluginOverrides, loadOverrides as loadPluginOverrides, overrideScopeKey, saveOverrides as savePluginOverrides } from '../core/plugin-overrides/rv-plugin-override-store';
import { resolveDocumentId, resolveSceneRoute, sceneUrlToDocumentUrl } from '../core/project/rv-doc-alias';
import { documentsOf, findStartDocument } from '../core/project/rv-project-documents';
import { diagnoseKioskBoot, projectStartDocument, resolveHostedBoot, resolveDeepLinkBoot, resolveServedProjectUrl } from '../core/project/rv-project-open';
import { readProjectStart, type RvProject } from '../core/project/rv-project-types';
import { attachModeOwnedPanelReconciler } from '../core/hmi/mode-owned-panels';
import { reportProblem } from '../core/hmi/problems-store';
import { forgetRememberedSession, readRememberedSession } from '../core/project/rv-project-resume-store';
import { openProjectsDashboard } from '../core/hmi/projects/projects-dashboard-store';
import { openProjectsWhenBootSettled, setBootDocumentOutcome } from '../core/hmi/projects/boot-document-outcome';
import type { ConnectBootRestoreResult } from '../core/project/connect/connect-boot-restore';
import { isRecordingMode } from '../core/recording-mode';
import { DEMO_PROJECT_FOLDER, DEMO_BASE_PATH, DEMO_PROJECT_ID } from '../core/project/backends/bundled-backend';
import { getLibraryStore } from '../core/library/library-store-singleton';
import { readProjectLibraries } from '../core/library/project-libraries';
import { withBundledCatalogAsLibraryProject } from '../core/library/library-origin';
import { getStoredConnectPanelWidth } from '../core/hmi/layout-constants';
import { attachConnectEmbedModeManager } from '../plugins/connect-embed/connect-embed-store';

const loadBundledRouting = () => import('../core/project/rv-bundled-document-routing');

export interface StartModelInput {
  connectEmbedEnabled?: boolean;
  firebaseDemoName?: string | null;
  urlGlb?: string | null;
  sceneRouted?: boolean;
  hostedStartApplies?: boolean;
  urlModelEntryUrl?: string | null;
  urlModel?: string | null;
  savedEntryUrl?: string | null;
  resolvedConfigModel?: string | null;
  modelToLoad?: string | null;
  firstModelUrl?: string | null;
}

export function decideStartModel(input: StartModelInput) {
  const entry = input.connectEmbedEnabled ? 'connect-embed' as const
    : input.firebaseDemoName && !input.urlGlb ? 'firebase' as const : 'project' as const;
  return {
    entry,
    openShare: entry === 'project' && !input.sceneRouted && !!input.urlGlb,
    resumeSavedScene: entry === 'project' && !input.sceneRouted && !input.hostedStartApplies,
    modelToLoad: input.urlModelEntryUrl ?? input.urlModel ?? input.savedEntryUrl ?? input.resolvedConfigModel ?? null,
    finalUrl: input.modelToLoad ?? input.firstModelUrl ?? null,
  };
}

/** What is on screen once the boot's operations settled (plan-2578 fix 10). */
export interface BootScreen {
  /** A model is on screen. */
  modelOnScreen: boolean;
  /** It is the catalogue's first model the default-model boot loaded because the session asked for nothing. */
  firstModelOnly: boolean;
}

/**
 * How one boot operation the routing does not wait for ended (the Firebase demo
 * load, the deferred CONNECT project restore): `user-acted` when the user took
 * over while it ran (picked another model — the load was superseded —, opened a
 * project, or is working in the fallback project); `settled` for every other
 * end, success and failure alike. It carries no verdict of its own: the final
 * viewer state decides ({@link finalBootDocumentOutcome}).
 */
export type BootOperationEnd = 'settled' | 'user-acted';

/** The Firebase demo load's end: a superseded load means another model took its place. */
export function bootLoadEnd(result: { readonly ok: boolean; readonly error?: string }): BootOperationEnd {
  return !result.ok && result.error === 'superseded' ? 'user-acted' : 'settled';
}

/**
 * The Firebase load's end as the gate counts it. While a deferred CONNECT restore
 * runs too, a superseded load is that restore switching documents — an automatic
 * cancellation, not the user taking over — so it carries no verdict and the final
 * viewer state decides (Codex round 4: CONNECT cancels the demo and then opens no
 * document → empty → the dashboard opens).
 */
export function bootLoadGateEnd(end: BootOperationEnd, connectRestorePending: boolean): BootOperationEnd {
  return connectRestorePending && end === 'user-acted' ? 'settled' : end;
}

/** The deferred CONNECT restore's end (plan-2394 M4). */
export function connectRestoreEnd(result: ConnectBootRestoreResult): BootOperationEnd {
  return result === 'abandoned' || result === 'skipped-unsaved-work' ? 'user-acted' : 'settled';
}

/**
 * The one rule for the Projects dashboard's startup gate (plan-2578 fix 10,
 * Thomas 2026-12-01: the dashboard opens by itself only when there is really
 * nothing to show), applied once EVERY boot operation settled: a user who took
 * over keeps it shut (a model is on screen or arriving); otherwise the final
 * viewer state decides — a model the session asked for is on screen → restored;
 * nothing, or only the catalogue's first model of a first visit → empty.
 */
export function finalBootDocumentOutcome(ends: readonly BootOperationEnd[], screen: BootScreen): 'restored' | 'empty' {
  if (ends.includes('user-acted')) return 'restored';
  return screen.modelOnScreen && !screen.firstModelOnly ? 'restored' : 'empty';
}

/**
 * Publish the gate's outcome: `pending` until every boot operation settled (a
 * rejection counts as settled, so `pending` never outlives them), then
 * {@link finalBootDocumentOutcome} over the viewer as they left it. With no
 * operation it publishes at once.
 */
export function publishBootOutcomeWhenAllSettled(
  operations: readonly Promise<BootOperationEnd>[],
  readScreen: () => BootScreen,
): Promise<void> {
  if (operations.length === 0) {
    setBootDocumentOutcome(finalBootDocumentOutcome([], readScreen()));
    return Promise.resolve();
  }
  setBootDocumentOutcome('pending');
  return Promise.all(operations.map(op => op.catch((error: unknown) => {
    console.warn('[main] Boot operation failed:', error);
    return 'settled' as const;
  }))).then(ends => setBootDocumentOutcome(finalBootDocumentOutcome(ends, readScreen())));
}

/**
 * Settles the boot operation that stands for the deferred CONNECT restore
 * (`null` when the boot did not wait for one). {@link scheduleConnectProjectRestore}
 * settles it on every way out, including "nothing to restore after all".
 */
let settleConnectRestore: ((end: BootOperationEnd) => void) | null = null;

/**
 * The boot routing's automatic Projects open (missing document, refused heavy deep link, hosted
 * project without a start document). plan-2578 fix 10 (Codex round 2, finding 3): it never opens
 * by itself — it goes through the shared startup decision, which waits until every boot restore
 * settled (the deferred CONNECT restore included), takes the one verdict of the session and opens
 * only when nothing was restored.
 */
type DocumentOpenStore = Pick<ReturnType<typeof initSceneStore>, 'openDocument'>;
type DocumentOpenOptions = Parameters<DocumentOpenStore['openDocument']>[1];
type TrackDocumentOpen = <T>(load: (context: DocumentOpenContext) => Promise<T>, opts?: DocumentOpenOptions) => Promise<T>;

/** Install the production wrapper; backend identity, never project kind, proves delivery. */
export function installReceiverDocumentOpen(sceneStore: DocumentOpenStore, trackDocumentOpen: TrackDocumentOpen,
  appConfig: BootContext['appConfig'],
  projectStore: () => Pick<ReturnType<typeof getProjectStore>, 'getRemoteBackend' | 'getRootBackend' | 'getBackend'> = getProjectStore,
  baseURI = document.baseURI): void {
  const openDocument = sceneStore.openDocument.bind(sceneStore);
  sceneStore.openDocument = (id, opts) => trackDocumentOpen(
    openContext => {
      const store = projectStore();
      const deploymentUrl = resolveServedProjectUrl(null, appConfig.projectUrl, baseURI);
      const deploymentBackend = deploymentUrl
        ? store.getRemoteBackend(deploymentUrl) : store.getRootBackend();
      // A served document carries this fact through its nested scene/model loads.
      // Locally linked projects, including customer projects, never acquire it.
      const receiver = { deliveredByDeployment: appConfig.hostedDeploy === true
        && deploymentBackend !== null && store.getBackend() === deploymentBackend };
      return openDocument(id, { ...opts, openContext: { ...openContext, receiver } });
    }, opts);
}

function autoOpenProjectsDashboard(): void {
  if (isRecordingMode() || isGuidedEntry()) return;
  void openProjectsWhenBootSettled({ whenReleased: whenInteractionReleased, open: () => openProjectsDashboard() });
}

async function reportProjectLinkError(ctx: BootContext, error: unknown): Promise<void> {
  ctx.projectLinkError = error;
  (await import('../core/hmi/projects/project-link-error')).showProjectLinkError(error, ctx.runtime,
    () => openProjectsDashboard({ kind: 'projects' }));
}

/**
 * plan-2589 (LOP #663): resolve the owner of an unqualified `?doc=` or legacy `?scene=` id across every readable project.
 * Unique: `?project=` joins the address bar and both boot parameter copies, and the explicit project
 * path does the rest. Ambiguous: the error card names the projects and nothing opens. None: the
 * existing document route runs (aliases, relocated documents) and only its membership miss is
 * reworded. The lookup module loads on demand, never in the boot set (tier-boundary 7).
 */
export async function resolveUnqualifiedDocLink(ctx: BootContext, urlParams: URLSearchParams, hostedBySettings: boolean): Promise<void> {
  const lookup = await import('../core/project/rv-doc-project-lookup');
  const input = lookup.shouldLookupDocProject(urlParams, {
    hostedProject: hostedBySettings,
    connectEmbed: ctx.connectEmbedEnabled,
    publicDemo: __RV_TERMS_GATE__ === 'demo',
    firebaseDemo: !!ctx.firebaseDemoName,
  });
  if (!input) return;
  const documentId = resolveDocumentId(input);
  const found = await lookup.lookupDocProject(documentId);
  if (found.kind === 'ambiguous') {
    ctx.projectLinkError = lookup.ambiguousDocumentError(documentId, found.projects);
    return;
  }
  if (found.kind === 'none') {
    ctx.docLinkUnresolved = found.blocked;
    return;
  }
  if (found.unchecked.length) {
    console.info(`[main] ?doc=${documentId} opens in ${found.name}; not checked (no folder access): `
      + found.unchecked.map(p => p.name || p.projectId).join(', '));
  }
  urlParams.set('project', found.projectId);
  ctx.runtime.params.set('project', found.projectId);
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('project', found.projectId);
    window.history.replaceState(window.history.state, '', url.toString());
  } catch { /* the explicit route below reads urlParams; the address bar is a convenience */ }
}

/** A plain membership miss of a document route (not a permission, network or file error). */
function isDocumentMembershipMiss(error: unknown): boolean {
  if (error instanceof Error && error.name === 'ProjectLinkError') {
    return (error as Error & { reason?: string }).reason === 'document-not-member';
  }
  return error instanceof Error && error.name === 'DocumentNotMemberError';
}

async function applyEntryArrival(viewer: RVViewer, params: URLSearchParams): Promise<void> {
  await viewer.whenSceneReady();
  if (isPlannerEntry()) {
    const intent = (await import('../core/entry/planner-entry-intent')).plannerEntryIntent()!;
    await whenInteractionReleased();
    const { applyPlannerEntryArrival } = await import('../core/entry/planner-entry-arrival');
    await applyPlannerEntryArrival(viewer, intent);
    return;
  }
  const preset = entryViewPreset();
  if (params.has('view') && !preset) console.info('[entry] Unknown view preset ignored');
  if (preset && viewer.currentModelRoot) {
    const { applyEntryViewPreset } = await import('./rv-entry-view-preset');
    await applyEntryViewPreset(viewer, preset);
  }
  if (isUseCaseEntry()) {
    await whenInteractionReleased();
    const result = await commandRegistry.execute('sim.playPause', { paused: false }, { origin: 'ui', viewer });
    if (!result.ok) console.warn('[entry] Simulation start refused', result);
  }
}

export async function bootStartModelCatalog(ctx: BootContext) {
  const { viewer, connectEmbedEnabled, appConfig } = ctx;
  const { params, LS_KEY_MODEL } = ctx.runtime;
  // --- Workspace modes (plan-198): Viewer / HMI / DES / Planner / Commissioning / Editor ---
  // Registered after all plugins so the dropdown reflects the full set. The
  // active mode is applied AFTER the model loads (see mode-boot block below).
  // The Editor is `runtime: 'detached'`: the SimulationRuntime performs NO
  // time integration there (asset authoring, not simulation).
  //
  // The Viewer (plan-387) is the pure spectator workspace: model + kinematics,
  // Settings and the view/grouping controls — no authoring, no signals, no
  // panels. It keeps the DEFAULT `runtime: 'simulation'` on purpose (F2): the
  // kinematics must run, unlike the detached Editor. `order: 5` puts it first —
  // it is the simplest view and belongs at the top of the dropdown. The icon
  // name must exist in ModeDropdown's ICONS map or it silently falls back to the
  // generic Dashboard icon; `ViewInAr` is registered there.
  //
  // Commissioning (plan-423) is the Viewer's counterpart for virtual
  // commissioning: the same lean surface WITHOUT the operator HMI (no KPI
  // cards, no message stack, no views), but WITH the tools an integrator needs
  // to put a shared machine into operation — Inspector, Hierarchy, CONNECT and
  // the AI bridge. It keeps the default `runtime: 'simulation'` for the same
  // reason the Viewer does. `order: 35` places it between Planner (30) and
  // Editor (40) — a user decision, not a technical one.
  viewer.modes
    .register({ id: 'viewer', label: 'Viewer', icon: 'ViewInAr', order: 5 })
    .register({ id: 'hmi', label: 'HMI', icon: 'ViewQuilt', order: 10 })
    .register({ id: 'des', label: 'DES', icon: 'AccountTree', order: 20 })
    .register({ id: 'planner', label: 'Planner', icon: 'GridView', order: 30 })
    .register({ id: 'commissioning', label: 'Commissioning', icon: 'Handyman', order: 35 });
  // The Editor mode is registered by the asset-editor feature adapter (plan-434),
  // which runs inside registerPrivatePlugins above. A community build has no
  // editor, so the dropdown must not offer a mode that would open an empty shell.
  if (connectEmbedEnabled) attachConnectEmbedModeManager(viewer.modes);
  // A mode-owned docked panel (planner library, editor kinematics/materials) is
  // open only while an owning mode is active. The boot restore below
  // (`leftPanelManager.restore()`) reopens whatever this ORIGIN last persisted,
  // and a boot straight into HMI never runs the owner's `onModeDeactivate` —
  // without this the right slot kept 340 px reserved for a panel nothing renders
  // (customer hosted link, plan-640 follow-up). See core/hmi/mode-owned-panels.ts.
  attachModeOwnedPanelReconciler({
    leftPanelManager: viewer.leftPanelManager,
    modes: viewer.modes,
    on: (event, cb) => viewer.on(event, () => cb()),
  });

  // ── The generic kiosk lock (plan-721 F5) ──────────────────────────────
  //
  // `settings.mode.lock` is the declared form of what CONNECT-embed and the
  // the large CAD line/a CAD-import showcase model plugins do in code. It is applied HERE, immediately after the
  // modes are registered, and that placement is the whole contract:
  // `resolveResumeTarget` below reads `viewer.modes.lockedMode`, so a lock
  // applied later — in the model-plugin hook the project plugins use, which
  // fires AFTER the model has loaded — would be invisible to the resume rule.
  // The kiosk branch would then silently not apply and the boot would fall
  // through to the legacy catalogue resolution: exactly the failure this plan
  // exists to remove. `connect-embed-store` is the precedent to follow, the
  // project plugins are the counter-example.
  //
  // `lock()` itself ignores an unknown mode id with a warning, so a config
  // naming a mode this build does not register cannot strand the deployment.
  const configuredModeLock = lockedModeOf(appConfig);
  if (configuredModeLock) {
    viewer.modes.lock(configuredModeLock, { source: 'deployment' });
    debug('config', `Workspace locked to '${configuredModeLock}' by settings.json (mode.lock)`);
  }

  // --- Mode-driven highlight profiles (single policy point) ---
  // Applied on every 'mode-changed' (so it MUST exist before the mode-boot
  // block below restores the initial mode): HMI/DES = blue overlay fill+edges,
  // planner = green OutlinePass, editor = yellow OutlinePass. Plugins no
  // longer install/restore highlight styles themselves.
  const { RVHighlightPolicy } = await import('../core/engine/rv-highlight-policy');
  const { MODE_HIGHLIGHT_PROFILES } = await import('../core/engine/rv-highlight-profiles');
  viewer.highlightPolicy = new RVHighlightPolicy(viewer)
    .register('hmi', MODE_HIGHLIGHT_PROFILES.hmi)
    .register('des', MODE_HIGHLIGHT_PROFILES.des)
    .register('planner', MODE_HIGHLIGHT_PROFILES.planner)
    .register('editor', MODE_HIGHLIGHT_PROFILES.editor);

  // --- Auto-discover behaviors (src/behaviors/*.ts) ---
  // Each behavior file declares which GLB filenames it applies to via
  // `models[]` and gets a fresh bind context on every matching load.
  const { registerAllBehaviors } = await import('../core/behaviors');
  registerAllBehaviors(viewer.behaviors);

  // --- Model discovery ---
  //
  // ## The build-time glob is GONE (plan-735 F5)
  //
  // `import.meta.glob('/public/models/*.glb')` used to seed this list from
  // whatever GLBs happened to sit in the dev checkout's `public/models/`, and
  // that made it the ONLY thing declaring the reference model on two delivery
  // channels — which is how the viewer ended up inventing a project around
  // files nobody had published (`BundledBackend._syntheticManifest()`, also
  // gone). It also bundled the dev environment's models into every build, so a
  // private deploy had to blank the list again from `models.json` below.
  //
  // Every channel now says what it ships, in its own `project.json`, and the
  // catalogue below is filled only by things a DEPLOY actually serves:
  // `models.json`, the dev-only `/__api/private-models` endpoint, the local
  // working folder, and the CONNECT gateway. A deploy root that publishes none
  // of them has an empty catalogue and a manifest — not a glob's leftovers.
  //
  // `project` is set only for models discovered inside a private project folder
  // (dev). Deploy-root models carry none: a deploy IS one project.
  const entries: BundledModelEntry[] = [];

  // Discover private project models. `/__api/private-models` is served ONLY by
  // the dev-time Vite middleware (privateModelsPlugin); no deployed build serves
  // it, so the fetch is dev-only — gating it keeps the public/private builds from
  // logging a guaranteed 404 on every page load. (Deployed private projects swap
  // models in via the runtime `models.json` manifest below, not this endpoint.)
  if (import.meta.env.DEV) {
    try {
      const resp = await fetch('/__api/private-models');
      if (resp.ok) {
        const privateModels: Array<{ project: string; filename: string; url: string }> = await resp.json();
        for (const pm of privateModels) {
          // `project` is carried through: every private project's models come
          // down this one endpoint, and a model belongs to exactly one of them.
          // Dropping the tag here is what used to put a CAD-import showcase model's and the large CAD line's GLBs
          // into the DemoRealvirtual project's Models list.
          entries.push({ filename: pm.filename, url: pm.url, project: pm.project });
        }
      }
    } catch { /* private models endpoint not available — ignore */ }
  }

  // Runtime model manifest (generated during private project staging, replaces build-time glob).
  // If present, the manifest is AUTHORITATIVE — the build-time glob bundles
  // /public/models/*.glb from the dev environment (e.g. DemoRealvirtualWeb.glb) into every
  // build, but private deploys swap out the models folder on the server. Keeping the
  // build-time entries around would leave stale filenames matchable by localStorage, causing
  // 404s when a returning user had previously opened a model that only exists in another deploy.
  try {
    const resp = await fetch(`${import.meta.env.BASE_URL}models.json`, { cache: 'no-store' });
    if (resp.ok) {
      const runtimeModels: string[] = await resp.json();
      entries.length = 0;
      for (const filename of runtimeModels) {
        entries.push({ filename, url: `${import.meta.env.BASE_URL}models/${filename}` });
      }
    }
  } catch { /* no manifest — use build-time discovery only */ }

  // ── The demo project's own models (plan-737) ────────────────────────────
  //
  // The demo ships as a FOLDER with a manifest in it, so the catalogue reads
  // that manifest — the same rule as everywhere else since plan-735: a document
  // exists because a `project.json` says so. This replaces the demo's old share
  // of `models.json`, which the public deploy used to rewrite from the same
  // manifest; two derivations of one set is exactly the duplication plan-735
  // removed, and after the move they no longer even agreed on the URL.
  //
  // ADDITIVE, and after `models.json` on purpose. A private deploy's
  // `models.json` is authoritative about ITS models and clears the list above;
  // the demo folder is a different project that may sit beside it, so it adds
  // to the catalogue rather than replacing it. Deduped by filename so a deploy
  // that carries the demo in both shapes lists it once.
  //
  // A deploy without the folder answers 404, the catch keeps boot silent, and
  // `entries` degrades to whatever else was found — an empty selector, never a
  // crash.
  try {
    const demoBase = `${import.meta.env.BASE_URL}${DEMO_BASE_PATH}`;
    const resp = await fetch(`${demoBase}project.json`, { cache: 'no-cache' });
    if (resp.ok) {
      const manifest = await resp.json() as { documents?: Array<{ id: string; path?: unknown; devOnly?: unknown }> };
      for (const doc of manifest.documents ?? []) {
        const path = typeof doc?.path === 'string' ? doc.path.replace(/^\.?\//, '') : '';
        if (!path.toLowerCase().endsWith('.glb')) continue;
        // `library/` rows are not models — the library is app-level and has its
        // own browser. (The demo declares none since plan-737; the guard keeps
        // an older, still-deployed manifest from filling the selector with
        // component parts.)
        if (/^library\//i.test(path)) continue;
        const filename = path.split('/').pop() ?? path;
        if (entries.some(e => e.filename.toLowerCase() === filename.toLowerCase())) continue;
        entries.push({ filename, url: `${demoBase}${path}`, projectId: DEMO_PROJECT_ID, documentId: doc.id });
      }
    }
  } catch { /* no demo folder on this deploy — nothing to add */ }

  // Models published to a running CONNECT gateway (plan-365 §2.1). Laid over the
  // catalogue resolved above, never replacing it: `models.json` stays authoritative
  // where it exists, and the embedded models stay in the list (F8).
  //
  // Deliberately LAST and deliberately additive — this is the recovery path for
  // every publish this tab did not witness: a `model_changed` that arrived while
  // the browser was closed, or while the WebSocket was down, is picked up here on
  // the next load. A gateway-less deploy answers 404 and the catch below keeps the
  // boot silent, exactly as the `models.json` probe above already does.
  //
  // ## `manifest.models` is a FOREIGN catalogue, not a project manifest (plan-413 §2.6)
  //
  // plan-413 replaced `models[]`/`scenes[]`/`library[]` with one `documents[]`
  // list — in the manifests realvirtual WEB itself writes. This one it does not
  // write: `/model/manifest` is produced by the CONNECT gateway, a separate
  // program with its own release cycle, and the shape below is its published
  // contract. Renaming the field here would only mean reading a key nobody
  // sends. So this stays a compatibility ADAPTER: CONNECT's `models[]` is
  // translated into viewer catalogue entries at this boundary and the document
  // model begins on the other side of it. Same decision plan-397 took for the
  // plan-700/701 delivery manifests. If CONNECT ever speaks `documents[]`, the
  // change belongs here and nowhere else.
  // Probed only where a CONNECT gateway can actually be the page origin: the
  // embedded bundle (CONNECT serves the page), a loopback origin (local
  // gateway / dev), or any dev build (the Vite proxy forwards to the gateway,
  // remote-dev included). A static CDN deploy can never answer this route, and
  // the guaranteed 404 was a red line in every visitor's console (2026-08-31).
  const mayHaveGatewayOrigin = connectEmbedEnabled || isLoopbackOrigin() || import.meta.env.DEV;
  try {
    const resp = mayHaveGatewayOrigin
      ? await fetch('/model/manifest', { cache: 'no-store' })
      : null;
    if (resp?.ok) {
      const manifest: { models?: Array<{ name?: string; url?: string; revision?: string }> } =
        await resp.json();
      for (const model of manifest.models ?? []) {
        if (!model.url) continue;
        const url = canonicalModelUrl(model.url, import.meta.env.BASE_URL);
        const filename = model.name ?? modelFileName(url);
        // The revision the gateway reports is what makes a later download ask for
        // the current bytes instead of whatever the browser cached last week.
        setModelRevision(url, model.revision);
        if (!entries.some((e) => e.filename.toLowerCase() === filename.toLowerCase())) {
          entries.push({ filename, url });
        }
      }
    }
  } catch { /* no gateway on this origin — the build-time catalogue stands */ }

  // Expose discovered models to the HMI model selector.
  // A base entry may be expanded with selectable "model options" (supplier variants)
  // declared in a model folder's model-options.ts. An option entry reuses the SAME
  // GLB url plus an `?option=<id>` marker that the model plugin reads in onModelLoaded
  // to apply its manipulation (e.g. AAS remap) — no duplicate GLB. The generated
  // model-options index lists the dependency-light metadata modules statically.
  // Record every declared option id — listed AND deep-link-only — so the URL
  // contract knows which `?option=` a model understands (plan-373 F6).
  registerModelOptionModules(MODEL_OPTION_MODULES);
  const optionsByModel = new Map<string, Array<{ id: string; label: string }>>();
  for (const mod of MODEL_OPTION_MODULES) {
    if (mod.baseModel && Array.isArray(mod.modelOptions) && mod.modelOptions.length > 0) {
      optionsByModel.set(mod.baseModel, mod.modelOptions);
    }
  }
  // Rebuild the selector list from `entries`. Extracted so a model published to a
  // running gateway can go through exactly the same expansion instead of a second,
  // slightly different construction of the same list (plan-365).
  function publishCatalog(): void {
    viewer.setAvailableModels(entries.flatMap((e) => {
      const baseLabel = e.filename.replace(/\.glb$/i, '');
      const base = { url: e.url, label: baseLabel };
      const opts = optionsByModel.get(baseLabel);
      if (!opts) return [base];
      const sep = e.url.includes('?') ? '&' : '?';
      return [
        base,
        ...opts.map((o) => ({ url: `${e.url}${sep}option=${o.id}`, label: `${baseLabel} (${o.label})` })),
      ];
    }));
  }
  publishCatalog();

  // ── Project resolution, half one (plan-372 §2.10) ─────────────────
  // Which project is active has to be known BEFORE `initSceneStore()`, but
  // the pre-existing `restoreLastProject()` needs an already-attached
  // SceneStore — a cycle. It is therefore split in two: this half resolves
  // the project and opens its backend READ-ONLY (no writer, no bus
  // subscription, nothing written), the second half runs after the attach.
  //
  // The bundled backend is fed the model list resolved above rather than
  // re-deriving it: `entries` alone comes from four deploy-specific paths,
  // and a second discovery implementation would eventually disagree with
  // this one. Feeding `entries` *from* the resolved project is the
  // browser/folder backends' job (Phase 2/3) — the invariant that matters here
  // is that the list still stands before the SceneStore constructor reads it.
  //
  // There is no second list any more. `publishedScenes` used to be handed in
  // beside it, discovered from `scenes/index.json` — the second catalogue and
  // the second identity space plan-731 melted into `documents[]`.
  // Remembered for the appliance boot verdict further down (plan-721 F8): WAS
  // this boot pointed at a served project, and did that URL actually answer
  // with a readable `project.json`? Both facts are established here and
  // nowhere else — re-deriving them later would mean a second fetch and a
  // second chance to disagree with what was actually resolved.
  ctx.servedProjectUrl = null;
  ctx.servedFromQuery = false; // plan-2018: the served project came from ?projectUrl=
  ctx.servedProjectManifestOk = false;

  // The workspace root is retired (plan-743). Its keys are dropped BEFORE the
  // project resolves, so the demo collision guard in this same boot cannot see
  // a handle that is about to disappear. Never throws, never blocks the boot.
  await runLegacyCleanup();

  try {
    // Only the demo project's own models. `viewer.availableModels` is the
    // deploy-wide selector list — in dev that includes every private customer
    // project — and handing it to the bundled backend would make each of those
    // GLBs a model *of* the demo project.
    const demoModelUrls = new Set(
      entries.filter(e => !e.project || e.project === DEMO_PROJECT_FOLDER).map(e => e.url),
    );
    const bundled = getProjectStore().getBundledBackend({
      models: viewer.availableModels
        .filter(m => demoModelUrls.has(m.url.split('?')[0]!))
        .map(m => ({ url: m.url, label: m.label })),
    });
    // ?project=<slug> is additive and resolves BEFORE ?scene= / ?model=
    // (plan-372 §2.11): those identify something *within* a project, so
    // resolving them first would look the id up in whichever project happened
    // to be restored from the last session.
    const urlParams = new URLSearchParams(window.location.search);
    // plan-2589 (LOP #663, #994): `?doc=` or `?scene=` without `?project=` names an id that is unique only per
    // project. Look it up in every readable project BEFORE the project resolves, so the restored
    // project never decides silently. Settings `projectUrl` makes this a hosted boot (no scan).
    if ((urlParams.has('doc') || urlParams.has('scene')) && !urlParams.has('project')) {
      // A failed lookup (e.g. the chunk did not load) must not fall back to the restored project,
      // which would be exactly the silent choice this replaces: the card says so, nothing opens.
      await resolveUnqualifiedDocLink(ctx, urlParams, (appConfig.projectUrl ?? '').trim() !== '')
        .catch(e => {
          console.warn('[main] Document project lookup failed:', e);
          // A plain Error on purpose: the lookup chunk (and its error class) may be what failed to load.
          ctx.projectLinkError = new Error(`Could not check which project holds document "${urlParams.get('scene') || urlParams.get('doc')}". `
            + 'Open the project overview, or add ?project=<id> to the link.');
        });
    }
    const urlProject = urlParams.get('project');
    // ?projectUrl=<deploy root> opens a project published somewhere else,
    // read-only (plan-700 Phase 7 / F12). It resolves BEFORE ?project=, which
    // then selects within that deploy rather than within ours. Since plan-759
    // a hosted deploy names its served project in settings.json (`projectUrl`,
    // `p/` next to the runtime); the query keeps overriding it. A hosted boot
    // resolves ONLY that project (`remoteRequired`, F4b): a fetch error shows
    // the error card and never another project of this origin.
    const urlProjectRoot = resolveServedProjectUrl(
      urlParams.get('projectUrl'),
      appConfig.projectUrl,
      document.baseURI,
    );
    ctx.servedProjectUrl = urlProjectRoot;
    // plan-2589: a served deploy names its project through its URL, so no link written in this
    // page carries `?project=` (it would only select within that deploy).
    setServedDeploy(!!urlProjectRoot);
    ctx.servedFromQuery = (urlParams.get('projectUrl') ?? '').trim() !== '';
    // plan-2331 B12: the registry of bundled projects reads `demo-projects.json`
    // once, in parallel with the resolve below (which awaits it only when a
    // restore target or `?project=` names a bundled project). A hosted boot
    // resolves only its served project and needs no registry.
    if (!urlProjectRoot) void getProjectStore().getBundledRegistry().load();
    await getProjectStore().resolveActiveProject({
      bundledBackend: bundled,
      // plan-2677 F6: `?fresh=1` includes `?noresume=1` (no session restore for this load).
      noResume: urlParams.get('noresume') === '1' || isFreshLoad(),
      ...(urlParams.has('project') ? { projectId: urlProject ?? '' } : {}),
      // plan-2677 F8: `?source=connect` takes the project only from its CONNECT folder, never another source.
      ...(urlParams.has('project') && urlParams.get('source') === 'connect' ? { source: 'connect' as const } : {}),
      ...(urlProjectRoot ? { remoteBaseUrl: urlProjectRoot, remoteRequired: true } : {}),
    });
    // The backend is cached per base URL, so this is the SAME instance
    // `resolveActiveProject` just consulted — the flag, not a second fetch.
    if (urlProjectRoot) {
      ctx.servedProjectManifestOk =
        getProjectStore().getRemoteBackend(urlProjectRoot).hasDeployedManifest();
    }
  } catch (e) {
    console.warn('[main] Project resolution skipped:', e);
    if (params.has('project')) ctx.projectLinkError = e;
  }

  // Filename links wait for every bundled manifest so ambiguity is observable.
  entries.push(...await (await loadBundledRouting()).bundledModelEntries(getProjectStore().getBundledRegistry()));

  // ── Scene window: register, migrate any legacy autosave, build store ──
  // Migration runs once: if `rv-layout-autosave` exists from a previous session,
  // import it as an "Untitled Layout" entry in the new registry so users don't
  // lose their work. Idempotent on subsequent boots.
  migrateLegacyAutosave();
  const sceneStore = initSceneStore(viewer);
  ctx.finishBootDocumentOpen = undefined!;
  const documentUiReady = new Promise<void>(resolve => { ctx.finishBootDocumentOpen = resolve; });
  let openedModelResult: import('../core/engine/rv-scene-loader').LoadResult | undefined;
  viewer.on('model-loaded', ({ result }) => { openedModelResult = result; });
  const finishDocumentOpen = async (openId: number) => {
    await documentUiReady;
    await viewer.whenSceneReady();
    if (openId !== viewer.documentOpenId) return;
    // The boot load precedes the always-mounted GroupsOverlay listener.
    const { applyPersistedGroupVisibility } = await import('../core/hmi/GroupsListContent');
    if (openId !== viewer.documentOpenId) return;
    applyPersistedGroupVisibility(viewer, openedModelResult);
    viewer.markDocumentOpened(openId);
  };
  const trackDocumentOpen = <T,>(load: (context: DocumentOpenContext) => Promise<T>,
    opts?: { openContext?: DocumentOpenContext; preserveDocumentOpen?: boolean; startLayoutEditorExplicit?: boolean }): Promise<T> => runDocumentOpen({
      context: opts?.openContext, preserve: opts?.preserveDocumentOpen,
      begin: () => viewer.beginDocumentOpen(), current: () => viewer.documentOpenId,
      editorExplicit: opts?.startLayoutEditorExplicit ?? (params.get('mode') === 'editor' || viewer.modes.lockedMode === 'editor'),
      setEditorExplicit: value => { viewer.startLayoutEditorExplicit = value; },
      load,
      complete: openId => { void finishDocumentOpen(openId).catch(error => console.error('Document open completion failed', error)); },
    });
  installReceiverDocumentOpen(sceneStore, trackDocumentOpen, appConfig);
  const loadSceneDocument = viewer.loadScene.bind(viewer);
  viewer.loadScene = (scene, trust, opts) => trackDocumentOpen(
    openContext => loadSceneDocument(scene, trust, { ...opts, openContext }), opts);
  const loadModelDocument = viewer.loadModel.bind(viewer);
  viewer.loadModel = (url, opts) => trackDocumentOpen(
    openContext => loadModelDocument(url, { ...opts, openContext }), opts);


  // Attach here, not inside the project-restore branch below. Two of the three
  // boot paths (the CONNECT-only entry and the Firebase demo) never reach that
  // branch, and an unattached store makes `ProjectStore.hasUnsavedWork()` — now
  // the ONE answer to "is there unsaved work", including the unload guard's —
  // silently blind to the scene on exactly those paths. Attaching is two
  // assignments plus the hydrator; `hydrateScene()` with no project open reads
  // the cache or returns false, and writes nothing. What genuinely needs the
  // project is `hydrateProjectScenes()`, which stays where it was.
  getProjectStore().attachToSceneStore(sceneStore);

  // plan-590: the signal-rename coordinator intercepts undo / redo of its tagged entries in the
  // planner's document and in every document the editor opens — from the moment they open, so a
  // tagged entry from a reloaded session is refused instead of being undone model-only.
  await (await import('../core/hmi/signal-rename-wiring')).installSignalRenameWiring(viewer);
  // plan-614 F1: an editor edit refused AFTER it started (rolled back) is toasted, not swallowed.
  installEditRefusalWiring(viewer);

  // ── User plugin overrides: restore what the user switched off (plan-435) ──
  // Placed after the last `viewer.use()` and after project resolution, but
  // BEFORE any model load: a plugin the user switched off must never receive
  // an `onModelLoaded` it would immediately have to undo. Overrides for
  // plugins registered later (model plugins, DebugEndpoint, McpBridge) are
  // remembered by the viewer and applied in `use()`.
  {
    const resetPlugins = new URLSearchParams(window.location.search).get('resetPlugins');
    if (resetPlugins === '1') clearAllPluginOverrides();
    const scope = overrideScopeKey(
      getProjectStore().getProject()?.id ?? null,
      // No model is loaded yet, so the last-model key is the best stand-in for
      // "which model is about to open" when no project is active.
      readLocalStorage(LS_KEY_MODEL),
    );
    if (scope !== null) {
      viewer.applyPersistedPluginOverrides(loadPluginOverrides(scope));
      viewer.on('plugins-changed', (data: unknown) => {
        const kind = (data as { kind?: string } | null)?.kind;
        if (kind !== 'user-disabled' && kind !== 'user-enabled') return;
        savePluginOverrides(scope, viewer.getPersistedPluginOverrideIds());
      });
    }
  }

  // The ONE unload guard for the page. It replaces the asset editor's own,
  // which was installed in `_activate` and torn down in `_deactivate` — so it
  // asked in editor mode and nowhere else, and the case that loses the most
  // work went unasked: a shared link opens a TRANSIENT workspace, which by
  // design never autosaves, in viewer or planner mode. Someone who bound their
  // PLC signals to a shared demo and pressed F5 lost all of it in silence.
  //
  // Asks `hasUnpersistedWork()`, never `hasUnsavedWork()`: a normal workspace is
  // dirty most of the time and its autosave already carried it across the
  // reload. A dialog that appears when nothing is at stake is one the user
  // learns to click away, which is how a guard stops working.
  // DEV ONLY: a Vite full reload is not the user leaving the page. Editing a
  // .ts file that cannot be hot-patched makes Vite call location.reload(), the
  // guard below turns that into Chrome's "Reload site? Changes you made may not
  // be saved" modal, and the dev loop stops dead until a human clicks it — on
  // every such edit. Worse for an agent session: the modal is a NATIVE browser
  // dialog, so nothing in the page (and no MCP tool) can dismiss it, and every
  // web_* call blocks behind it until it times out.
  //
  // Vite announces the reload first, so the guard can stand down for exactly
  // that case. Nothing is risked: `import.meta.hot` exists only in dev, and the
  // draft autosave carries the document across the reload anyway — which is the
  // same reason this guard asks `hasUnpersistedWork()` and not `hasUnsavedWork()`.
  let viteFullReload = false;
  if (import.meta.hot) {
    import.meta.hot.on('vite:beforeFullReload', () => { viteFullReload = true; });
    // A failed/aborted reload must not leave the guard disarmed for good.
    import.meta.hot.on('vite:error', () => { viteFullReload = false; });
  }

  // plan-2852 P1b A: one hook for both lineages. While the page is session-only, `hasUnpersistedWork()` answers "does
  // the state differ from the last loaded or downloaded one?" (rv-session-policy: markSessionClean / markSessionDirty),
  // so there is no second guard to keep in step.
  window.addEventListener('beforeunload', (e) => {
    if (viteFullReload) return;
    if (!getProjectStore().hasUnpersistedWork()) return;
    e.preventDefault();
    if (isSessionOnly()) e.returnValue = ''; // the legacy spelling some browsers still need for the standard prompt
  });

  // --- Load model helper ---
  // `options.overlay` carries the materialised rv-extras overrides from
  // loadScene(); it MUST be forwarded to viewer.loadModel so overrides are
  // applied to the GLB during traversal. Dropping it here was why saved drafts
  // reloaded with the original GLB values instead of the edited ones.
  // Remember the last requested model so the error overlay's Retry button can
  // re-run it after a failure.
  ctx.lastLoadRequest = null;


  Object.assign(ctx, { entries, publishCatalog, sceneStore });
}

/** Load document-link mode and recovery policy only for a document URL. */
export async function openDeepLinkDocument(
  ctx: Pick<BootContext, 'viewer' | 'sceneStore' | 'resumeBootMode' | 'libraryProjectLoader'>,
  id: string, project: RvProject | null,
  openContext: DocumentOpenContext = documentOpenContext(id),
): Promise<void> {
  await (await import('./boot-document-link')).openDeepLinkDocument(ctx, id, project, openContext);
}

export async function applyStartModel(ctx: BootContext) {
  const openContext = documentOpenContext('boot routing');
  const { connectEmbedEnabled, viewer, firebaseDemoName, urlGlb, loadModel, librarySignatureOf, libraryProjectLoader, appConfig, shareBootParams, sceneStore, entries, shareBootTarget } = ctx;
  const { hideLoadingOverlay, params, guardHeavyRestore, showLoadingError, LS_KEY_MODEL } = ctx.runtime;
  let prepareNewEditorDocument: (() => Promise<void>) | undefined;
  // plan-2578 fix 10: the Projects dashboard's startup gate waits for this
  // routing's outcome (`boot-document-outcome.ts`) and never opens over a
  // restored document. Published once every boot operation settled (below).
  setBootDocumentOutcome('pending');
  // True when the default-model boot below had nothing the session asked for
  // and loaded the catalogue's first model only: an empty start, not a restore.
  let bootFirstModelOnly = false;
  // A start load the routing does not wait for (the Firebase demo): the outcome
  // is published only once it settled, never at the routing's end.
  let deferredBootLoad: Promise<BootOperationEnd> | null = null;
  const startDecision = decideStartModel({ connectEmbedEnabled, firebaseDemoName, urlGlb });
  if (ctx.projectLinkError) {
    const { reportOpenFailure } = await import('../core/hmi/open-failure-report');
    reportOpenFailure(openContext, { kind: 'project', name: params.get('project') ?? params.get('doc') ?? 'the linked project', reason: ctx.projectLinkError });
    await reportProjectLinkError(ctx, ctx.projectLinkError);
  } else if (startDecision.entry === 'connect-embed') {
    // CONNECT public-demo is intentionally model-empty on every boot. This
    // single branch suppresses every URL, Firebase, saved-scene, persisted
    // model, configured-default and entries[0] restore path below.
    hideLoadingOverlay();
    viewer.leftPanelManager.open('connect', getStoredConnectPanelWidth());
  } else if (startDecision.entry === 'firebase') {
    const bucketName = 'realvirtual-files.firebasestorage.app';
    const storagePath = `demo/webviewer/${firebaseDemoName}/demo.glb`;
    const firebaseGlbUrl = `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodeURIComponent(storagePath)}?alt=media`;
    debug('config', `Firebase demo: "${firebaseDemoName}" → ${firebaseGlbUrl}`);
    document.title = `${firebaseDemoName} - realvirtual`;
    // Not awaited (the HMI mounts while the demo downloads, as before), but the
    // Projects gate waits for it: the viewer it leaves decides.
    deferredBootLoad = loadModel(firebaseGlbUrl, { openContext }).then(bootLoadEnd);
  } else {
    // ── Project restore (plan-370 §4b boot mount point) ───────────────
    // Awaited BEFORE any scene/model routing. `openProjectFolder()` is
    // async I/O; without an explicit gate here the boot would first load
    // the default/URL model and then visibly jump to the project's active
    // scene. Hydration seeds the active scene and its `rv-scenes/active`
    // pointer, so the existing routing below picks it up unchanged.
    // Entirely a no-op when no project was open last session — the
    // non-project boot path is bit-for-bit what it was.
    try {
      const projectStore = getProjectStore();
      // (The store is attached at construction now — see there for why.)
      // Half two (plan-372 §2.10): reconciliation, the conflict prompt, the
      // dirty guard, lazy hydration — and `activate()`, the first point in
      // the whole boot at which anything may be written to disk. It needs the
      // attached store, which is why it cannot move up to half one.
      await projectStore.hydrateProjectScenes(openContext);
      // The manifest's `libraries[]` become project-level catalogs (§2.6.3).
      // The project's OWN library/ folder is a separate mechanism — the
      // provider installed above — and needs nothing here.
      //
      // Awaited here, and kept in sync from here on by the subscription above:
      // `subscribe` does not fire on subscribe, so the first project still
      // needs this call. The signature guard makes the pair idempotent.
      const bootProject = projectStore.getProject();
      ctx.appliedLibraries = librarySignatureOf(bootProject);
      const bootView = withBundledCatalogAsLibraryProject(bootProject);
      libraryProjectLoader.setProject(bootView);
      await getLibraryStore().applyProjectLibraries(readProjectLibraries(bootView));

      // The plan-397 phase-7 op-log→GLB conversion used to run here. It is gone
      // with the rest of the JSON scene reader (plan-413 phase 6): a stored
      // op-log record now gets the F10 error from `rv-scene-storage.readScene`,
      // naming the release that can still convert it.
    } catch (e) {
      if (!owns(openContext)) return;
      const { reportOpenFailure } = await import('../core/hmi/open-failure-report');
      reportOpenFailure(openContext, { kind: 'project', name: params.get('project') ?? 'the restored project', reason: e });
      console.warn('[main] Project restore skipped:', e);
      if (params.has('project')) await reportProjectLinkError(ctx, e);
    }

    // ── Hosted start document (plan-640) — ONE switch for every place ──
    //
    // Computed HERE, right after `hydrateProjectScenes()` (only that fills the
    // project — `resolveActiveProject()` merely resolves it) and before the
    // implicit `?mode=planner` empty route below. `project.json` →
    // `settings.start` applies only to a REAL hosted deploy: a served project,
    // no kiosk lock (`lockedMode` is set from `mode.lock` far above), and the
    // deploy's own `settings.json` marker `hostedDeploy: true`. A `?projectUrl=`
    // boot anywhere else never carries the marker. This one value gates the
    // implicit empty route, the active-scene restore and the hosted branch.
    const hostedStart = ctx.servedProjectUrl && viewer.modes.lockedMode === null && appConfig.hostedDeploy === true
      ? readProjectStart(getProjectStore().getProject())
      : null;
    // plan-2018: a `?projectUrl=` deep link without the deploy marker (and no
    // kiosk lock) opens the project's start document (`settings.start`, else
    // `defaultModel`) — it must beat the implicit planner empty route and the
    // saved-active-scene restore exactly like the hosted start does.
    const deepLinkProject = getProjectStore().getProject();
    const deepLinkStart = ctx.servedProjectUrl && ctx.servedFromQuery
      && viewer.modes.lockedMode === null && appConfig.hostedDeploy !== true
      ? readProjectStart(deepLinkProject)
      : null;
    // The whole unlocked query boot (document, dashboard AND error verdict)
    // keeps the implicit planner empty route and the saved-scene restore away.
    const deepLinkApplies = resolveDeepLinkBoot({
      servedProjectUrl: ctx.servedProjectUrl,
      servedFromQuery: ctx.servedFromQuery,
      modeLocked: viewer.modes.lockedMode !== null,
      hasDeployedManifest: ctx.servedProjectManifestOk,
      documentCount: documentsOf(deepLinkProject).length,
      hostedDeploy: appConfig.hostedDeploy === true,
      start: deepLinkStart,
      defaultModel: projectStartDocument(deepLinkProject),
      documents: documentsOf(deepLinkProject),
    }).suppressImplicitRoutes;
    const hostedStartApplies = hostedStart !== null || deepLinkApplies;
    // LOP #850: an unlocked project without an explicit document route owns its
    // entire resume chain; global defaults, saved scenes and catalogue rows cannot fill it.
    const projectResumeOnly = !!getProjectStore().getProject() && viewer.modes.lockedMode === null
      && !['doc', 'scene', 'model', 'glb'].some(key => shareBootParams.get(key));

    // ── URL routing for the unified Scene model ───────────────────────
    // ?scene=<id>             → open a saved scene by id (highest priority)
    // ?scene=builtin:<file>   → open a built-in by filename match
    // ?scene=empty            → fresh empty scene
    // ?glb=<url> | ?glb=s:<id> → share boot decides live trust (plans 386, 560)
    // ?model=<url>            → legacy alias (handled below)
    let sceneRouted = !!ctx.projectLinkError;
    // ?doc=<documentId> — the one open verb (plan-716 §2.5, F5).
    //
    // Read here and routed AFTER `?scene=`, which is not an accident: the alias
    // redirect below rewrites an old `?scene=scn_…` to `?doc=` and opens it in
    // the same turn, so letting `?doc=` win first would make an old bookmark
    // resolve against a parameter that is not there yet. Both end in the same
    // `openDocument` call.
    // `?doc=new` is a RESERVED value (2026-09-05, Option C): it never names a
    // stored document — those ids carry the `doc_` prefix the project mints —
    // and boots the same fresh empty scene as `?scene=empty`. It exists for the
    // editor entry `?doc=new&mode=editor`, where the asset editor then mints a
    // real document in the project in view (plan-719 F3) instead of showing
    // the dashboard.
    const rawUrlDoc = shareBootParams.get('doc');
    const urlDocNew = rawUrlDoc === 'new';
    const urlDoc = urlDocNew ? null : rawUrlDoc;
    let sceneDocumentId: string | undefined;
    // `?doc=new&mode=editor`: the document is minted HERE, before the routing
    // and before the editor activates, for two reasons found on 2026-09-05:
    //  - the bundled demo project is read-only, so the editor's own create
    //    returned null and it fell back to the dashboard (plan-719 §2.11).
    //    User decision: switch to My Workspace silently, which always exists
    //    and is writable (plan-716 §2.2 / plan-726 follow-up).
    //  - handing the document over as a PENDING open makes the editor take
    //    its explicit-open branch and skip the resume chain (crash draft,
    //    last-edited asset) that would otherwise reopen an old asset.
    prepareNewEditorDocument = async () => {
      const store = getProjectStore();
      const writable = store.getBackend()?.writable
        ? true
        : await store.openWorkspaceProject({ openContext }).catch(() => false);
      if (writable) {
        try {
          const folder = newDocumentFolderFor(store.getProject()?.id, null);
          const target = await createDocument(store, newDocumentNameFor(folder), { folder });
          setPendingAssetOpen({ kind: 'document', documentId: target.documentId, path: target.relPath, name: target.name });
          showInstruction({
            id: 'doc-new-created',
            text: `New asset created in ${[store.getProject()?.name, target.relPath].filter(Boolean).join('/')}`,
            anchor: { kind: 'edge', edge: 'bottom' },
            style: 'toast',
            autoClearAfterMs: 4000,
            source: 'doc-new',
          });
        } catch (e) {
          // The editor's own "nothing to open" branch is the fallback — it
          // will try the create again and, failing that, show the dashboard.
          console.warn('[main] ?doc=new: could not create a document up front:', e);
        }
      }
    };
    if (!sceneRouted && urlDocNew && !shareBootParams.get('scene') && shareBootParams.get('mode') === 'editor' && !needsTermsForAction()) await prepareNewEditorDocument();
    // ?mode=planner boots a fresh empty scene (unless an explicit ?scene/?model
    // is given) so a published link drops the user straight into layout authoring.
    //
    // plan-386 Finding 15: `?glb=` has to be in that exclusion list too. It was
    // not, and the consequence was silent — `?glb=…&mode=planner` synthesised
    // `scene=empty`, the empty scene won on precedence, and the shared content
    // the whole link existed for never arrived. Covered by
    // `share_GlbWithPlannerMode_NotOverriddenByEmpty`.
    //
    // 2026-08-31: `?doc=` joined the list for the identical reason — the
    // planner demo's own link is `?doc=…&mode=planner`, and the synthesised
    // empty scene silently outranked the document it pointed at.
    //
    // plan-640: on a hosted deploy with a start document the IMPLICIT empty
    // route is suppressed — `/<code>/?mode=planner` opens the start document in
    // the planner. Explicit `?scene=empty` and `?doc=new` keep working.
    const plannerMode = shareBootParams.get('mode') === 'planner' || isPlannerEntry();
    // `?scene=` / `?model=`: shared-link parameters — do not rename (plan-777 P1).
    const urlScene = shareBootParams.get('scene')
      ?? ((urlDocNew || (plannerMode && !params.get('model') && !urlGlb && !urlDoc && !hostedStartApplies)) ? 'empty' : null);
    if (!sceneRouted && urlScene) {
      try {
        if (urlScene === 'empty') {
          // Explicit ?scene=empty sets the draft aside; otherwise resume it (mirror of
          // openBuiltin's resume semantics). `newEmpty()` would discard it —
          // that's reserved for the explicit "New empty scene" UI gesture.
          if (isPlannerEntry()) await sceneStore.openPlannerEntryEmpty(openContext);
          else await sceneStore.openEmpty({ openContext, fresh: shareBootParams.get('scene') === 'empty' });
          hideLoadingOverlay();
          sceneRouted = true;
        } else if (urlScene.startsWith('builtin:')) {
          const wanted = decodeURIComponent(urlScene.slice('builtin:'.length));
          const match = entries.find(e => e.filename === wanted || e.url === wanted || e.url.endsWith(`/${wanted}`));
          if (match) {
            const label = match.filename.replace(/\.glb$/i, '');
            // Carry a top-level `?option=` into the model url so a deep link like
            // `?scene=builtin:DemoRealvirtualWeb.glb&option=bosch` still reaches
            // ModelOptionPlugin. Unknown options are ignored here and dropped from
            // the address bar by the scene store (plan-373 F6).
            await sceneStore.openBuiltin(withOptionParam(match.url, label, params.get('option')), label, { openContext });
            hideLoadingOverlay();
            sceneRouted = true;
          }
          // No match — fall through to default model resolution below.
        } else if (urlScene.startsWith('published:')) {
          // ── A legacy ?scene=published:<name> link (plan-731 Phase 2) ────────
          //
          // `published:<urlName>` was the SECOND document identity space: its own
          // catalogue (`scenes/index.json`), its own open verb and its own row
          // highlight, all standing beside `stableDocumentId(path)`. plan-731
          // melted it down — the examples are ordinary `documents[]` rows now,
          // and this token survives only as an ALIAS onto one of them.
          //
          // What used to decide here was the catalogue; what decides now is the
          // MANIFEST, which is the same authority `?doc=` answers to. A name the
          // manifest does not carry falls through to the default boot chain,
          // exactly as an uncatalogued name used to — the outcome is unchanged,
          // only the source of truth moved.
          //
          // The address bar is normalised to `?doc=` for the same reason the
          // `scn_` alias branch below does it: a re-share or a bookmark should
          // carry the identity this build actually mints, and `replaceState`
          // keeps the old URL out of the Back button.
          const doc = resolvePublishedSceneParam(
            urlScene, documentsOf(getProjectStore().getProject()),
          );
          if (doc) {
            assertOwns(openContext);
            window.history.replaceState(
              {}, '', sceneUrlToDocumentUrl(window.location.href, doc.id),
            );
            await sceneStore.openDocument(doc.id, { openContext, name: doc.name });
            // Restore the example's preferred workspace mode (e.g. planner) from
            // its manifest row, so a shared/reloaded legacy link lands in the
            // right mode even without ?mode= in the URL. An explicit ?mode=
            // still wins (see the mode precedence block further down).
            if (typeof doc.mode === 'string' && doc.mode) ctx.publishedBootMode = doc.mode;
            hideLoadingOverlay();
            sceneRouted = true;
          }
          // Not a document of this project — fall through to default resolution.
        } else if (resolveSceneRoute(urlScene, documentsOf(getProjectStore().getProject()))) {
          // ── An old ?scene=scn_… link for a converted scene (plan-716 §2.4) ──
          //
          // The alias map is guaranteed to exist here: the migration runs awaited
          // inside `resolveActiveProject()`, which is above this line by the §2.3
          // boot anchor. The address bar is normalised to `?doc=` so a re-share,
          // a bookmark or a reload carries the new identity — and `replaceState`,
          // not `pushState`, because the old URL is not a place the Back button
          // should return to.
          //
          // Phase 3 (§2.5): what opens it is now the open VERB itself. The
          // redirect above is unchanged — the address bar is normalised first —
          // and `openDocument` is what the normalised URL would have reached on
          // the next reload anyway, so a converted link and a fresh `?doc=` link
          // are the same code path from here on.
          const route = resolveSceneRoute(urlScene, documentsOf(getProjectStore().getProject()))!;
          assertOwns(openContext);
          window.history.replaceState(
            {}, '', sceneUrlToDocumentUrl(window.location.href, route.documentId),
          );
          if (route.kind === 'document' || params.has('project') || ctx.servedProjectUrl) {
            sceneDocumentId = route.documentId;
          } else {
            // Aliased, but not a row in the ACTIVE project's manifest. Not yet
            // "gone" (plan-726 follow-up): the boot's active project is the
            // deploy's own — the demo, on our deploys — while the migration's
            // documents live in "My Workspace". `openScene` carries the
            // cross-project hop for exactly this case: it re-resolves the
            // alias, asks the workspace manifest, switches when it owns the
            // row, and throws only when the document is genuinely nowhere.
            // Only then is "converted but gone" the honest answer.
            try {
              await sceneStore.openScene(urlScene, { openContext });
              if (!owns(openContext)) return;
              hideLoadingOverlay();
              sceneRouted = true;
            } catch (error) {
              if (!owns(openContext)) return;
              await reportSceneOpenFailure(sceneStore, openContext, route.documentId, error);
              if (!owns(openContext)) return;
              console.warn(`[main] ${urlScene} was converted to ${route.documentId}, which no longer exists.`);
              hideLoadingOverlay();
              autoOpenProjectsDashboard();
              sceneRouted = true;
            }
          }
        } else {
          // Treat as a saved scene id. Guard against a huge auto-loaded part.
          if (await guardHeavyRestore(urlScene)) {
            if (!owns(openContext)) return;
            // Only a pre-migration cache record without a manifest owner needs the old reader.
            if (ctx.docLinkUnresolved && urlScene.startsWith('scn_') && readScene(urlScene)) {
              await sceneStore.openScene(urlScene, { openContext });
              if (!owns(openContext)) return;
              hideLoadingOverlay();
              sceneRouted = true;
            } else sceneDocumentId = urlScene;
          }
          // else: user chose empty/clear → fall through to the default boot.
        }
      } catch (e) {
        if (!owns(openContext)) return;
        console.warn(`[main] Failed to open ?scene=${urlScene}:`, e);
        await reportSceneOpenFailure(sceneStore, openContext, urlScene, e);
        if (!owns(openContext)) return;
        sceneRouted = true;
        // Fall through to default model resolution.
      }
    }

    // ── ?doc=<documentId> — the one open verb (plan-716 §2.5, F5) ─────────
    //
    // Every owned artefact is a document, so this is what a shared link, a
    // bookmark and a reload all carry from Phase 3 onwards. It is alias-tolerant
    // through `openDocument`, so even a `?doc=scn_…` — which nothing writes, but
    // which a hand-edited URL can produce — lands on the right row.
    //
    // A document id the manifest does not list is NOT a fall-through: the boot
    // has a project open and that project says the row is gone, so the honest
    // answer is to say so and show the list, exactly as the alias `missing`
    // branch above does. Falling through would silently boot the demo instead.
    const openLink = async (urlDoc: string, idOnly: boolean) => {
      try {
        const { openDocumentLink } = await import('../core/project/rv-project-link');
        if (!owns(openContext)) return;
        await openDocumentLink(urlDoc, {
          search: params.toString(), store: getProjectStore(), idOnly, openContext,
          openDocument: (id, project) => openDeepLinkDocument(ctx, id, project, { ...openContext, failureReport: 'deferred' }),
        });
        if (!owns(openContext)) return;
        hideLoadingOverlay();
        sceneRouted = true;
      } catch (e) {
        if (!owns(openContext)) return;
        console.warn(`[main] Failed to open ?doc=${urlDoc}:`, e);
        await reportSceneOpenFailure(sceneStore, openContext, urlDoc, e);
        if (!owns(openContext)) return;
        sceneRouted = true;
        // The public demo keeps its own card: Retry (same URL) + website link (doc-deploy.md, terms-gate e2e g).
        if (__RV_TERMS_GATE__ === 'demo') {
          hideLoadingOverlay();
          showLoadingError('This demo scene is not available.');
        } else if (ctx.docLinkUnresolved && isDocumentMembershipMiss(e)) {
          // plan-2589: no readable project lists the id; say so, and name the folders that could
          // not be checked, instead of the bare "Document … not found".
          const { documentNotFoundError } = await import('../core/project/rv-doc-project-lookup');
          if (!owns(openContext)) return;
          await reportProjectLinkError(ctx, documentNotFoundError(urlDoc, ctx.docLinkUnresolved));
        } else {
          await reportProjectLinkError(ctx, e);
        }
        sceneRouted = true;
      }
    };
    if (sceneDocumentId) await openLink(sceneDocumentId, true);
    else if (!sceneRouted && urlDoc) await openLink(urlDoc, false);
    if (!owns(openContext)) return;

    // ── ?glb= — a shared GLB from a host we do not control (plan-386 §2.5b) ──
    //
    // Share boot discarded competing doc/scene routes. Setting `sceneRouted` here
    // is what skips BOTH the legacy model resolution below AND the
    // active-saved-scene resume — a link somebody sent must not open in the
    // visitor's last scene.
    //
    // Note what this branch does NOT call: `loadModel()` (the hull above, which
    // writes LS_KEY_MODEL and marks a GLB active) and `sceneStore.openBuiltin()`
    // (which persists a draft). It goes through `viewer.loadModel()` directly —
    // see rv-share-boot.ts for why that is the binding architecture, not taste.
    if (decideStartModel({ sceneRouted, urlGlb }).openShare && urlGlb) {
      const { bootSharedGlb } = await import('../core/share/rv-share-boot');
      const outcome = await bootSharedGlb(viewer, urlGlb, { target: shareBootTarget, openContext });
      hideLoadingOverlay();
      // A refused share stays on its error card. Falling through would load
      // another model, retire its Problems entry and write the visitor's state.
      sceneRouted = true;
      if (!outcome.ok) {
        console.warn(`[main] Shared link could not be opened: ${outcome.error}`);
      }
    }

    // Model priority: URL param > last opened (localStorage, if still available) > settings.json defaultModel > first model.
    // The user's last choice wins over the deployer's default — `defaultModel` only kicks in on first visit
    // (empty localStorage) or when the saved model no longer exists in the manifest (e.g. after a deploy removed it).
    const urlModel = params.get('model');
    // The PROJECT's own start document outranks the global `settings.json` one
    // — the same merge `resolveResumeTarget` is fed above, and the same rule
    // plan-721 established for the appliance (plan-726 Phase 2).
    //
    // This legacy resolution prepares the fallback before project resume below.
    // On a project-only boot it must remain inert: neither an absent start nor
    // an unresolved reference permits a different project's model to open.
    // Without a project, and under the existing kiosk rules, the same legacy
    // bare-filename or `models/` path resolution against the discovered catalogue
    // remains available exactly as before. Explicit model routes also retain
    // their existing resolution; the project-only gate excludes those links.
    assertOwns(openContext);
    const configModel = projectResumeOnly ? null : (projectStartDocument(getProjectStore().getProject())
      ?? appConfig.defaultModel);
    const savedModel = projectResumeOnly ? null : readLocalStorage(LS_KEY_MODEL);

    // Resolve configModel: match against discovered entries, or build a URL from filename/path
    let resolvedConfigModel: string | null = null;
    if (configModel) {
      // Matched on the bare filename too: the demo models are served from the
      // DemoRealvirtual project mount in dev (`/private-models/…`) and from
      // `models/` in a deploy, so a `models/X.glb` setting must find either.
      const configBase = configModel.split('/').pop();
      const match = entries.find((e) =>
        e.url === configModel || e.filename === configModel || e.filename === configBase);
      if (match) {
        resolvedConfigModel = match.url;
      } else {
        // Not in build-time manifest — resolve relative to BASE_URL (e.g. private deploy with swapped models)
        const isAbsoluteOrUrl = configModel.startsWith('http') || configModel.startsWith('/');
        resolvedConfigModel = isAbsoluteOrUrl
          ? configModel
          : `${import.meta.env.BASE_URL}${configModel.startsWith('models/') ? '' : 'models/'}${configModel}`;
      }
    }

    // Match saved model by URL or by filename (handles base path changes).
    // Only matches if the saved model is ACTUALLY available in this deploy — a user that
    // previously visited another deploy (or an older version of this one) gets fresh defaults
    // from settings.json instead of a 404 on a stale localStorage value.
    const savedEntry = savedModel
      ? entries.find((e) => e.url === savedModel || e.filename === savedModel.split('/').pop())
      : null;
    if (savedModel && !savedEntry) {
      debug('config', `Saved model "${savedModel}" not available in this deploy — falling back to settings.json defaultModel`);
      removeLocalStorage(LS_KEY_MODEL);
    }

    // ── `?model=` gets the same basename resolution as the others (plan-737) ──
    //
    // It was the one of the three that was passed through UNTOUCHED, which was
    // harmless only while the demo models sat at the deploy root: `?model=` had
    // been handed a real, working URL. Moving them into `demo-realvirtual/`
    // turned every shared link into a silent 404 — the value is a URL, so it
    // loads, and it loads nothing.
    //
    // Resolved by FILE NAME, the same key `savedEntry` above uses and the same
    // one `resolvePublishedAlias()` uses for `?scene=`: the path prefix is a
    // deployment detail that has now changed three times, the file name is what
    // people actually shared. So `/DemoRealvirtualWeb.glb`,
    // `models/DemoRealvirtualWeb.glb` and a bare `DemoRealvirtualWeb.glb` all
    // land on the entry this deploy really has.
    //
    // An unmatched `?model=` still opens. Foreign/unknown parser bytes enter a
    // transient workspace; only a digest-matched live grant can enable connections.
    let urlModelEntry: BundledModelEntry | null = null;
    if (!sceneRouted && urlModel) {
      try {
        const store = getProjectStore();
        const resolved = await (await loadBundledRouting()).openBundledModelLink({
          model: urlModel, entries, backend: store.getReadProvider(),
          currentProjectId: store.getProject()?.id ?? null,
          registry: store.getBundledRegistry(),
          openBundledProject: id => store.openBundledProject(id, openContext),
          openDocument: id => sceneStore.openDocument(id, { openContext }),
        });
        urlModelEntry = resolved.entry;
        if (resolved.opened) {
          hideLoadingOverlay();
          sceneRouted = true;
        }
      } catch (error) {
        if (!owns(openContext)) return;
        console.warn(`[main] Failed to open ?model=${urlModel}:`, error);
        await reportSceneOpenFailure(sceneStore, openContext, urlModel, error);
        sceneRouted = true;
        hideLoadingOverlay();
        showLoadingError(error instanceof Error ? error.message : String(error));
        sceneRouted = true;
      }
    }
    if (urlModel && urlModelEntry && urlModelEntry.url !== urlModel) {
      debug('config', `?model="${urlModel}" resolved by file name to ${urlModelEntry.url}`);
    }

    let modelToLoad = decideStartModel({
      urlModelEntryUrl: urlModelEntry?.url, urlModel, savedEntryUrl: savedEntry?.url, resolvedConfigModel,
    }).modelToLoad;

    // A top-level `?option=<id>` deep link (e.g. `?model=…&option=sew`) is folded
    // into the model URL so the selector, localStorage and currentModelUrl all carry
    // the variant. ModelOptionPlugin and the demo HMI also read it straight from the
    // page URL, so this is belt-and-suspenders for reload/selector consistency.
    const urlOption = params.get('option');
    if (modelToLoad && urlOption && !/[?&]option=/.test(modelToLoad)) {
      modelToLoad += (modelToLoad.includes('?') ? '&' : '?') + 'option=' + encodeURIComponent(urlOption);
    }

    // Defense-in-depth: if no `?scene=` param and a saved scene was active
    // last session (rv-scenes/active), resume it. This covers the path
    // where the user opened a saved scene from the panel — that flow now
    // also writes `?scene=`, but reload-after-save without URL refresh,
    // bookmarks predating the URL-write fix, or future code paths that
    // forget to update the URL still recover here.
    //
    // plan-640: skipped when a hosted start document applies — every visitor of
    // the bare hosted link sees the same start document, not whatever this
    // browser last had open. The kiosk is excluded from `hostedStartApplies`,
    // so its restore runs exactly as before.
    if (decideStartModel({ sceneRouted, hostedStartApplies }).resumeSavedScene) {
      try {
        const activeId = readActiveId();
        // plan-2677 F6: `?fresh=1` resumes no saved scene and no draft for this load.
        if (activeId && !projectResumeOnly && !isFreshLoad() && await guardHeavyRestore(activeId)) {
          await sceneStore.openScene(activeId, { openContext, intent: 'resume' });
          hideLoadingOverlay();
          sceneRouted = true;
        }
      } catch (e) {
        if (!owns(openContext)) return;
        console.warn('[main] Failed to resume active saved scene:', e);
        await reportSceneOpenFailure(sceneStore, openContext, 'the active document', e);
        sceneRouted = true;
      }
    }

    // ── Resume the document this project was left on (plan-703 §2.6.3, F15) ──
    //
    // The `(asset, mode)` pair per project id has been written on every open
    // since plan-703 and, until now, read in exactly ONE situation: the effect
    // that fires when the user opens a project BY HAND (`pendingResumeRef` in
    // ProjectsDashboardHost). A reload does not open the project, it RESTORES
    // it — so that effect stays disarmed and the boot fell through to
    // `settings.json`'s `defaultModel`, i.e. the demo model, however far away
    // the user had actually navigated.
    //
    // Since plan-716 Phase 3 a document DOES have an address — `openDocument`
    // writes `?doc=<id>` — so the URL now carries the common case and this block
    // is the second line of defence, not the only one: a reload with a cleared
    // address bar, a fresh tab, a crash before the first `replaceState`, or the
    // `updateUrl: false` boot. It stays because the URL is a statement about ONE
    // load, and the remembered pair is a statement about the SESSION.
    //
    // Precedence is `resolveResumeTarget`'s, not this file's, and this block
    // sits BELOW the URL routing and the active-scene pointer because both are
    // more specific statements about this particular load. Only the
    // `remembered` source is acted on here: `url` was routed above and
    // `defaultModel` is the fallback the block below already owns.
    if (!sceneRouted) {
      try {
        const project = getProjectStore().getProject();
        const projectId = project?.id;
        if (projectId) {
          const modeLocked = viewer.modes.lockedMode !== null;
          const { target, relocated: resumedMove } = await (await loadBundledRouting()).resolveBundledResumeTarget({
            search: window.location.search,
            remembered: readRememberedSession(projectId),
            // Inert on the unlocked path — this block acts on `remembered`
            // only, so a `projectActive` answer changes nothing here and falls
            // through to the legacy block exactly as a `defaultModel` answer
            // already did. It is passed because it is the kiosk's SECOND stage
            // (plan-721 §2.4), and the appliance boot below does act on it.
            projectActive: project?.activeSceneId ?? null,
            // plan-721 §2.4, and the same rule in ProjectsDashboardHost: the
            // PROJECT's own start document beats the global one. On the
            // appliance there IS no global one — its `project.json` is the
            // boot SSOT — and in every other delivered build the two hold the
            // same value, because `bareDefaultModel()` derives the global one
            // from the manifest.
            defaultModel: projectStartDocument(project) ?? (projectResumeOnly ? null : appConfig.defaultModel),
            // A kiosk ignores the URL and the remembered pair (decision 3): a
            // locked deployment must come up in its machine, not in whatever
            // somebody last looked at on that tablet.
            modeLocked,
            // A demo normally starts fresh; the wrapper preserves a remembered
            // document whose identity has moved to another bundled project.
            demoProject: project?.kind === 'demo',
          }, getProjectStore().getReadProvider(), getProjectStore().getBundledRegistry(), projectResumeOnly ? project : null);

          // ── The appliance boot (plan-721 §2.4, F1/F8) ─────────────────
          //
          // A kiosk pointed at a served project (`?projectUrl=`) opens the
          // document its manifest names — so unlike the unlocked path it acts
          // on `defaultModel`/`projectActive` too, and never reaches the
          // legacy `entries[0]` resolution below. That legacy block belongs to
          // the OTHER deployments and is deliberately not deleted; it simply
          // must be unreachable from here.
          //
          // Everything that can go wrong here used to be silent: a 404, a 500
          // and a corrupt project.json were swallowed identically by the
          // backend, which then answered with a synthetic demo manifest.
          // plan-735 removed that fallback and made the backend log which of
          // them happened — but a console line is not an answer on a panel with
          // no keyboard, so the verdict below still turns each cause into a
          // visible
          // card instead (F8).
          // ── The hosted boot (plan-759 F4c / D14) ──────────────────────
          //
          // A served project WITHOUT a kiosk lock is the customer's hosted
          // deploy: its root opens the project's start document
          // (`settings.start`, else the project's `settings.defaultModel` —
          // Thomas 2026-11-13, reverses D14) and the dashboard only without
          // both. `?doc=` routed above and never reaches this branch. The
          // kiosk branch below keeps its own start-document contract untouched.
          //
          // plan-640: the one opt-in exception — `hostedStart` (computed once
          // after hydration) lets the root open `settings.start.document`.
          const hostedBoot = resolveHostedBoot({
            servedProjectUrl: ctx.servedProjectUrl,
            modeLocked,
            hasDeployedManifest: ctx.servedProjectManifestOk,
            documentCount: documentsOf(project).length,
            hostedDeploy: appConfig.hostedDeploy === true,
            start: hostedStart ?? deepLinkStart,
            documents: documentsOf(project),
            servedFromQuery: ctx.servedFromQuery,
            defaultModel: projectStartDocument(project),
          });
          // plan-2018 (SOL 4): the deep-link autostart asks like the resume does
          // for heavy CAD; a refusal shows the dashboard, no further fallback.
          if (hostedBoot.kind === 'document' && hostedBoot.deepLink
              && !await guardHeavyRestore(hostedBoot.docId, hostedBoot.docName)) {
            hideLoadingOverlay();
            autoOpenProjectsDashboard();
            sceneRouted = true;
          } else
          if (sceneRouted) {
            // deep-link start refused above
          } else if (hostedBoot.kind === 'error') {
            console.error(`[main] Hosted boot failed (${hostedBoot.reason}): ${hostedBoot.detail}`);
            showLoadingError(`${hostedBoot.detail}\n\nChecked at ${new Date().toISOString()}.`);
            sceneRouted = true;
          } else if (hostedBoot.kind === 'document') {
            // The caller decides the mode (`hostedStartMode` in the mode-boot
            // chain), so the row's stored mode is neither applied nor persisted.
            try {
              await sceneStore.openDocument(hostedBoot.docId, { openContext: { ...openContext, failureReport: 'hosted-start' }, name: hostedBoot.docName, modeDecidedByCaller: true, intent: 'resume', startLayoutEditorExplicit: hostedBoot.mode === 'editor' });
              ctx.hostedStartMode = hostedBoot.mode;
              hideLoadingOverlay();
            } catch (e) {
              if (!owns(openContext)) return;
              const cause = e instanceof Error ? e.message : String(e);
              console.error(`[main] Hosted start document "${hostedBoot.docName}" failed to open:`, e);
              showLoadingError(
                `The start document "${hostedBoot.docName}" could not be opened: ${cause}\n\nChecked at ${new Date().toISOString()}.`,
              );
              reportProblem({
                id: `hosted-start-failed:${hostedBoot.docId}`,
                severity: 'error',
                code: 'hosted-start-failed',
                title: 'The hosted start document could not be opened',
                detail: `project.json settings.start.document → "${hostedBoot.docName}" (${hostedBoot.docId}): ${cause}`,
              });
            }
            // Routed either way: the error card IS the answer — the legacy
            // model fallback below must never show a different machine.
            sceneRouted = true;
          } else if (hostedBoot.kind === 'dashboard') {
            if (hostedBoot.warning) {
              console.warn(`[main] ${hostedBoot.warning}`);
              const dl = hostedBoot.deepLink === true;
              reportProblem({
                id: dl ? 'projecturl-start-unresolved' : 'hosted-start-unresolved',
                severity: 'warning',
                code: dl ? 'projecturl-start-unresolved' : 'hosted-start-unresolved',
                title: dl ? 'The project start document was not found' : 'The hosted start document was not found',
                detail: `Project "${project?.name ?? projectId}": ${hostedBoot.warning}`,
              });
            }
            hideLoadingOverlay();
            autoOpenProjectsDashboard();
            sceneRouted = true;
          } else if (modeLocked && ctx.servedProjectUrl) {
            const documents = documentsOf(project);
            const doc = findStartDocument(documents, target.asset) ?? undefined;
            const verdict = diagnoseKioskBoot({
              projectUrl: ctx.servedProjectUrl,
              hasDeployedManifest: ctx.servedProjectManifestOk,
              documentCount: documents.length,
              resolvedAsset: target.asset,
              assetExists: !!doc,
            });
            if (!verdict.ok) {
              console.error(`[main] Appliance boot failed (${verdict.reason}): ${verdict.detail}`);
              showLoadingError(
                `${verdict.detail}\n\nChecked at ${new Date().toISOString()}.`,
              );
              // Routed on purpose, though nothing loaded: the card IS the
              // answer, and falling through to the legacy block would replace
              // it with a catalogue model — a wrong machine shown as if it
              // were the right one.
              sceneRouted = true;
            } else if (doc) {
              await sceneStore.openDocument(doc.id, { openContext, name: doc.name, intent: 'resume' });
              hideLoadingOverlay();
              sceneRouted = true;
            }
          } else if (target.source === 'remembered' && target.asset) {
            // Addressed by path or by id: a stored pair may hold either, and
            // refusing one of the two would make the rule depend on which
            // spelling happened to be written. `findStartDocument` is that rule
            // (plan-726 F12), shared with the kiosk branch above, the
            // `defaultModel` branch below and the dashboard's resume effect.
            const store = getProjectStore();
            const moved = resumedMove;
            if (moved && !await store.openBundledProject(moved.projectId, openContext)) {
              throw new Error('The resumed document project could not be opened.');
            }
            const resumeProject = store.getProject();
            const doc = findStartDocument(resumeProject, moved?.documentId ?? target.asset);
            if (!doc) {
              // Renamed, deleted or from another project's manifest. Drop the
              // hint rather than re-resolving a dead path on every reload.
              forgetRememberedSession(projectId);
            } else if (!await guardHeavyRestore(doc.id, doc.name)) {
              // The same heavy-CAD escape hatch the other two restore paths use,
              // and for the same reason: an auto-restore must not be the thing
              // that makes a phone run out of memory on every visit. Declining
              // also forgets the pair — otherwise the dialog would come back on
              // every single reload, which is the opposite of an escape hatch.
              forgetRememberedSession(projectId);
            } else {
              // plan-513 F9 — the mode this document was last USED in, read
              // BEFORE the open: the remembered pair's mode is written once, on
              // open, and never follows a later switch (`rememberSession`), so
              // on its own it restores the mode the document was OPENED in. The
              // open is told the mode is decided here, so the row's declared
              // mode is not applied twice; the mode boot below activates it,
              // and `?mode=` / a published boot mode still come first there.
              const { readDocumentMode } = await import('../core/project/rv-document-mode-store');
              const { resumeModeOf } = await import('../core/project/rv-document-mode');
              const resumeBackend = getProjectStore().getBackend()?.kind ?? null;
              const lastMode = resumeBackend
                ? await readDocumentMode(resumeBackend, resumeProject?.id ?? projectId, doc.id)
                : null;
              // THE open verb (plan-716 §2.5), for both sections — a scene and a
              // model are the same thing since plan-413, and `openDocument` is
              // where that stopped being a claim. It also supplies the two
              // things this block used to hand-roll: `?doc=<id>` in the address
              // bar, so the NEXT reload does not need the remembered pair at
              // all, and the cross-mode document identity the asset editor reads
              // to decide what to bind to when the restored mode takes over.
              await sceneStore.openDocument(doc.id, { openContext, name: doc.name, modeDecidedByCaller: true, intent: 'resume' });
              hideLoadingOverlay();
              sceneRouted = true;
              ctx.resumeBootMode = resumeModeOf({
                lastMode,
                declaredMode: typeof doc.mode === 'string' ? doc.mode : null,
                isDemo: resumeProject?.kind === 'demo',
                has: (m) => viewer.modes.has(m),
                sessionMode: target.mode,
              });
            }
          } else if (projectResumeOnly && target.source === 'projectActive' && target.asset) {
            const doc = findStartDocument(project, target.asset);
            if (doc && await guardHeavyRestore(doc.id, doc.name)) {
              assertOwns(openContext);
              await sceneStore.openDocument(doc.id, { openContext, name: doc.name, intent: 'resume' });
              assertOwns(openContext);
              hideLoadingOverlay();
              sceneRouted = true;
            }
          } else if (target.source === 'defaultModel' && target.asset) {
            // ── The project's start document (plan-726 F2) ────────────────
            //
            // The gap this closes: `resolveResumeTarget()` has been answering
            // `source: 'defaultModel'` on the unlocked boot all along, and this
            // block simply dropped that answer on the floor. The boot then fell
            // through to the legacy catalogue resolution below, which re-derives
            // the same GLB from `settings.json` and opens it as a bare BUILT-IN
            // — so the visitor got the model but never the project it belongs
            // to, and `?doc=` was never written.
            //
            // It lives HERE, in the half that has `project`, and not in the
            // legacy block below: down there `project` is out of scope, the
            // resolution is URL-shaped rather than document-shaped, and putting
            // it there would reproduce exactly the bug this branch removes.
            //
            // On a project-only boot the wrapper has replaced `defaultModel`
            // with a manifest row resolved from `settings.start.document`, then
            // `settings.defaultModel`. The global `settings.json` default cannot
            // contribute a document here. Other routes, including the appliance,
            // retain the merged input supplied by the existing argument above.
            //
            // A miss is deliberately NOT an error: a project-only boot reaches
            // the dashboard gate below, never the legacy catalogue fallback.
            // Other routes retain that legacy fallback for a string that names
            // a deploy model outside `documents[]` (every build before this plan).
            const doc = findStartDocument(project, target.asset);
            if (doc && await guardHeavyRestore(doc.id, doc.name)) {
              // `openDocument`, not `openBuiltin`: it is what makes the demo a
              // PROJECT rather than a GLB with a project-shaped wrapper — the
              // `?doc=<id>` address, the document identity the asset editor
              // binds to, and the resume pair for the next reload all come from
              // this one verb. The `model-loaded` event (and with it the
              // `model_view` GA funnel) is raised by the viewer's own load,
              // which both verbs go through, so the funnel is unchanged.
              await sceneStore.openDocument(doc.id, { openContext, name: doc.name, intent: 'resume' });
              hideLoadingOverlay();
              sceneRouted = true;
            }
          }
        }
      } catch (e) {
        if (!owns(openContext)) return;
        console.warn('[main] Failed to resume the last document:', e);
        await reportSceneOpenFailure(sceneStore, openContext, 'the last document', e);
        sceneRouted = true;
      }
    }

    if (!sceneRouted && projectResumeOnly) {
      assertOwns(openContext);
      hideLoadingOverlay();
      autoOpenProjectsDashboard();
      sceneRouted = true;
    }
    if (sceneRouted) {
      // ?scene=… or active id already loaded — skip legacy model resolution.
    } else {
      // Default-model boot. Route through sceneStore.openModelUrl(...) so the
      // per-base draft (rv-scenes/draft/<base>) is consulted on every reload —
      // not just for explicit `?scene=builtin:` URLs. This restores
      // property-inspector edits (setField ops) which the legacy loadModel()
      // path discards via markGlbActive's empty-baseline workspace.
      const finalUrl = decideStartModel({ modelToLoad, firstModelUrl: entries[0]?.url }).finalUrl;
      bootFirstModelOnly = !modelToLoad;
      if (finalUrl) {
        const matched = entries.find(e => e.url === finalUrl);
        const label = matched
          ? matched.filename.replace(/\.glb$/i, '')
          : (finalUrl.split('/').pop() ?? finalUrl).split('?')[0].replace(/\.glb$/i, '');
        try {
          // updateUrl:false — the visitor arrived without an explicit scene
          // route, so the address bar stays exactly as typed. A bare `/` must
          // NOT be rewritten to `?scene=builtin:<default>.glb` (project-based
          // routing: `/` is the canonical entry). Reload re-resolves the same
          // default via localStorage/settings.json anyway.
          await sceneStore.openModelUrl(finalUrl, label, { openContext, intent: urlModel ? 'explicit' : 'resume' });
          hideLoadingOverlay();
        } catch (e) {
          if (!owns(openContext)) return;
          // Preserve the workspace failure/rollback path for foreign sources.
          console.warn('[main] Model URL could not be opened:', e);
          const { reportOpenFailure } = await import('../core/hmi/open-failure-report');
          reportOpenFailure(openContext, { kind: 'document', name: label, reason: e });
          showLoadingError(e instanceof Error ? e.message : String(e));
        }
      } else {
        // ── Nothing resolved, and it is no longer silent (plan-735 F7/3d) ──
        //
        // This branch used to hide the overlay and stop. That was defensible
        // while `readManifest()` could not fail: the deploy always had a
        // project and reaching here meant the visitor had simply not asked for
        // anything. Since plan-735 it is reachable for four reasons that are
        // all deploy FAULTS, and all of them looked identical — a blank
        // viewport with a working UI:
        //
        //  1. no `project.json` at the deploy root (404 / CORS / `file://`);
        //  2. a `project.json` that is not a valid v2 manifest;
        //  3. a valid manifest with `documents: []`;
        //  4. a manifest whose every row was `devOnly` and got pruned.
        //
        // The distinction the visitor needs is not WHICH of the four, but that
        // it is the deploy and not their click. The console line carries the
        // detail; the card carries the sentence. `hasDeployedManifest()` is
        // what separates "no project served" from "project served but empty",
        // the same split `diagnoseKioskBoot()` makes for the appliance (F8) —
        // this is that guarantee generalised off the `?projectUrl=` path.
        const project = getProjectStore().getProject();
        const documentCount = documentsOf(project).length;
        // The ROOT backend, not the demo one (plan-737 §2.4 consumer 3). The
        // sentence below is about the deploy ROOT, and since the demo moved
        // into `demo-realvirtual/` the demo probe answers true on virtually
        // every channel — asking it here would have made the "serves no
        // project.json" branch unreachable and left case 1 of the four above
        // permanently misreported as case 3.
        const served = getProjectStore().getRootBackend().hasDeployedManifest();
        const detail = !served
          ? 'This deploy root serves no project.json, so there is nothing to open. '
            + 'The file may be missing, blocked by CORS, or unreachable from this origin.'
          : documentCount === 0
            ? 'The project served by this deploy root declares no documents.'
            : 'The project served by this deploy root declares no document that this build can open.';
        console.error(`[main] Nothing to open (documents: ${documentCount}, manifest served: ${served}): ${detail}`);
        showLoadingError(detail);
      }
    }
  }

  // Workspace mode boot (plan-198). Precedence: ?mode= URL param (if a
  // registered mode) > the hosted start document's mode (plan-640) > opened
  // published example's catalogue mode > the resumed
  // project session's mode > persisted localStorage > 'hmi'. Applied AFTER the
  // model/scene has loaded so mode plugins
  // (e.g. Planner) see live model state in their onModeActivate hook. The legacy
  // ?mode=planner empty-scene routing above is unchanged; entering Planner mode
  // now runs through the mode system.
  if (!owns(openContext)) return;
  if (!connectEmbedEnabled && !ctx.projectLinkError) {
    const urlMode = shareBootParams.get('mode') ?? (isPlannerEntry() ? 'planner' : null);
    // plan-652: resolve the target FIRST (same precedence as always; the resumed
    // session's mode sits above `restore()` because that answer is global and the
    // pair is per project, but below the three statements about THIS load), then
    // wait here — the one existing await point of the boot — for the target
    // mode's on-demand feature (the Editor). Consent, splash and HMI mount are
    // untouched; the loading overlay is still up while this waits.
    const bootTarget = resolveBootMode({
      locked: viewer.modes.lockedMode,
      url: urlMode,
      hostedStart: ctx.hostedStartMode,
      published: ctx.publishedBootMode,
      resume: ctx.resumeBootMode,
    }, viewer.modes);
    const applyBootMode = async () => {
      if (bootTarget.mode === 'editor' && needsTermsForAction()) {
        // A refused terms dialog keeps the fallback mode entered below (never no mode).
        if (!await requireTermsForAction('Open the editor')) return;
        if (!shareBootParams.get('scene') && shareBootParams.get('doc') === 'new') await prepareNewEditorDocument?.();
      }
      viewer.startLayoutEditorExplicit = bootTarget.mode === 'editor' && !['restore', 'resume'].includes(bootTarget.source);
      // Release fix 6.11.0: the loading overlay covers the feature wait (no bar-less
      // second before the HMI mounts), and the workspace never stays without a mode.
      const { enterBootMode, enterFallbackMode, loadBootModeFeature } = await import('./boot-mode-apply');
      if (bootTarget.mode !== 'editor' && !owns(openContext)) return;
      const bootModeHost: BootModeHost = { modes: viewer.modes, features: viewer.features };
      const bootFeatureFailed = !await loadBootModeFeature(bootModeHost, bootTarget.mode);
      if (bootTarget.mode !== 'editor' && !owns(openContext)) return;
      if (bootFeatureFailed) {
        if (viewer.modes.lockedMode === null) {
          // There is no "old mode" at boot: enter the fallback (persisted, so a
          // reload does not run into the same failure).
          await enterFallbackMode(bootModeHost);
          if (bootTarget.mode !== 'editor' && !owns(openContext)) return;
        } else {
          // A kiosk lock stays a lock: enter the locked mode as soon as a retry
          // of the Problems entry has loaded its feature.
          const lockedTarget = viewer.modes.lockedMode;
          const off = viewer.features.subscribe(() => {
            if (!viewer.features.isModeReady(lockedTarget)) return;
            off();
            if (bootTarget.mode !== 'editor' && !owns(openContext)) return;
            viewer.modes.setMode(lockedTarget, { entryAdmission: false });
          });
        }
      } else {
        enterBootMode(bootModeHost, bootTarget.mode, !['restore', 'resume', 'locked'].includes(bootTarget.source));
      }
      // `?doc=new&mode=editor` means "I want to build something": the empty
      // document is on screen, so put the CAD import dialog up right away
      // instead of leaving an empty stage and an unlabelled cube button.
      // Order (plan-652): ensureForMode → setMode → import dialog.
      if (urlMode === 'editor' && viewer.modes.has(urlMode) && !bootFeatureFailed) {
        await openNewEditorImport(shareBootParams, () => commandRegistry.execute('import.open', {}, { origin: 'ui', viewer }));
      }
    };
    if (bootTarget.mode === 'editor' && needsTermsForAction()) {
      // Do not hold the model load or HMI mount while the visitor decides - but do
      // not leave the workspace without a mode meanwhile (and after a refusal):
      // the fallback mode is active until the Editor is entered.
      await (await import('./boot-mode-apply')).enterFallbackMode({ modes: viewer.modes, features: viewer.features });
      void viewer.whenSceneReady().then(applyBootMode)
        .catch(error => console.error('[main] Editor arrival failed', error));
    } else await applyBootMode();
  }

  // What the boot puts on screen, for the Projects dashboard's startup gate
  // (plan-2578 fix 10, Thomas 2026-12-01: "never in front of a restored
  // model"). One rule: `pending` until every boot operation the routing does
  // not wait for has settled — the Firebase demo load AND the deferred CONNECT
  // project restore, both when both run (Codex round 3, finding 1) — then
  // `finalBootDocumentOutcome` over the viewer as they left it.
  const routedRoot = viewer.currentModelRoot;
  const bootOperations: Promise<BootOperationEnd>[] = [];
  const connectRestorePending = getProjectStore().hasPendingConnectRestore === true;
  if (deferredBootLoad) bootOperations.push(deferredBootLoad.then(end => bootLoadGateEnd(end, connectRestorePending)));
  if (connectRestorePending) bootOperations.push(awaitConnectRestoreOperation());
  void publishBootOutcomeWhenAllSettled(bootOperations, () => ({
    modelOnScreen: !!viewer.currentModelRoot,
    // The catalogue's first model counts as empty only while it is still the one on screen.
    firstModelOnly: bootFirstModelOnly && viewer.currentModelRoot === routedRoot,
  }));

  // --- Initialize HMI React Overlay ---
  flushSync(() => initHMI(viewer));
  if (!__RV_EMBED__ && params.has('connect')) {
    void applyConnectRegisterArrival(viewer, params)
      .catch(error => console.warn('[entry] CONNECT registration arrival failed', error));
  }
  const hash = window.location.hash;
  const arrival = /[#&]cam=/.test(hash)
    ? import('./rv-viewer-cam-fragment').then(({ applyCameraFragmentAfterArrival }) =>
      applyCameraFragmentAfterArrival(viewer, hash, () => applyEntryArrival(viewer, params)))
    : applyEntryArrival(viewer, params);
  void arrival.catch(error => console.warn('[entry] Arrival failed', error));

}

/**
 * plan-2394 M4: a project folder CONNECT manages that was open last session is restored AFTER the
 * boot, never awaited by it. The boot resolves the fallback project exactly as for a lapsed browser
 * grant; once its start model is ready, the on-demand CONNECT module reopens the link through
 * `restoreLastProject` (see connect-boot-restore.ts for what the user sees). A boot without such a
 * target does nothing here.
 *
 * plan-2578 fix 10: the boot's Projects gate counts this restore as one of its operations
 * ({@link awaitConnectRestoreOperation}); every way out of it settles that operation — no restore
 * at all, a finished one and a thrown one.
 */
export function scheduleConnectProjectRestore(ctx: BootContext): void {
  const store = getProjectStore();
  const folderId = store.takePendingConnectRestore();
  if (!folderId || __RV_EMBED__) {
    settleConnectRestoreOperation(null);
    return;
  }
  // Captured now: any project open after this point (the user's) abandons the restore.
  const generation = store.projectOpenGeneration, scheduledId = currentOpenIntent()?.id ?? 0;
  let openContext: DocumentOpenContext | undefined;
  const restore = import('../core/project/connect/connect-boot-restore')
    // B2 (stability test 2026-12-09): a project with nothing to open shows its dashboard through
    // the boot's own gate (recording mode, guided entry, boot settled), not an empty scene.
    .then(m => m.restoreConnectProjectAfterBoot(ctx.viewer, folderId, generation, {
      showDashboard: autoOpenProjectsDashboard, scheduledId, onSwitch: context => { openContext = context; },
    }));
  void restore.catch(async e => {
    if (!openContext) return;
    const { reportOpenFailure } = await import('../core/hmi/open-failure-report');
    reportOpenFailure(openContext, { kind: 'project', name: typeof folderId === 'string' ? folderId : folderId.projectId, reason: e });
  });
  settleConnectRestoreOperation(restore);
}

/** The boot operation standing for the deferred CONNECT restore; {@link settleConnectRestoreOperation} settles it. */
export function awaitConnectRestoreOperation(): Promise<BootOperationEnd> {
  return new Promise(resolve => { settleConnectRestore = resolve; });
}

/**
 * Settle the CONNECT restore operation once the restore settled (`null`: nothing restores after
 * all). A rejected restore is `settled`: the viewer it left decides, like any other end. A no-op
 * when the boot did not wait for a restore. Split out of {@link scheduleConnectProjectRestore} so
 * it is testable without a boot.
 */
export function settleConnectRestoreOperation(restore: Promise<ConnectBootRestoreResult> | null): void {
  const settle = settleConnectRestore;
  settleConnectRestore = null;
  if (!settle) return;
  if (!restore) { settle('settled'); return; }
  void restore.then(connectRestoreEnd, () => 'settled' as const).then(settle);
}

/** The explicit new-editor route chooses whether CAD import opens after mode admission. */
export async function openNewEditorImport(params: URLSearchParams, request: () => unknown): Promise<void> {
  if (params.get('scene') || params.get('doc') !== 'new' || params.get('import') === '0') return;
  await request();
}
