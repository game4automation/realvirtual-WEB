// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { BootContext } from './boot-context';
import type { DocumentOpenContext } from '../core/engine/rv-document-open';
import { whenInteractionReleased } from '../core/hmi/usage-gate';
import type { RVViewer } from '../core/rv-viewer';
import { LoadAbortedError } from '../core/engine/rv-scene-loader';
import type { RVExtrasOverlay } from '../core/engine/rv-extras-overlay-store';
import { logInfo } from '../core/engine/rv-debug';
import { decryptServedBytes, decryptingStatusFor } from '../core/persistence/rv-served-bytes';
import { writeLocalStorage } from '../core/hmi/rv-storage-keys';
import { modelFetchUrl, modelFileName } from '../core/rv-model-catalog';
import { RVModelUpdateCoordinator, installModelUpdateCoordinator } from '../core/rv-model-update-coordinator';
import { captureViewState, restoreViewState } from '../core/rv-view-state';
import { showInstruction, hideInstruction } from '../core/hmi/instruction-store';
import { getProjectStore } from '../core/project/project-store';
import { projectLoadTrustIntent } from '../core/project/rv-project-open';
import { getLibraryStore } from '../core/library/library-store-singleton';
import { installProjectLibraryProvider } from '../core/library/project-library-provider';
import { installGlobalLibraryProvider } from '../core/library/global-library-provider';
import { libraryRefsSignature, readProjectLibraries } from '../core/library/project-libraries';
import { withBundledCatalogAsLibraryProject } from '../core/library/library-origin';
import { createAppLibraryProjectLoader } from '../core/library/library-project-backends';
import { getLibraryProjectLoader, setLibraryProjectLoader } from '../core/library/library-project-loader';
import { installLibraryProjectsProvider } from '../core/library/library-projects-provider';
import { subscribeOnlineLibraryAppWide } from '../core/library/library-online-app-wide';
import { completeConnectEmbedDemoLoad, failConnectEmbedDemoLoad, getConnectEmbedSnapshot } from '../plugins/connect-embed/connect-embed-store';
import { setSharedBookmarkHost } from '../core/share/share-plugin';
import { resolveShareBootTarget } from '../core/share/rv-share-target';
import { effectiveShareBootParams } from '../core/share/rv-share-viewer-lock';
import { shareTierPolicy } from '../core/share/rv-share-policy';
import { getViewBootRequest } from '../core/rv-view-boot';
import { installShareIdResolver } from '../core/share/rv-share-upload';
import { ensureDesRunCommandsRegistered } from '../core/hmi/des-run-commands';
import { ensureDesPlcCommandsRegistered } from '../core/hmi/des-plc-commands';

// main.ts imports this module eagerly: register before command-palette/MCP queries,
// independently of DES workspace activation or loading the first model.
ensureDesRunCommandsRegistered();
ensureDesPlcCommandsRegistered();

export async function bootLoadModel(ctx: BootContext) {
  const { entries, connectEmbedEnabled, viewer, sceneStore, publishCatalog } = ctx;
  const { showModelLoadIndicator, downloadGlb, setLoadingRetrying, setLoadingStep, DOWNLOAD_SHARE, READ_STEP, setLoadingPreparing, LS_KEY_MODEL, hideLoadingOverlay, showLoadingError, loadingRetryBtn, loadingReloadBtn, params } = ctx.runtime;
  // Only an actual download has a request URL. Caller-supplied bytes already
  // went through their own boundary (a project, draft or file read).
  async function readModelBytes(url: string, supplied?: ArrayBuffer): Promise<ArrayBuffer> {
    let data = supplied ?? await downloadGlb(url, {
      attempts: 3,
      timeoutMs: 90_000,
      onRetry: setLoadingRetrying,
    });
    const decryptingLabel = decryptingStatusFor(data);
    if (decryptingLabel) {
      setLoadingStep(DOWNLOAD_SHARE, READ_STEP, decryptingLabel);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    data = await decryptServedBytes(data, url);
    return data;
  }

  async function loadModel(
    url: string,
    options?: {
      preserveDocumentOpen?: boolean;
      openContext?: DocumentOpenContext;
      overlay?: RVExtrasOverlay; identityUrl?: string; data?: ArrayBuffer;
      /** The scene carries edits (forwarded to `viewer.loadModel`; script trust input). */
      editedScene?: boolean;
      /** plan-769 Phase 7 — forwarded to `viewer.loadModel` (see there). */
      baselinePlacements?: NonNullable<Parameters<RVViewer['loadModel']>[1]>['baselinePlacements'];
      /** plan-2330 Phase 3a-fix-2 - forwarded to `viewer.loadModel` (see there). */
      sceneSettings?: NonNullable<Parameters<RVViewer['loadModel']>[1]>['sceneSettings'];
    },
  ) {
    const openContext = options?.openContext ?? {
      openId: options?.preserveDocumentOpen ? viewer.documentOpenId : viewer.beginDocumentOpen(),
      completeOnLoad: !options?.preserveDocumentOpen,
    };
    options = { ...options, openContext };
    const superseded = () => openContext.openId !== viewer.documentOpenId;
    // `url` is where the bytes come from; `identityUrl` (set by loadScene when a
    // workspace resumed from a stored body) is which model they ARE. They differ
    // only on that path, where `url` is a `blob:` with a random UUID. Deriving
    // identity from it put that UUID in the loading overlay, in LS_KEY_MODEL and
    // — the visible damage — into the model-plugin lookup, so a drafted demo
    // scene reloaded without a single one of its HMI plugins.
    const identityUrl = options?.identityUrl ?? url;
    const matchedEntry = entries.find((entry) => entry.url === identityUrl);
    const modelIdentity = matchedEntry?.filename ?? identityUrl;
    const modelName = matchedEntry?.filename.replace(/\.glb$/i, '')
      ?? (identityUrl.split('/').pop() ?? identityUrl).split('?')[0].replace(/\.glb$/i, '');
    ctx.lastLoadRequest = { url, options };
    // plan-2535 F4: what the PREVIOUS model needed from the app-wide online
    // library is not this model's demand; its own references ask again.
    getLibraryProjectLoader()?.resetModelDemand();
    if (!connectEmbedEnabled) {
      await showModelLoadIndicator(modelName);
    }

    try {
      const loadStart = performance.now();

      // Download into a single buffer with progress, timeout and retries (see
      // downloadGlb). The bytes are handed to the parser directly — no blob URL,
      // no double-buffering. 90 s timeout suits large GLBs on slow mobile links.
      // `modelFetchUrl` appends `?v=<revision>` when a publish has been announced
      // for this model, and returns the URL untouched otherwise. Only the DOWNLOAD
      // sees that variant: a publish overwrites the same URL, so without it the
      // browser answers from cache and the user keeps seeing the previous geometry
      // — while `url` itself stays the model's identity everywhere else (the
      // catalogue key, the localStorage entry and the scene-draft key are all this
      // one string, and a `?v=` in it would match none of them again).
      // Bytes handed in by the caller skip the download entirely (plan-709
      // §2.5): a project asset resolved straight out of the backend has nothing
      // to fetch, and its `rvproject:` name is not a fetchable URL at all.
      const data = await readModelBytes(options?.data ? '' : modelFetchUrl(url), options?.data);
      if (superseded()) throw new LoadAbortedError(url);

      const sizeMB = (data.byteLength / (1024 * 1024)).toFixed(1) + ' MB';

      viewer.pendingModelUrl = identityUrl;

      // Download done — the parse + scene build below is the long pole with no
      // byte progress. Show the preparing state.
      if (!connectEmbedEnabled) setLoadingPreparing();

      const result = await viewer.loadModel(url, { ...options, trust: projectLoadTrustIntent(), data, modelName: modelIdentity, identityUrl });

      // Keep the original URL (model selector matches against it).
      viewer.currentModelUrl = identityUrl;

      // Mark GLB scene active in the scene store (for the Scene window).
      // We re-derive the label so saved-from-localStorage entries stay
      // consistent with the discovered manifest.
      const label = matchedEntry ? matchedEntry.filename.replace(/\.glb$/i, '') : modelName;
      // markGlbActive synthesizes a fresh draft RvScene on the new base —
      // viewer.currentScene is updated via that call.
      if (!connectEmbedEnabled) {
        const transient = result.byteOrigin?.originClass === 'foreign-or-unknown';
        if (!transient) writeLocalStorage(LS_KEY_MODEL, identityUrl);
        sceneStore.markGlbActive(identityUrl, label, { transient });
      }

      const loadTime = ((performance.now() - loadStart) / 1000).toFixed(1) + 's';
      viewer.lastLoadInfo = { glbSize: sizeMB, loadTime };
      logInfo(`Model loaded: ${sizeMB}, ${loadTime}, ${result.drives.length} drives`);
      ctx.runtime.splashLoadDone = true;
      hideLoadingOverlay();
      if (getConnectEmbedSnapshot().state === 'loading') completeConnectEmbedDemoLoad();
      return { ok: true } as const;
    } catch (e) {
      // A SUPERSEDED load is not a failure (plan-442). Picking a second model
      // while the first is still parsing rejects the first with
      // `LoadAbortedError` — the newer load owns the scene and its own overlay,
      // so reporting this one would put an error over a perfectly good model.
      if (e instanceof LoadAbortedError) return { ok: false, error: 'superseded' } as const;
      // Surface the failure instead of leaving a silent empty scene. On mobile the
      // console is invisible, so without this the user just sees a blank viewer.
      console.error(`[main] Failed to load model: ${url}`, e);
      const reason = e instanceof Error ? e.message : String(e);
      if (connectEmbedEnabled) {
        hideLoadingOverlay();
        failConnectEmbedDemoLoad(reason);
      } else {
        showLoadingError(`${reason}\n${url}`);
      }
      return { ok: false, error: reason } as const;
    }
  }

  // Expose loadModel with progress overlay so Settings > Model can use it
  viewer.loadModelWithProgress = loadModel;

  // ── Published models (plan-365) ───────────────────────────────────────
  // One coordinator for the whole page. The WebSocket clients — the one in the
  // InterfaceManager, the per-model one inside ConnectPlugin, and ctrlX, which
  // inherits the handler — only report that a model was published; what that
  // means is decided here, once.

  const MODEL_UPDATE_HINT_ID = 'rv-model-updated';

  /**
   * Whether anything unsaved would be lost by reloading the model (F5).
   *
   * Delegates rather than deciding: this used to ask the scene store and the
   * asset editor's single document, which quietly under-reported once a
   * document STACK could be three frames deep with two of them dirty (and never
   * saw a queued folder write at all). `ProjectStore.hasUnsavedWork()` is the
   * one aggregation of those terms; a second, thinner copy of the same question
   * is how the two answers drift apart.
   */
  function hasUnsavedWork(): boolean {
    return getProjectStore().hasUnsavedWork();
  }

  /**
   * Reload the open model's geometry in place.
   *
   * Which route depends on the workspace: a scene carries overlay edits, planner
   * placements and op-created nodes that a bare `loadModel()` would drop on the
   * floor, so a scene-backed workspace is re-applied as a scene. The view is
   * captured before and restored after either way — both routes re-fit the camera
   * to the freshly loaded bounds, which is right when opening something and wrong
   * when the same model just got new bytes.
   */
  async function reloadPublishedModel(): Promise<void> {
    const view = captureViewState(viewer);
    const scene = sceneStore.getSnapshot().draft ?? viewer.currentScene;
    const url = viewer.currentModelUrl;
    try {
      if (scene && scene.base.kind === 'builtin') {
        await viewer.loadScene(scene);
      } else if (url) {
        await loadModel(url);
      }
    } finally {
      restoreViewState(viewer, view);
      hideInstruction(MODEL_UPDATE_HINT_ID);
    }
  }

  installModelUpdateCoordinator(new RVModelUpdateCoordinator({
    baseUrl: import.meta.env.BASE_URL,
    getCatalog: () => viewer.availableModels,
    setCatalog: (merged) => {
      // Feed `entries` rather than the expanded list: it is what `loadModel` and
      // the boot-time model resolution match against, and `publishCatalog()`
      // re-runs the supplier-variant expansion from it.
      for (const entry of merged) {
        const filename = modelFileName(entry.url);
        if (!entries.some((e) => e.filename.toLowerCase() === filename.toLowerCase())) {
          entries.push({ filename, url: entry.url });
        }
      }
      publishCatalog();
    },
    getCurrentModelUrl: () => viewer.currentModelUrl,
    hasUnsavedChanges: hasUnsavedWork,
    reloadCurrentModel: reloadPublishedModel,
    showReloadHint: (hint) => {
      // Not a `window.confirm` (repo convention) and not auto-dismissed: a hint
      // that disappears on its own is a hint the user can miss, and the choice it
      // offers — discard the edits or keep them — is theirs to make in their time.
      showInstruction({
        id: MODEL_UPDATE_HINT_ID,
        text: `"${hint.label}" was updated on the server. Reloading it discards your unsaved changes.`,
        anchor: { kind: 'edge', edge: 'top' },
        style: 'warning',
        source: 'model-update',
        dismissible: false,
        actions: [
          {
            label: 'Reload and discard changes',
            variant: 'primary',
            onClick: () => { hideInstruction(MODEL_UPDATE_HINT_ID); hint.onReload(); },
          },
          {
            label: 'Keep my changes',
            onClick: () => { hideInstruction(MODEL_UPDATE_HINT_ID); hint.onKeep(); },
          },
        ],
      });
    },
  }));

  // The Scene panel keeps its own copy of the catalogue, so it has to be told.
  // The login gate's picker rides on the catalogue signal inside setAvailableModels.
  viewer.on('models-changed', () => sceneStore.refreshGlbList());

  // --- Error overlay actions ---
  // Retry re-runs the last requested load; Reload is the hard fallback (also the
  // recovery path for a lost WebGL context, which cannot be re-initialised in place).
  loadingRetryBtn.onclick = () => {
    if (__RV_TERMS_GATE__ === 'demo') window.location.reload();
    else if (ctx.lastLoadRequest) loadModel(ctx.lastLoadRequest.url, ctx.lastLoadRequest.options);
  };
  loadingReloadBtn.onclick = () => window.location.reload();

  // A lost WebGL context (mobile GPU memory pressure, long-backgrounded tab)
  // leaves a permanently blank canvas. Surface it with a reload prompt.
  viewer.on('renderer-context-lost', () => {
    showLoadingError('The 3D graphics context was lost (often low memory on mobile). Reload to recover.');
  });

  // Preferred workspace mode declared by the opened document's MANIFEST ROW
  // (`mode`) — applied in the mode-boot block below (unless ?mode= overrides it).
  // Lets a bare legacy `?scene=published:<name>` reload/share restore the right
  // mode (e.g. planner) without relying on the URL carrying ?mode= or on
  // localStorage persistence. Read from `documents[]` since plan-731; it used to
  // come from the `scenes/index.json` catalogue that plan abolished.
  ctx.publishedBootMode = null;

  // The mode the hosted start document asks for (plan-640, `project.json` →
  // `settings.start.mode`). Set only when the hosted branch below opened that
  // document; applied in the mode-boot chain after `?mode=`, before
  // `publishedBootMode`.
  ctx.hostedStartMode = null;

  // The mode half of the resumed session (plan-703 decision 24) — set by the
  // resume block below and applied in the same mode-boot chain. The mode
  // follows the SESSION, and the session is per project, so this beats the
  // globally persisted `modes.restore()` answer: reopening project A must not
  // land in the mode project B was last edited in.
  ctx.resumeBootMode = null;

  // The active project is a library source, on every boot path (plan-372 §2.6.4).
  //
  // Installed HERE — before the branch below and before any `await` — rather
  // than inside the project-restore block it used to live in. Two failures
  // followed from that placement: a throw anywhere in the restore skipped the
  // installation entirely and left the Assets tab permanently empty for the
  // session, and the CONNECT-embed / Firebase-demo branches never reached it at
  // all. The provider subscribes to the store and refreshes itself on every
  // project switch, so installing it early costs nothing and needs no project.
  installProjectLibraryProvider(getProjectStore());

  // The global catalogs (URL / GitHub / local folder / bundled) are library
  // sources too (plan-702 Phase 0). Without this bridge they live only in
  // `LibraryStore` and never reach the registry, which is what left the
  // Assets tab able to show the project's own library and nothing else.
  installGlobalLibraryProvider(getLibraryStore());

  // Library PROJECTS (plan-778): every project the open project names by id in
  // `libraries[]` — and, transitively, what those name — as one read-only
  // source each, plus the built-in realvirtual library (resolvable everywhere,
  // Decision C). Installed here for the same reason as the two above: every
  // boot path, before any await. The loader follows the project store through
  // `syncProjectLibraries` below; with no project it holds the built-in only.
  const libraryProjectLoader = createAppLibraryProjectLoader();
  setLibraryProjectLoader(libraryProjectLoader);
  installLibraryProjectsProvider(libraryProjectLoader);
  libraryProjectLoader.setProject(withBundledCatalogAsLibraryProject(getProjectStore().getProject()));
  // plan-2535: the app-wide online library follows its release gate + user
  // setting live (F7). Its node is lazy (`idle`): nothing is fetched here, on a
  // project switch or in the model load path — only on demand.
  subscribeOnlineLibraryAppWide(() => libraryProjectLoader.refreshAppWide());
  // plan-778 Phase 2/3: a library that is locked / unknown / broken becomes a
  // quiet Problems row with its repair (Grant / Locate folder…) and one summary
  // line per project open; a customer project's realvirtual catalog URL is
  // never rewritten on its own (Decision B) — a quiet Problems row offers
  // Update (`library.migrate`). None of that is needed before the first frame
  // and none of it takes part in RESOLUTION — the loader and the provider above
  // stay eager, so a placement still sees its library source as pending — so
  // the whole repair layer (commands, availability rows, reference update, and
  // attach/detach + the folder picker behind them) is one lazy chunk
  // (eager-source ratchet, plan-779). The order inside it is kept: the repairs
  // are registry commands, so they exist before the first row is reported.
  // Both installers sync once on install, so a library that failed before the
  // chunk landed is still reported. The dashboard, the planner panel and the
  // MCP bridge register the commands on their own (lazy) paths as before.
  void Promise.all([
    import('../core/library/library-commands'),
    import('../core/library/library-availability'),
    import('../core/library/library-reference-update'),
  ]).then(([commands, availability, referenceUpdate]) => {
    commands.ensureLibraryCommandsRegistered();
    availability.installLibraryAvailability(libraryProjectLoader, {
      getProjectId: () => getProjectStore().getProject()?.id ?? null,
    });
    referenceUpdate.installLibraryReferenceUpdate();
  }).catch((e: unknown) => {
    console.warn('[main] library repair layer failed to load:', e);
  });

  // … and the user's own subscriptions come BACK here, not in the Layout
  // Planner. `restoreFromStorage` had exactly one caller: the planner plugin's
  // activation. Since the Add-Library verb moved to the Projects dashboard
  // (plan-702), a library added there was written to localStorage and then
  // never read again unless the user happened to open the planner in the next
  // session — which reads, from the dashboard, as "I added it, it was there,
  // and after a reload it was gone". Restoring belongs to the store's owner.
  //
  // Deliberately NOT awaited: it fetches every subscribed catalog, and a slow
  // or unreachable one must not hold up the first frame. Each catalog paints
  // its root as it lands. The planner still calls it on activation; a second
  // call is a no-op per URL (`addCatalog` early-returns on a known URL).
  void whenInteractionReleased().then(() => getLibraryStore().restoreFromStorage());

  // A project's `libraries[]` follow the ACTIVE PROJECT, not just the boot.
  // `applyProjectLibraries` had a single call site below, inside the restore
  // block, so the manifest was read exactly once per page load: switching to
  // another project mid-session kept the previous project's libraries and
  // never picked up the new one's. Barely visible while a manifest library was
  // something you hand-edited; plainly wrong now that the Projects dashboard
  // ADDS libraries to the open project. Subscribing here rather than in the
  // dashboard covers every route into a project switch, not just that screen.
  //
  // Keyed on EVERY ref (projectId + url + hint, plan-778) and the project id,
  // not on the URL list alone: re-applying the same list is not free (it
  // re-reads the manifest rows and re-notifies), and an add made through the
  // dashboard already applied its own change — but a `{projectId}` entry must
  // re-sync the library loader, and two projects with the same refs differ in
  // which ref is a self-reference. URL refs go to the catalog store, projectId
  // refs to the loader, in the SAME step.
  ctx.appliedLibraries = '';
  const librarySignatureOf = (project: ReturnType<ReturnType<typeof getProjectStore>['getProject']>): string =>
    JSON.stringify([project?.id ?? null, libraryRefsSignature(project)]);
  const syncProjectLibraries = (): void => {
    const project = getProjectStore().getProject();
    const signature = librarySignatureOf(project);
    if (signature === ctx.appliedLibraries) return;
    ctx.appliedLibraries = signature;
    // plan-778 Phase 4: a still-listed bundled catalog URL reads as the library project.
    const view = withBundledCatalogAsLibraryProject(project);
    void getLibraryStore().applyProjectLibraries(readProjectLibraries(view));
    libraryProjectLoader.setProject(view);
  };
  getProjectStore().subscribe(syncProjectLibraries);

  // "Shared with me" — the bookmarks a visitor kept from shared links, shown as
  // one library tab (plan-386 §2.9). Installed unconditionally because the tab
  // has to be there on the NEXT visit too, when nothing was shared this session
  // but the bookmarks from last time still exist (F13).
  setSharedBookmarkHost(getLibraryStore());

  // --- Firebase demo mode: /demo/webviewer/{demoName} ---
  const pathParts = window.location.pathname.split('/').filter(p => p);
  const webviewerIdx = pathParts.indexOf('webviewer');
  const firebaseDemoName = webviewerIdx >= 0 && pathParts[webviewerIdx + 1] ? pathParts[webviewerIdx + 1] : null;

  // Decide share routing before any document creation and before mode boot.
  // Keep the resolution promise: bootSharedGlb reports errors on the card and
  // reuses the same server record instead of requesting a second signed URL.
  const urlGlb = params.get('glb');
  if (urlGlb && !connectEmbedEnabled) installShareIdResolver();
  const shareBootTarget = urlGlb && !connectEmbedEnabled ? resolveShareBootTarget(urlGlb) : undefined;
  const shareTier = (await shareBootTarget?.catch(() => undefined))?.tier;
  const shareBootParams = effectiveShareBootParams(params, shareTier, viewer.modes.has('viewer'));
  const restrictedBoot = getViewBootRequest(viewer).restricted;
  if (restrictedBoot) shareBootParams.set('mode', 'viewer');
  if (restrictedBoot && viewer.modes.has('viewer')) {
    viewer.modes.lock('viewer', { source: 'restricted' });
  } else if (urlGlb && !connectEmbedEnabled && shareTierPolicy(shareTier).viewerLock && viewer.modes.has('viewer')) {
    viewer.modes.lock('viewer', { source: 'demo', docGen: viewer.modes.documentGeneration });
  }


  Object.assign(ctx, { loadModel, libraryProjectLoader, librarySignatureOf, firebaseDemoName, urlGlb, shareBootTarget, shareBootParams });
}
