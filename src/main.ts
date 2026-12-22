// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Architecture notes: doc-ui-visibility.md (Eager module reference).

import { createLoadStallWatch, reloadLabel, reloadViewer } from './core/hmi/viewer-reload';
import type { RendererKind } from './core/rv-viewer';
import { readLocalStorage } from './core/hmi/rv-storage-keys';
import { isMobileDevice } from './hooks/use-mobile-layout';
import { hideInfoOverlay, showInfoOverlay } from './core/hmi/info-overlay-store';
import { reportModelLoadEnd, reportModelLoadPreparing, reportModelLoadProgress, reportModelLoadStart } from './core/hmi/model-load-progress-store';
import { setBrandedSplashVisible, showNowAndPaint, showDelayed, hide as release, type SceneTransitionToken } from './core/hmi/scene-transition-store';
import { getRuntimeWarmupSnapshot, subscribeRuntimeWarmup } from './core/hmi/runtime-warmup-store';
import { createSplashRobot } from './core/hmi/rv-splash-robot';
import { onLoadPhase } from './core/engine/rv-load-profiler';
import { registerPrivatePlugins } from '@rv-private/private-plugins';
import { commandRegistry } from './core/hmi/rv-command-registry';
import { smoothMotionRegistry } from './core/engine/rv-smooth-motion-port';
import { installDiagnosticsCollector } from './core/diagnostics/rv-diagnostics-collector';
import { setOnRootSaveDiagnostics } from './core/hmi/RootErrorBoundary';
import { ensureDiagnosticsExportCommandRegistered } from './core/diagnostics/rv-diagnostics-command';
import { listMetas } from './core/hmi/scene/rv-scene-storage';
import { setActiveSceneId } from './core/hmi/scene/rv-scene-mutations';
import { readTrackedBody } from './core/engine/rv-script-trust';
import { getCadGlbCacheSize, clearCadGlbCache } from './core/import/rv-cad-glb-cache';
import { getStoredConnectPanelWidth } from './core/hmi/layout-constants';
import type { BootContext } from './boot/boot-context';
import { bootViewer } from './boot/boot-viewer';
import { isFollowerBoot } from './core/engine/rv-follower-flag';
import { bootCorePlugins } from './boot/boot-core-plugins';
import { bootStartModelCatalog, applyStartModel, scheduleConnectProjectRestore } from './boot/boot-start-model';
import { bootLoadModel } from './boot/boot-load-model';
import { bootDev } from './boot/boot-dev';
import { isUseCaseEntry } from './core/rv-entry-intent';

// Always capture boot diagnostics, including production failures before plugin initialization.
// Only the collector sits in the entry chunk; the CONNECT streamer and the export load on demand
// (the collector buffers everything until the streamer attaches).
installDiagnosticsCollector();
const diagnosticsStreamer = import('./core/diagnostics/rv-diagnostics-streamer');
if (__RV_TERMS_GATE__ === 'off') {
  void diagnosticsStreamer.then(m => m.installDiagnosticsStreamer());
}
setOnRootSaveDiagnostics(() => {
  void import('./core/diagnostics/rv-diagnostics-export').then(m => m.exportDiagnostics({ minutes: 15 }));
});
ensureDiagnosticsExportCommandRegistered(commandRegistry);

// The AGPL watermark is no longer hidden at runtime (plan-679 Phase 9): a build that must not show
// it does not contain it — vite.config.ts removes it from index.html unless this is a pure AGPL
// build (__RV_AGPL_ATTRIBUTION__). RV_COMMERCIAL only decides installability.
if (!__RV_COMMERCIAL__) {
  // Public/community builds are not installable as an app (the manifest link is
  // stripped at build time); this also suppresses any remaining install prompt.
  window.addEventListener('beforeinstallprompt', (e) => e.preventDefault());
}

// --- localStorage keys ---
const LS_KEY_MODEL = 'rv-webviewer-last-model';
const LS_KEY_RENDERER = 'rv-webviewer-renderer';

// --- Renderer selection via URL parameter (fallback to localStorage) ---
// Three-way (plan-271): 'webgl' (default) | 'webgpu' | 'webgpu-gl' (internal
// TSL test path — WebGPURenderer with forceWebGL). Unknown/legacy values fall
// back to 'webgl' (defensive rollback safety, review finding 13).
// Mobile/touch devices always use WebGL — WebGPU is desktop-only unless explicitly overridden.
const params = new URLSearchParams(window.location.search);
const isTouchDevice = isMobileDevice();
const rendererParam = params.get('renderer') ?? readLocalStorage(LS_KEY_RENDERER);
const rendererKind: RendererKind =
  !isTouchDevice && (rendererParam === 'webgpu' || rendererParam === 'webgpu-gl')
    ? rendererParam
    : 'webgl';

// --- Loading overlay ---
const loadingOverlay = document.getElementById('loading-overlay')!;
const { classList: splash, dataset } = loadingOverlay;
const loadingStatus = document.getElementById('loading-status')!;
const loadingLabel = document.getElementById('loading-label')!;
const loadingModelName = document.getElementById('loading-model-name')!;
const loadingProgressPct = document.getElementById('loading-progress-pct')!;
const loadingProgressWrap = loadingProgressPct.parentElement;
const errorCard = document.getElementById('loading-error')!.classList;
const loadingErrorDetail = document.getElementById('loading-error-detail')!;
const loadingRetryBtn = document.getElementById('loading-retry-btn') as HTMLButtonElement;
const loadingReloadBtn = document.getElementById('loading-reload-btn') as HTMLButtonElement;
// Recovery also works before viewer initialization completes.
loadingReloadBtn.textContent = reloadLabel();
loadingReloadBtn.onclick = reloadViewer;
const stalledReloadBtn = document.createElement('button');
stalledReloadBtn.id = 'loading-stalled-reload-btn';
stalledReloadBtn.className = 'loader-btn';
stalledReloadBtn.type = 'button';
stalledReloadBtn.textContent = reloadLabel();
stalledReloadBtn.onclick = reloadViewer;
stalledReloadBtn.hidden = true;
loadingStatus.after(stalledReloadBtn);
const loadStallWatch = createLoadStallWatch(stalled => { stalledReloadBtn.hidden = !stalled; });
loadStallWatch.start();

// The robot cell in the splash: its outfeed belt fills with the real load.
const splashRobot = createSplashRobot(loadingOverlay, document.getElementById('loading-detail'));

// One overall progress for the splash: the download fills the first 30 %, the
// scene loader's phase marks (loadGLB profiler) the rest; hide → 100 %.
// Never moves backwards within a load (nested loads mark phases again).
// Each entry also names the load STEP it reaches: one step = one robot turn =
// one box on the splash conveyor (step 1 is start-up, the last is finish()).
const DOWNLOAD_SHARE = 0.3;
const LOAD_PHASE_STEPS: Readonly<Record<string, readonly [number, number, string]>> = {
  'gltf-parse': [0.4, 3, 'Building scene…'],
  processMeshes: [0.5, 4, 'Baking geometry…'],
  bake: [0.75, 5, 'Preparing materials…'],
  applyUberMaterial: [0.82, 5, 'Measuring scene…'],
  'bvh-setup': [0.88, 5, 'Finalizing scene…'],
  finalize: [0.92, 5, 'Starting components…'],
};
/** Step reached by "reading the model" (download or, without one, the parse start). */
const READ_STEP = 2;
let loadingFraction = 0;

function setLoadingStep(fraction: number, step: number, text: string, progressKey = `${fraction}:${text}`) {
  if (fraction < loadingFraction) return;
  loadStallWatch.progress(progressKey);
  loadingFraction = fraction;
  loadingProgressPct.textContent = text;
  splashRobot.setStep(step);
}

onLoadPhase((label, phase) => {
  if (label !== 'loadGLB' || splash.contains('hidden')) return;
  const step = LOAD_PHASE_STEPS[phase];
  if (step) setLoadingStep(step[0], step[1], step[2]);
});

// The robot splash is the BOOT experience: it runs for the first model of a
// page session (a browser reload starts a new one). Switching scenes later
// keeps the HMI on screen and masks the swap with the small scene-transition
// overlay instead. A retry from the splash's error card stays on the splash.
let splashLoadDone = false;
let switchToken: SceneTransitionToken | null = null;

async function showModelLoadIndicator(modelName: string) {
  if (!splashLoadDone || !splash.contains('hidden')) {
    showLoadingOverlay(modelName);
    return;
  }
  bumpGen();
  hideInfoOverlay();
  reportModelLoadStart(modelName);
  await showSwitch(`Loading ${modelName}…`);
}

async function showSwitch(label: string) {
  const gen = dataset.gen;
  const token = await showNowAndPaint(label);
  if (gen !== dataset.gen) return release(token);
  if (switchToken !== null) release(switchToken);
  switchToken = token;
}

function showLoadingOverlay(modelName: string) {
  loadStallWatch.start();
  loadingLabel.textContent = 'Loading ';
  loadingModelName.textContent = modelName;
  loadingProgressPct.textContent = '';
  hideLoadingError();
  splashRobot.reset();
  loadingFraction = 0;
  bumpGen();
  splash.remove('fade-out', 'hidden');
  // ONE loading indicator at a time: this splash owns the load from here. An
  // info overlay shown for the pre-load phase (SceneStore's "Loading …")
  // hands over now — `showInfoOverlay` already refuses NEW shows while the
  // splash is up; this is the other direction. Same statement to the scene
  // transition store, so "Opening editor…" waits until the splash is gone.
  hideInfoOverlay();
  setBrandedSplashVisible(true);
  // Mirror into the subscribable store — the dashboard hero shows the same
  // load when it stays open over the splash (open-in-place flow).
  reportModelLoadStart(modelName);
}

// Show the error card inside the loading overlay (download/parse failed after all
// retries, or the WebGL context was lost). On mobile the console is invisible, so
// surfacing the failure here — with a Retry — is the difference between a usable
// error and a silent "empty scene". `detail` is a short, user-readable reason.
function showLoadingError(detail: string) {
  // The store goes idle — whoever was showing progress (the hero) stops; the
  // splash's own error card with Retry is the one error surface.
  endLoad();
  splashRobot.fault(true);
  if (loadingProgressWrap) loadingProgressWrap.style.display = 'none';
  loadingStatus.style.display = 'none';
  loadingErrorDetail.textContent = detail;
  document.getElementById('loading-error-back')?.toggleAttribute('hidden', __RV_TERMS_GATE__ !== 'demo');
  errorCard.remove('hidden');
  splash.remove('fade-out', 'hidden');
  setBrandedSplashVisible(true);
}

function hideLoadingError() {
  splashRobot.fault(false);
  errorCard.add('hidden');
  loadingStatus.style.display = '';
  if (loadingProgressWrap) loadingProgressWrap.style.display = '';
}

// Indeterminate "Retrying (n/total)…" status between failed download attempts.
function setLoadingRetrying(attempt: number, total: number) {
  loadingLabel.textContent = `Connection problem — retrying (${attempt}/${total})…`;
  loadingModelName.textContent = '';
  loadingProgressPct.textContent = '';
}

function setLoadingProgress(loaded: number, total: number) {
  // Download finished — what's left is GLB parse + scene construction, which
  // report no byte progress. Hand off to the "preparing" state so
  // the splash does not claim "done" while seconds of work remain.
  if (total > 0 && loaded >= total) {
    setLoadingPreparing();
    return;
  }
  reportModelLoadProgress(loaded, total);
  const loadedMB = (loaded / (1024 * 1024)).toFixed(1);
  const totalMB = (total / (1024 * 1024)).toFixed(1);
  setLoadingStep(total > 0 ? (loaded / total) * DOWNLOAD_SHARE : 0, READ_STEP, `Downloading ${loadedMB} / ${totalMB} MB`, `bytes:${loaded}:${total}`);
}

// Post-download phase: bytes are in, now parsing the GLB + building the scene.
// From here the loader's phase marks move the bar (see LOAD_PHASE_STEPS).
function setLoadingPreparing() {
  reportModelLoadPreparing();
  setLoadingStep(DOWNLOAD_SHARE, READ_STEP, 'Reading model…');
}

// Release fix 6.11.0: the overlay's generation (data-gen) lets a later show win over an
// earlier hide's fade timer; boot-mode-apply.ts bumps it for the boot mode wait.
const bumpGen = () => (dataset.gen = String(+(dataset.gen ?? 0) + 1));

function endLoad() {
  loadStallWatch.stop();
  reportModelLoadEnd();
  if (switchToken !== null) release(switchToken);
  switchToken = null;
  return bumpGen();
}

let host: BootContext['viewer'], held = '';
function hideLoadingOverlay(): void {
  if (held === dataset.gen || splash.contains('fade-out') || !errorCard.contains('hidden')) return;
  if (!host?.placements.progress.total || (!switchToken && splash.contains('hidden'))) return hideNow();
  const gen = held = bumpGen();
  const isStale = () => gen !== dataset.gen;
  // Don't wait for the chunk if the scene is ready first.
  const scene = host.whenSceneReady();
  const finish = () => { if (!isStale()) hideNow(); };
  let loading = true;
  void scene.then(() => { if (loading) finish(); });
  queueMicrotask(() => {
    if (isStale()) return;
    // A stalled chunk request must not hold the overlay forever (same 60 s budget).
    const stall = setTimeout(() => { if (loading) finish(); }, 6e4);
    void import('./core/hmi/splash-scene-ready-hold').then(m => {
      loading = false;
      clearTimeout(stall);
      return m.hold(host, { scene, isStale, hideNow, setLoadingStep, showInfoOverlay, relabel: switchToken ? showSwitch : null });
    }, finish);
  });
}

function hideNow(afterHidden?: () => void) {
  const gen = endLoad();
  if (splash.contains('hidden')) return afterHidden?.();
  // The belt fills at once, so the fade shows the finished cell without
  // delaying the scene by a frame.
  splashRobot.finish();
  if (loadingFraction > 0) setLoadingStep(1, splashRobot.steps, 'Ready');
  loadStallWatch.stop();
  splash.add('fade-out');
  // Released at the START of the fade, not after it: a transition held through
  // the load ("Opening editor…") may surface under the fading splash rather
  // than pop in 600 ms after the screen already looked done.
  setBrandedSplashVisible(false);
  setTimeout(() => {
    if (gen !== dataset.gen) return;
    splash.add('hidden');
    splash.remove('fade-out');
    afterHidden?.();
  }, 600);
}

// ── Runtime warm-up, as the STANDARD loading overlay (plan-673) ─────────────
//
// Thomas: *"for loading info use standard overlay window like in loading if
// needed"* — so no HUD of its own and no second text. A lazy feature's runtime
// (the walker's 8.2 MB of MuJoCo + ONNX WASM, measured 8-17 s cold) reports a
// FACT into `runtime-warmup-store`, and this — the one place that owns loading
// presentation — turns it into the ordinary scene-transition overlay.
//
// Why that overlay and not the branded splash: the model is already complete
// and on screen, so the wait is non-destructive. `showDelayed` is built for
// exactly that case and brings the two properties Thomas asked for with it: a
// 200 ms on-delay, so a WARM cache shows nothing at all instead of flashing,
// and a 400 ms minimum once it is up. It also stays suppressed while the splash
// is still visible, so the two indicators are sequential, never stacked.
//
// It is held only as long as needed: the owner of the runtime ends its warm-up
// the moment it is running (or has failed), and the token is released here.
let runtimeWarmupToken: SceneTransitionToken | null = null;

function syncRuntimeWarmupOverlay() {
  const { active, label } = getRuntimeWarmupSnapshot();
  if (active && runtimeWarmupToken === null) {
    runtimeWarmupToken = showDelayed(`Starting ${label}…`);
  } else if (!active && runtimeWarmupToken !== null) {
    release(runtimeWarmupToken);
    runtimeWarmupToken = null;
  }
}

subscribeRuntimeWarmup(syncRuntimeWarmupOverlay);
syncRuntimeWarmupOverlay();

/**
 * Escape hatch for the "a huge scene locks me out on every reload" trap. When
 * the scene auto-restored on boot carries large imported CAD data, ask before
 * loading it instead of silently churning for minutes. Pure DOM — React is not
 * mounted this early in boot. Resolves with the user's choice.
 */
function askRestoreChoice(sceneName: string, sizeMB: number): Promise<'open' | 'empty' | 'clear'> {
  return new Promise((resolve) => {
    const ov = document.createElement('div');
    ov.setAttribute('role', 'dialog');
    ov.style.cssText =
      'position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;' +
      'background:rgba(0,0,0,0.6);font-family:system-ui,-apple-system,sans-serif;';
    const card = document.createElement('div');
    card.style.cssText =
      'background:#1e1e1e;color:#eee;border-radius:8px;padding:22px 26px;max-width:440px;' +
      'box-shadow:0 8px 32px rgba(0,0,0,0.5);';
    const title = document.createElement('div');
    title.style.cssText = 'font-size:15px;font-weight:600;margin-bottom:8px;';
    title.textContent = 'Restore last scene?';
    const body = document.createElement('div');
    body.style.cssText = 'font-size:13px;line-height:1.5;color:#bbb;margin-bottom:20px;';
    const nameEl = document.createElement('b');
    nameEl.style.color = '#ddd';
    nameEl.textContent = sceneName;
    body.append('“', nameEl,
      `” holds large imported CAD data (~${sizeMB} MB) and can be slow to open. Start empty ` +
      `instead (the saved scene stays in your list), or clear the CAD cache to free the space.`);
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;';
    const mkBtn = (labelText: string, choice: 'open' | 'empty' | 'clear', primary: boolean) => {
      const btn = document.createElement('button');
      btn.textContent = labelText;
      btn.style.cssText =
        'font-size:12px;padding:7px 14px;border-radius:5px;cursor:pointer;border:1px solid ' +
        (primary ? '#2b7de9;background:#2b7de9;color:#fff;' : '#444;background:transparent;color:#ddd;');
      btn.onclick = () => { ov.remove(); resolve(choice); };
      return btn;
    };
    row.append(
      mkBtn('Clear CAD cache', 'clear', false),
      mkBtn('Start empty', 'empty', false),
      mkBtn('Open anyway', 'open', true),
    );
    card.append(title, body, row);
    ov.append(card);
    document.body.append(ov);
  });
}

/**
 * Heavy-CAD escape hatch shared by BOTH restore paths — `?scene=<id>` in the URL
 * and the localStorage auto-restore. Returns true if the caller should open the
 * scene. On "empty"/"clear" it drops the active-scene pointer and strips `?scene=`
 * from the URL so a reload/bookmark does not immediately reload the heavy scene,
 * and returns false so the caller falls through to the light default boot.
 */
async function guardHeavyRestore(sceneId: string, displayName?: string): Promise<boolean> {
  const HEAVY_CAD_BYTES = 40 * 1024 * 1024;
  let bytes = 0;
  try { bytes = await getCadGlbCacheSize(); } catch { return true; }
  if (bytes <= HEAVY_CAD_BYTES) return true;

  // `displayName` is for a caller whose document is NOT a saved scene — the
  // project-resume path restores manifest documents too, and asking about "the
  // last scene" when the user left off in a model names the wrong thing.
  const name = displayName ?? listMetas().find(m => m.id === sceneId)?.name ?? 'The last scene';
  hideNow(); // don't leave the loading bar behind the dialog
  const choice = await askRestoreChoice(name, Math.round(bytes / 1048576));
  if (choice === 'open') return true;

  if (choice === 'clear') await clearCadGlbCache();
  setActiveSceneId(null);
  try {
    const u = new URL(window.location.href);
    if (u.searchParams.has('scene')) {
      u.searchParams.delete('scene');
      window.history.replaceState(null, '', u.toString());
    }
  } catch { /* ignore URL rewrite failures */ }
  return false;
}

/**
 * Download a GLB into a single ArrayBuffer with progress, a timeout and retries.
 *
 * Replaces the old fetch → chunks[] → Blob → object-URL path, which buffered the
 * file TWICE (chunk array + Blob). For large CAD GLBs on memory-constrained
 * mobile browsers that doubled peak memory and was a frequent out-of-memory →
 * blank-scene cause. Here the body streams straight into one pre-sized buffer.
 *
 * Robustness (all mobile-only failure modes in practice):
 * - `timeoutMs` aborts a stalled fetch — mobile networks silently drop requests.
 * - Up to `attempts` tries with linear back-off recover transient drops.
 * - A short stream (fewer bytes than content-length, i.e. a dropped connection)
 *   is treated as a failed attempt, not a corrupt model handed to the parser.
 * - A longer stream than content-length (gzip/br transfer-encoding) falls back
 *   to a growable collector instead of truncating.
 *
 * Throws after the final attempt; the caller surfaces a visible error overlay.
 */
async function downloadGlb(
  url: string,
  opts: { attempts: number; timeoutMs: number; onRetry: (attempt: number, total: number) => void },
): Promise<ArrayBuffer> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
    try {
      const resp = await fetch(url, { signal: controller.signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      // Streamed into one buffer with byte progress (no content-length → no
      // progress). `readTrackedBody` also records the script-trust provenance of
      // exactly this buffer (rv-script-trust.ts): final URL, never a redirect.
      const data = await readTrackedBody(resp, { onProgress: setLoadingProgress, onNoProgress: setLoadingPreparing });
      clearTimeout(timer);
      return data;
    } catch (e) {
      clearTimeout(timer);
      lastErr = controller.signal.aborted
        ? new Error(`Timed out after ${Math.round(opts.timeoutMs / 1000)}s`)
        : e;
      if (attempt < opts.attempts) {
        opts.onRetry(attempt, opts.attempts);
        await new Promise(r => setTimeout(r, 700 * attempt));
      }
    }
  }
  throw lastErr ?? new Error('download failed');
}

function createBootRuntime() {
  return { diagnosticsStreamer, params, isTouchDevice, rendererKind, loadingRetryBtn, loadingReloadBtn, loadingErrorDetail, showLoadingError, hideLoadingError, showModelLoadIndicator, downloadGlb, setLoadingRetrying, setLoadingStep, DOWNLOAD_SHARE, READ_STEP, setLoadingPreparing, hideLoadingOverlay, guardHeavyRestore, LS_KEY_MODEL,
    get splashLoadDone() { return splashLoadDone; },
    set splashLoadDone(value: boolean) { splashLoadDone = value; },
  };
}
export type MainBootRuntime = ReturnType<typeof createBootRuntime>;

async function init() {
  const service = params.has('service') ? await import('./boot/boot-viewer-service') : undefined;
  await service?.attestViewerService(params);
  const ctx = { runtime: createBootRuntime() } as BootContext;
  if (params.has('rendering')) {
    const { isRenderingMode, setRenderingMode } = await import('./core/sim-rendering-settings-store');
    const mode = params.get('rendering');
    if (isRenderingMode(mode)) setRenderingMode(mode);
  }
  // Latch the URL-derived follower decision (plan-789) before viewer creation, plugin registration or model starters.
  isFollowerBoot();
  if (!await bootViewer(ctx)) return;
  const { viewer, perfMode, connectEmbedEnabled } = ctx;
  host = viewer;
  await bootCorePlugins(ctx);
  // WebXR on every document: this small chunk only asks the browser; the `webxr` feature
  // (plugin + three's XR addons) loads where an immersive session can start (src/features/webxr.probe.ts).
  void import('./features/webxr.probe').then((m) => m.probeWebXR(viewer)).catch(console.warn);
  const serviceBridge = await service?.startViewerService(viewer);
  await registerPrivatePlugins(viewer);
  // plan-2329: the customer extension (`@rv-ext`, typed no-op stub without one). An awaited
  // boot seam like registerPrivatePlugins (contract exception plugins 9 / tier-boundary 7):
  // dynamic, so it is its own chunk; before the first model, so its component schemas exist
  // before prepare and bake. Failures become Problems entries; the viewer keeps running.
  const { loadCustomerExtensions } = await import('./core/rv-extension-loader');
  await loadCustomerExtensions(viewer, () => import('@rv-ext'));
  // plan-762 F3: a persisted / URL render mode that needs a backend registered
  // by the private plugins (raytraced) was left pending by applyVisualSettings —
  // enter it now if its backend is registered, else fall back and fix the store.
  viewer.resolvePendingRenderMode();

  // --- Smooth-motion provider gate (plan-281 Finding #14) ---
  // The jerk-limited drive core must be decided BEFORE the first model loads:
  // the backend may never change mid-profile, so a drive constructed while the
  // wasm is still in flight would be stuck on the trapezoidal ramp for its whole
  // life. Unlike the IK solver this is therefore explicitly awaited, not
  // fire-and-forget. A build without the provider resolves immediately (false)
  // and every smooth drive falls back with ONE warning per model.
  await smoothMotionRegistry.whenReady();

  await bootStartModelCatalog(ctx);
  await bootLoadModel(ctx);
  await applyStartModel(ctx);
  scheduleConnectProjectRestore(ctx);
  await bootDev(ctx);
  // --- `window.__rvViewer`: a pure ALIAS of `window.viewer`, in EVERY build ---
  //
  // One viewer global, one gate. `window.viewer` (above) is the official handle
  // and was always ungated; `__rvViewer` used to be set inside the DEV block
  // right above, which made the OFFICIAL-sounding name the one that silently
  // does not exist in a build. That trap cost a public demo: the MuJoCo walker
  // reached the scene through `__rvViewer`, got `undefined` in production and
  // pushed obstacles whose drawn meshes never moved (plan-673, 2026-10-25).
  // So the gate is gone and this is an alias of the SAME object, kept here —
  // after the plugins attach — because the E2E specs and perf scripts use its
  // appearance as the "viewer is wired" marker. Product code must use neither
  // global: it takes the viewer from the plugin context it is given
  // (tests/dev-only-globals.node.test.ts, guard c).
  (window as unknown as { __rvViewer?: unknown }).__rvViewer = viewer;

  // A service already opened its bridge before the first model load.
  if (!perfMode && !serviceBridge) {
    const { McpBridgePlugin } = await import('./plugins/mcp-bridge-plugin');
    viewer.use(new McpBridgePlugin(), 'core');
  }

  // Reopen the panels that were open before the reload (hierarchy, settings, …).
  // The manager has persisted open/close all along — this is the boot-time
  // counterpart that actually restores them (saved widths ride in the payload).
  // CONNECT always waits for an explicit action; the constrained CONNECT embed is its own entry route.
  if (connectEmbedEnabled) {
    viewer.leftPanelManager.open('connect', getStoredConnectPanelWidth());
  } else if (!isUseCaseEntry()) {
    // A use-case entry from the website starts with a free scene: no panel this origin last left open comes back.
    viewer.leftPanelManager.restore();
  }
  viewer.on('mode-changed', ({ to }) => { viewer.startLayoutEditorExplicit = to === 'editor'; });
  ctx.finishBootDocumentOpen();
}

init().catch(console.error);
