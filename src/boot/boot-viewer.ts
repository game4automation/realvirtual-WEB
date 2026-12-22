// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { BootContext } from './boot-context';
import { reserveUsageGate, attachUsageViewer, whenUsageGranted, configureUsageGate, showUsageGateError, installTermsUi } from '../core/hmi/usage-gate';
import { hasTermsConsent } from '../core/hmi/terms-consent-store';
import { initializeViewBoot } from '../core/rv-view-boot';
import { RVViewer } from '../core/rv-viewer';
import { installRecordingSeam } from '../core/engine/rv-recording-targets';
import { logInfo } from '../core/engine/rv-debug';
import { fetchAppConfig, setAppConfig, initAnalytics, trackAnalyticsEvent } from '../core/rv-app-config';
import { RV_SERVE_INFO } from '../core/rv-serve-info';
import { applyBootViewProfile } from '../core/rv-view-profile';
import { initFragmentSecret, requireHostedPassword } from '../core/hmi/password-gate';
import { loadVisualSettings, hasStoredVisualSettings } from '../core/hmi/visual-settings-store';
import { applyUIBlurScale } from '../core/hmi/rv-ui-blur';
import { loadPublishedPresets, seedInitialVisualPreset } from '../core/hmi/visual-presets';
import { loadEnvironmentScenes } from '../core/hmi/environment-scenes';
import { chooseInitialQualityPreset, markAutoQualityApplied, queueAutoQualityNotice, FAST_PRESET_NAME } from '../core/hmi/auto-quality';
import { activateContext, registerUIElement, setBootContext } from '../core/hmi/ui-context-store';
import { installAasResolution } from '../plugins/aas-resolution';
import { getProjectStore } from '../core/project/project-store';
import { initializeConnectEmbedStore } from '../plugins/connect-embed/connect-embed-store';
import { InterfaceManager } from '../interfaces/interface-manager';
import { WebSocketRealtimeInterface } from '../interfaces/websocket-realtime-interface';

export async function bootViewer(ctx: BootContext) {
  const { diagnosticsStreamer, params, isTouchDevice, loadingRetryBtn, loadingReloadBtn, showLoadingError, rendererKind } = ctx.runtime;
  // Capture #k=, #pw= and #tk= and scrub them from the address
  // bar as the very first thing, before any network request or the Teams block
  // below reads window.location.hash.
  initFragmentSecret();
  const plannerModule = import('../plugins/layout-planner');
  // Handle early failures during boot gates; keep the original rejection for await below.
  void plannerModule.catch(() => {});
  if (__RV_TERMS_GATE__ !== 'off') {
    // The terms UI (React) is injected here, never imported by usage-gate.ts (embed HMI ratchet).
    installTermsUi({
      hasConsent: hasTermsConsent,
      gate: () => import('../core/hmi/terms-gate'),
      notice: () => import('../core/hmi/deferred-terms-notice'),
    });
    reserveUsageGate();
  }
  let configReady!: () => void;
  const appConfigReady = new Promise<void>(resolve => { configReady = resolve; });
  if (__RV_TERMS_GATE__ !== 'off') {
    // plan-2299: load the scene in parallel; the configuration chooses when terms are needed.
    void appConfigReady
      .then(() => configureUsageGate(appConfig.termsOnFirstAction))
      .then(() => startAnalyticsConsent())
      .catch(error => {
        console.error('[usage-gate] Consent could not be completed', error);
        showUsageGateError();
      });
    void whenUsageGranted().then(() => diagnosticsStreamer)
      .then(m => m.installDiagnosticsStreamer());
  }

  // --- Microsoft Teams integration ---
  // When running inside a Teams tab (?teams=1), dynamically import the Teams JS SDK
  // so the iframe handshake completes and Teams shows the content.
  const isTeams = params.has('teams');
  if (isTeams) {
    const initializeTeams = async () => {
      try {
        const microsoftTeams = await import('@microsoft/teams-js');
        await microsoftTeams.app.initialize();
        logInfo('Teams SDK initialized');
        microsoftTeams.app.notifySuccess();

        // Extract Teams display name and inject as URL param for multiuser auto-join
        if (!params.has('name')) {
          try {
            const ctx = await microsoftTeams.app.getContext();
            const teamsName = (ctx as any)?.user?.userPrincipalName?.split('@')[0]
              ?? (ctx as any)?.user?.id?.slice(0, 8)
              ?? 'TeamsUser';
            params.set('name', teamsName);
            const newUrl = `${window.location.pathname}?${params.toString()}${window.location.hash}`;
            window.history.replaceState(null, '', newUrl);
            logInfo(`Teams user name: ${teamsName}`);
          } catch { /* context unavailable — no-op */ }
        }
      } catch (e) {
        console.warn('[main] Teams SDK init failed (running outside Teams?)', e);
      }
    };
    if (__RV_TERMS_GATE__ === 'off') await initializeTeams();
    else void whenUsageGranted().then(initializeTeams);
  }

  // --- Load App Config (MUST complete before React mount — no flicker) ---
  // Dev server only (plan-615 F3): the dev toolbar's view switch decides
  // whether the delivery's view keys (mode.lock, lockSettings, lockedTabs, ui)
  // are applied. Without an explicit choice the loaded config is returned
  // unchanged. `RV_SERVE_INFO` is the literal null in every build, so this
  // branch and the module behind it are dropped there.
  const loadedConfig = await fetchAppConfig();
  const appConfig = RV_SERVE_INFO !== null ? applyBootViewProfile(loadedConfig) : loadedConfig;

  // URL param override for lockSettings (highest priority)
  if (params.has('lockSettings')) {
    appConfig.lockSettings = params.get('lockSettings') !== 'false';
  }

  // Perf test mode: suppress UI chrome
  const perfMode = params.has('perf');
  if (perfMode) {
    appConfig.lockSettings = true;
  }

  // Set singleton — from here all stores have access via getAppConfig()
  setAppConfig(appConfig);
  configReady();
  const connectEmbedEnabled = initializeConnectEmbedStore(appConfig);
  if (appConfig.sourceUrl) {
    const sourceLink = document.getElementById('rv-watermark');
    if (sourceLink instanceof HTMLAnchorElement) sourceLink.href = appConfig.sourceUrl;
  }

  // MU-accumulation kill-switch (plan-255 §2.8): settings.json
  // `simulation.accumulateDefault: false` disables the transport gap clamp
  // deployment-wide without re-exporting scenes.
  if (appConfig.simulation?.accumulateDefault === false) {
    const { RVTransportSurface } = await import('../core/engine/rv-transport-surface');
    RVTransportSurface.accumulateDefault = false;
  }

  // Surface-physics kill-switch (plan-276 Phase 4, F5 — accumulateDefault
  // pattern): settings.json `simulation.physicsSurfaceDefault: false` keeps
  // every TransportSurface kinematic (authored `PhysicsMode` flags ignored)
  // without re-exporting scenes. Narrower than `simulation.physicsEnabled`
  // below, which disables the whole physics-zone feature.
  if (appConfig.simulation?.physicsSurfaceDefault === false) {
    const { RVTransportSurface } = await import('../core/engine/rv-transport-surface');
    RVTransportSurface.physicsDefault = false;
  }

  // Physics-zones activation gate (plan-276 F10): settings.json
  // `simulation.physicsEnabled` (deployment-wide kill-switch, default true)
  // AND the localStorage `rv.physics` ACTIVATION toggle (Settings →
  // Simulation → "Physics (whole scene)", default OFF/opt-in), evaluated ONCE
  // at boot (load-time-only). The physics-zone plugin reads
  // `physicsSettings.enabled` BEFORE any lazy Rapier import; with the toggle
  // ON and no explicit WebPhysicsZone in the model it synthesizes a
  // WholeScene zone (F16).
  // F17 (Beta): `rv.physics.full` — full physics for ALL non-radial conveyors.
  // Strict AND semantics: only effective when the base gate above is open
  // (computeFullPhysics evaluates settings.json kill-switch AND `rv.physics`
  // AND `rv.physics.full`). Load-time-only like `enabled`.
  // plan-525 §2.6: the boot writes the INPUTS (kill-switch + Browser
  // preferences) and derives the effective gate from them; a model with an
  // authored WebPhysicsZone switches physics on for itself (the physics plugin
  // sets `modelZone` per load) — the kill-switch still wins.
  {
    const {
      physicsInputs, recomputePhysics, isPhysicsFlagEnabled, isFullPhysicsFlagEnabled,
    } = await import('../core/engine/rv-physics-registry');
    physicsInputs.deployAllowed = appConfig.simulation?.physicsEnabled !== false;
    physicsInputs.userPref = isPhysicsFlagEnabled();
    physicsInputs.userFullPref = isFullPhysicsFlagEnabled();
    recomputePhysics();
  }

  // Load shipped visual presets (public/presets/index.json). Non-blocking for
  // correctness — the preset picker re-reads on open — but awaited here so the
  // first Settings open already has them. Missing manifest → no-op.
  await loadPublishedPresets();
  // The list of environment scenes (public/environments/index.json, plan-792): one small file, not
  // awaited — the Visual tab and `view.environment` re-read it when it arrives.
  void loadEnvironmentScenes();

  // Fresh install: seed the initial visual preset so the viewer boots on it
  // (and the Visual-settings dropdown shows it) instead of "Custom". Weak
  // devices — mobile, or an integrated/software GPU per the standalone probe
  // (the renderer doesn't exist yet; antialias is a constructor-only param) —
  // get "Fast", everything else "Default", and the auto-quality modal informs
  // the user once. No-op once the user has saved visual settings. Must run
  // after loadPublishedPresets() (needs the preset list) and before the first
  // loadVisualSettings() below.
  if (!hasStoredVisualSettings()) {
    const initialQuality = chooseInitialQualityPreset();
    const seeded = seedInitialVisualPreset(initialQuality.name);
    if (seeded && initialQuality.name === FAST_PRESET_NAME && initialQuality.reason) {
      markAutoQualityApplied();
      queueAutoQualityNotice(initialQuality.reason);
    }
  }

  // Gate-off builds also show the analytics bar without waiting for a decision.
  if (__RV_TERMS_GATE__ === 'off') startAnalyticsConsent();

  // --- Hosted deploy password gate (plan-759 F5) ---
  // An encrypted deploy shows the password overlay HERE — before the viewer,
  // the dashboard and the first document fetch. The key is verified against
  // the probe in settings.json and held for every fetch of this tab. Resolves
  // at once for an unencrypted deploy.
  await requireHostedPassword(appConfig);

  // --- Bootstrap context-aware UI visibility (from settings.json `ui` key) ---
  {
    const uiCfg = appConfig.ui;
    // `embedded` — the page runs inside an iframe (plan-387 F5). Published as a
    // CONTEXT rather than queried directly in the component, so the rules that
    // depend on it stay overridable via `ui.visibilityOverrides` and testable
    // without a real iframe. Set before the overrides below so a deployment can
    // still redefine any rule that reads it.
    setBootContext('embedded', window.self !== window.top);
    // `hosted` comes only from the deploy-owned marker. Publish it as a context
    // before overrides so rules stay overridable via `ui.visibilityOverrides`.
    setBootContext('hosted', appConfig.hostedDeploy === true);
    // Activate initial contexts (e.g. "kiosk" mode)
    const initCtxs = Array.isArray(uiCfg?.initialContexts) ? uiCfg!.initialContexts : [];
    for (const ctx of initCtxs) {
      if (typeof ctx === 'string' && ctx) activateContext(ctx);
    }
    // Apply visibility overrides (override code-declared defaults)
    const overrides = (typeof uiCfg?.visibilityOverrides === 'object' && uiCfg?.visibilityOverrides !== null)
      ? uiCfg!.visibilityOverrides
      : {};
    for (const [id, rule] of Object.entries(overrides)) {
      if (rule && typeof rule === 'object') registerUIElement(id, rule);
    }
  }

  const app = document.getElementById('app')!;

  // Dedicated viewport container holding ONLY the WebGL canvas. It is full-bleed
  // by default; on desktop the HMI's <ViewportFrame> reactively insets it (left
  // for the activity bar + an open left window, right for an open right window)
  // so the 3D renders only in the central viewport region — never behind the
  // chrome. The renderer's ResizeObserver watches this container, so insetting it
  // resizes the canvas + camera aspect automatically. Loading overlay / watermark
  // stay on #app (full-screen), unaffected.
  const container = document.createElement('div');
  container.id = 'rv-viewport';
  container.style.cssText = 'position:fixed; inset:0;';
  app.appendChild(container);

  // --- Resolve antialias BEFORE renderer creation (constructor-only param) ---
  const initialSettings = loadVisualSettings();
  const wantAntialias = initialSettings.antialias !== false && !isTouchDevice;

  // Publish the HMI blur factor synchronously, here and not in initHMI (plan-344
  // Phase 2). Two reasons: it must be on `document.documentElement` (MUI portals
  // dialogs/menus/popovers into document.body, outside the HMI root), and it must
  // be set before the first paint — otherwise a user booting with the `Fast`
  // preset gets one frame at full 16px blur.
  applyUIBlurScale(initialSettings.uiBlurScale);

  // --- Create Viewer ---
  let loadedPlanner: Awaited<typeof plannerModule>;
  try {
    loadedPlanner = await plannerModule;
  } catch (error) {
    loadingRetryBtn.onclick = () => window.location.reload();
    loadingReloadBtn.onclick = () => window.location.reload();
    showLoadingError(`Could not load the layout planner: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  const { LayoutPlannerPlugin } = loadedPlanner;
  const viewer = await RVViewer.create(container, { renderer: rendererKind, antialias: wantAntialias, plannerSignalLinking: true });
  initializeViewBoot(viewer, { restricted: __RV_HAS_PRIVATE__ && params.get('mode') === 'student', entry: params.get('scenario') }, {
    panels: { 'property-inspector': false, 'hierarchy-browser': false, 'activity-hierarchy': false, 'signal-list': false, 'connect-panel': false, 'problems-panel': false },
    disableForce: true, readOnlyInspector: true, readOnlyConnect: true, allowedVariantIds: ['base'], variantCommandError: 'restricted-view',
  });
  attachUsageViewer(viewer);
  void diagnosticsStreamer.then(m => m.attachDiagnosticsViewer(viewer));

  // Apply persisted DPR cap (runtime-changeable, no reload needed)
  viewer.maxDpr = initialSettings.maxDpr;

  // AAS resolvability is decided centrally and marked on the nodes, on the
  // viewer and not in AasLinkPlugin: it must run in every mode and before the
  // plugin's deferred model work (its `model-loaded` listener is registered
  // here, before any plugin, so it runs first — plan-373 F1/F2b, plan-682 §2.1).
  installAasResolution(viewer);

  // Apply persisted visual settings NOW — before any model load. This kicks
  // off the env-map (IBL) generation early so it overlaps with the GLB
  // download/parse instead of starting AFTER initHMI mounts the HMI and
  // its useEffect runs (which was the source of the "scene appears unlit,
  // then lighting kicks in" pop). Trackable via viewer.trackLoadingWork,
  // so `await viewer.loadModel(...)` waits for the IBL too.
  // The HMI's useApplyPersistedSettings still runs on mount; it's
  // idempotent for the same values and serves as a fallback if settings
  // change between boot and HMI mount.
  viewer.applyVisualSettings(initialSettings);
  // plan-568: the stored frame-rate cap is applied by applyVisualSettings above.
  // A `?perf` session measures uncapped — the stored choice stays untouched.
  if (perfMode) viewer.loop.renderCapSuppressed = true;

  // Expose viewer globally for console debugging
  (window as unknown as { viewer: RVViewer }).viewer = viewer;
  await installRecordingSeam(viewer);

  // --- Analytics: distinguish what the visitor views (no-op unless GA configured + consented) ---
  // Standard demo (model_view: DemoRealvirtualWeb) vs. Planner demo (workspace_mode: planner), etc.
  // trackAnalyticsEvent fires only when window.gtag exists, i.e. only after the consent gate granted.
  viewer.on('model-loaded', () => {
    const url = viewer.currentModelUrl ?? '';
    const model = url.split(/[?#]/)[0].split('/').pop()?.replace(/\.glb$/i, '') || 'unknown';
    trackAnalyticsEvent('model_view', { model });
  });
  viewer.on('mode-changed', ({ to }) => {
    trackAnalyticsEvent('workspace_mode', { mode: to });
  });

  // --- Recent documents: keep each entry's mode honest (plan-478 F1b) ---
  //
  // Attached HERE, and the placement is the contract (R3-5): the workspace mode
  // boot near the end of this function is itself a `mode-changed`, and a
  // listener wired after it would miss the very event that says which mode the
  // resumed (or `?mode=`-addressed) document is being used in — the ring would
  // then carry the mode of the PREVIOUS session until the user switched by
  // hand. Subscribing this early is free: the retag only ever touches the ring
  // head, and before any document is open `whatIsOpen()` answers null and the
  // call does nothing at all.
  //
  // The open document is read off the scene store rather than a React snapshot
  // for the same reason — the HMI is not mounted yet when the mode boots.
  {
    const { attachRecentsModeTracking } =
      await import('../core/project/rv-project-recents-store');
    const { getProjectStore: recentsProjectStore } =
      await import('../core/project/project-store');
    const { getSceneStore: recentsSceneStore } =
      await import('../core/hmi/scene/scene-store-singleton');
    attachRecentsModeTracking(viewer, () => ({
      projectId: recentsProjectStore().getProject()?.id ?? null,
      documentId: recentsSceneStore()?.openDocumentId ?? null,
      sourceKey: recentsProjectStore().getSourceKey(),
    }));
    // The document's own last mode (plan-513 F2) — beside the ring's tracking
    // and BEFORE the mode boot for the same reason: the boot's `mode-changed`
    // is what records the mode a resumed document is used in. Inert inside an
    // open-intent scope, under a kiosk lock and for a demo project.
    const { attachDocumentModeTracking } =
      await import('../core/project/rv-document-mode-store');
    attachDocumentModeTracking(viewer, () => ({
      projectId: recentsProjectStore().getProject()?.id ?? null,
      backend: recentsProjectStore().getBackend()?.kind ?? null,
      documentId: recentsSceneStore()?.openDocumentId ?? null,
      isDemo: recentsProjectStore().getProject()?.kind === 'demo',
    }));
  }

  // The cross-project model index (plan-509): every publish of the project
  // store with a project open snapshots its document list into IndexedDB, so
  // the dashboard's Projects screen can search the models of projects that
  // are closed — and locked — without a permission prompt. Started BEFORE the
  // boot resolves the active project, so that project is indexed too. The
  // write is debounced and never blocks the boot.
  {
    const { startModelIndexWriter } =
      await import('../core/project/rv-model-index-writer');
    startModelIndexWriter(getProjectStore());
  }

  // --- Register Industrial Interfaces ---
  const ifaceManager = new InterfaceManager();
  ifaceManager.register(new WebSocketRealtimeInterface());

  // --- Register Core Plugins ---

  Object.assign(ctx, { appConfig, perfMode, connectEmbedEnabled, LayoutPlannerPlugin, viewer, ifaceManager });
  return true;
}

/** Only an active opt-in starts GA; neither the bar import nor its decision holds boot. */
function startAnalyticsConsent(): void {
  void import('../core/hmi/consent-gate')
    .then(m => m.requireAnalyticsConsent())
    .then(outcome => { if (outcome === 'granted') initAnalytics(); })
    .catch(error => console.error('[analytics] Could not load consent bar', error));
}
