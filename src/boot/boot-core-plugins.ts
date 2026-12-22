// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { BootContext } from './boot-context';
import { loadFeatureChunks, registerFeatureRetryCommand, installPreloadErrorHandler } from '../core/rv-feature-loader';
import { scheduleIdlePrefetch } from '../core/rv-feature-prefetch';
import { commandRegistry } from '../core/hmi/rv-command-registry';
import { SensorMonitorPlugin } from '../plugins/sensor-monitor-plugin';
import { TransportStatsPlugin } from '../plugins/transport-stats-plugin';
import { CameraEventsPlugin } from '../plugins/camera-events-plugin';
import { SoundSystemPlugin } from '../plugins/sound-system-plugin';
import { DriveOrderPlugin } from '../plugins/drive-order-plugin';
import { PathVisualizerPlugin } from '../plugins/path-visualizer-plugin';
import { PathNetworkUiPlugin } from '../plugins/path-network/path-network-ui-plugin';
import { PathTracePlugin } from '../plugins/path-trace-plugin';
import { IKTargetEditPlugin } from '../plugins/ik-target-edit-plugin';
import { DriveAxisGizmoPlugin } from '../plugins/drive-axis-gizmo-plugin';
import { MuInteractionPlugin } from '../plugins/mu-interaction-plugin';
import { CameraStartPosPlugin } from '../plugins/camera-startpos-plugin';
import { AgentEyePlugin } from '../plugins/agent-eye-plugin';
import { CameraFollowPlugin } from '../plugins/camera-follow-plugin';
import { KioskPlugin } from '../plugins/kiosk-plugin';
import { MeasurementPlugin } from '../plugins/measurement-plugin';
import { ClippingPlugin } from '../plugins/rv-clipping-plugin';
import { OrientationGizmoPlugin } from '../plugins/rv-orientation-gizmo-plugin';
import { WebErrorPlugin } from '../plugins/web-error-plugin';
import { CollisionAlertPlugin } from '../plugins/collision-alert-plugin';
import { DropAlertPlugin } from '../plugins/drop-alert-plugin';
import { AasLinkPlugin } from '../plugins/aas-link-plugin';
import { OrderManagerPlugin } from '../plugins/order-manager-plugin';
import { CustomRuntimeInstructionPlugin } from '../plugins/custom-runtime-instruction-plugin';
import { MaintenancePlugin } from '../plugins/demo/maintenance-plugin';
import { WebComponentPlugin } from '../plugins/web-component-plugin';
import { ConnectionSystemPlugin } from '../plugins/connection-system-plugin';
import { ConnectionGizmoPlugin } from '../plugins/connection-gizmo-plugin';
import { UsdLiveLinkPlugin } from '../plugins/usd-live-link/usd-live-link-plugin';
import { RvExtrasEditorPlugin } from '../core/hmi/rv-extras-editor';
import { SnapPointPlugin } from '../plugins/snap-point';
import { SimControllerPlugin } from '../plugins/sim-controller';
import { PlanningParametersPlugin } from '../plugins/planning-parameters';
import { VariantsPlugin } from '../plugins/variants';
import { registerDesFeature } from '../features/des.register';
import { registerInterfaceFeatures } from '../features/interfaces.register';
import { StatsHubPlugin } from '../core/stats/stats-hub-plugin';
import { registerPerformanceStats } from '../core/planning/rv-planning-kpis';
import { getProjectStore } from '../core/project/project-store';
import { scriptRefForModelUrl } from '../core/project/rv-project-refs';
import { projectRuntimeScriptOptions } from '../core/project/rv-project-runtime-script';
import { viewerService } from '../core/hmi/usage-gate';
import { ConnectPlugin } from '../plugins/connect-plugin';
import { FmuProvisioningPlugin } from '../plugins/fmu-provisioning-plugin';
import { HistorianTrendPlugin } from '../plugins/historian-trend-plugin';
import { SignalBindPlugin } from '../plugins/signal-bind/SignalBindPlugin';
import { SharePlugin } from '../core/share/share-plugin';
import { SaveDialogsPlugin } from '../core/hmi/scene/SaveDialogs';
import { ModelPluginManager } from '../core/rv-model-plugin-manager';

export async function bootCorePlugins(ctx: BootContext) {
  const { viewer, ifaceManager, LayoutPlannerPlugin } = ctx;
  const { params } = ctx.runtime;
  viewer
    .use(ifaceManager, 'core')
    .use(new DriveOrderPlugin(), 'core')
    .use(new SensorMonitorPlugin(), 'core')
    .use(new TransportStatsPlugin(), 'core')
    .use(new CameraEventsPlugin(), 'core')
    .use(new SoundSystemPlugin(), 'core')
    .use(new CameraStartPosPlugin(), 'core')
    .use(new CameraFollowPlugin(), 'core')
    // plan-740: the AI agent's camera body. Core because every mode's
    // web_camera_* tools target it, and the cone is the only thing telling a
    // watching human where the agent is looking.
    .use(new AgentEyePlugin(), 'core')
    .use(new KioskPlugin(), 'core')
    .use(new MeasurementPlugin(), 'core')
    .use(new ClippingPlugin(), 'core')
    .use(new WebErrorPlugin(), 'core')
    .use(new CollisionAlertPlugin(), 'core')
    // plan-2022: the unsupported-part cards sit right under the collision ones
    // and share their whole module subtree (TileCard, severity-pulse, MUI Box
    // and Button), so this adds no module to the main chunk that is not in it
    // already — eager for symmetry with its sibling, and it renders nothing
    // while no part is reported.
    .use(new DropAlertPlugin(), 'core')
    // plan-682: AAS (button, AAS mode, index metadata, datasheet hover) and the
    // Order Cart exist in EVERY delivery with AAS links — the hosted project
    // ones without a plugin package included. Both gate their own UI on a
    // resolvable AAS link; model packs must not register them again.
    .use(new AasLinkPlugin(), 'core')
    .use(new OrderManagerPlugin(), 'core')
    .use(new CustomRuntimeInstructionPlugin(), 'core')
    // plan-522 Phase 6: guided maintenance on every model (tiles in the message panel).
    .use(new MaintenancePlugin(), 'core')
    .use(new RvExtrasEditorPlugin(), 'core')
    .use(new ConnectPlugin(), 'core')
    // plan-498 Phase 3: runs `Fmu` instances in CONNECT (upload, consent dialog,
    // leases) — only while the live transport IS the CONNECT gateway.
    .use(new FmuProvisioningPlugin(), 'core')
    // plan-386 R13: the shared-link info card only ever appears because of this
    // line. It is listed as its own roadmap step and covered by
    // `share_PluginRegistered` for exactly that reason.
    .use(new SharePlugin(), 'core')
    // plan-719 §2.4: the ONE renderer of the save dialogs. The store is a
    // singleton, so mounting its dialogs from `DocumentCard` — which hangs in
    // two places at once — would put two of every prompt on screen.
    .use(new SaveDialogsPlugin(), 'core')
    .use(new HistorianTrendPlugin(), 'core')
    .use(new OrientationGizmoPlugin(), 'core')
    .use(new LayoutPlannerPlugin(), 'core')
    .use(new SignalBindPlugin(), 'core')
    // plan-486 PromptTaskPlugin (src/plugins/prompt-task-plugin.tsx) is NOT registered:
    // disabled on 2026-11-20 on Thomas's decision. The "Task for agent…" context-menu
    // function (and its Ctrl/Cmd+Alt+A shortcut) is removed; the code is kept for a
    // possible later return. To bring it back, restore the import and
    // `.use(new PromptTaskPlugin(), 'core')` here.
    .use(new SnapPointPlugin(), 'core')
    .use(new SimControllerPlugin(), 'core')
    // plan-630: the planning registry. Costs nothing on a document without
    // planning parameters — no window is mounted and its module stays unloaded.
    .use(new PlanningParametersPlugin(), 'core')
    .use(new VariantsPlugin(), 'core')
    .use(new PathVisualizerPlugin(), 'core')
    // plan-628 Phase 5: path-network planner UI (catalog, ghost, block gizmo) — after the visualizer.
    .use(new PathNetworkUiPlugin(), 'core')
    // plan-629: congestion trace bands along the path network (overlay categories 'trace-blocked' / 'trace-utilization', default off).
    .use(new PathTracePlugin(), 'core')
    .use(new IKTargetEditPlugin(), 'core')
    .use(new DriveAxisGizmoPlugin(), 'core')
    // plan-567: Commissioning — remove (Delete / context menu) and drag workpiece carriers.
    .use(new MuInteractionPlugin(), 'core')
    // WebComponent script components (plan-210, JS-in-GLB). Trust gate §10:
    // execution stays OFF unless ?scripts is passed without ?glb= (the phase-3 editor UI
    // adds the per-model confirmation flow / setAllowScripts API).
    .use(new WebComponentPlugin({ allowScripts: params.has('scripts') && !params.get('glb') }), 'core')
    // Typed connections (plan-259): rv-ODT Connections block lifecycle,
    // StopOnExit dispatch + cable visualization (overlay category 'connections').
    .use(new ConnectionSystemPlugin(), 'core')
    .use(new ConnectionGizmoPlugin(), 'core')
    // plan-637: USD button (Export / Import / Sync) + one-way live link into
    // Isaac Sim. Core so the button exists in every workspace (its own
    // visibility rule keeps it in the editor and planner); it never connects
    // before the user switches Sync on.
    .use(new UsdLiveLinkPlugin(), 'core');

  // --- Lazy Plugins (code-split, loaded on demand) ---
  viewer.registerLazy('gaussian-splat', () =>
    import('../plugins/gaussian-splat-plugin').then(m => ({ default: m.GaussianSplatPlugin }))
  );

  // --- Per-model plugin manager (loads model-specific plugins on model switch) ---
  // The manifest is the binding (plan-718 §2.6): the document row being loaded
  // names its own code. The lookup is injected rather than imported by the
  // manager, so the manager stays free of the project store — and so a test can
  // state the binding without one.
  viewer.modelPluginManager = new ModelPluginManager({
    projectCodeAllowed: () => !viewerService.sessionId || viewerService.trustProjectCode,
    scriptRefProvider: ({ modelUrl }) =>
      scriptRefForModelUrl(getProjectStore().getProject(), modelUrl),
    // …and which project's copy of that reference (plan-477 Phase 0). Every
    // project binds its code as `plugins/index.ts` — the only entry the glob
    // loads — so the reference alone cannot pick between them. `canonicalName`
    // is the project's folder spelling (the manager matches it case-insensitively
    // because `Contoso` / `contoso` legitimately differ); `name` is the fallback for
    // a manifest written before canonicalName existed.
    projectFolderProvider: () => {
      const project = getProjectStore().getProject();
      if (!project) return null;
      const folder = project.canonicalName ?? project.name;
      return typeof folder === 'string' && folder.trim() !== '' ? folder : null;
    },
    // Stage 2b: a project may carry its own compiled code — read from the open project and run
    // only with its consent (one wiring, tested as is: rv-project-runtime-script.ts).
    ...projectRuntimeScriptOptions(),
  });

  // --- Performance test plugin (activated via ?perf URL param) ---
  if (params.has('perf')) {
    const { PerfTestPlugin } = await import('../plugins/demo/perf-test-plugin');
    viewer.use(new PerfTestPlugin(), 'core');
  }

  // --- Asset editor: NOT registered here (plan-434).
  // The GLB asset authoring UI is a COMMERCIAL feature living in the private
  // sibling (`@rv-private/plugins/asset-editor`). It registers itself — plugin
  // AND the Editor mode — through the `asset-editor` feature adapter, exactly
  // like every other licensed subsystem: customer tier in private-plugins.ts on
  // our machines, and the manifest-generated registration in a customer
  // workspace. Registering it from here as well would double-register it.
  // A community clone has no private sibling, so there is no editor and no
  // Editor mode entry — see the modes block below.

  // --- Unified CAD import (plan-238): "Import" button + provider registry.
  // Registers the core GLB-file provider; private providers (STEP, Asset
  // Manager, Onshape) add themselves in registerPrivatePlugins below.
  const { UnifiedImportPlugin } = await import('../plugins/unified-import');
  viewer.use(new UnifiedImportPlugin(), 'core');

  // --- SpaceMouse navigation (plan-2215 Phase 8 core release, Thomas 2026-11-04).
  // AGPL core plugin: WebHID 3D mouse plus the shared SixDofNavInput that the
  // private flystick bridge feeds. The dynamic import keeps the HID/nav code off
  // the eager startup graph (plan-779 ratchet); awaited so the plugin exists
  // before the private plugins look it up. Registered only here — the private
  // internal adapter that carried it during the preview is gone.
  const { SpaceMousePlugin } = await import('../plugins/spacemouse-plugin');
  viewer.use(new SpaceMousePlugin(), 'core');

  // --- Register Private Plugins (no-op in public build) ---
  // Awaited: internal-tier features load via a __RV_INTERNAL__-gated dynamic
  // import and must finish registering (modes, components) before the mode
  // registration below and the mode-boot block later in this function.
  // plan-652: the build's feature chunk table (bytes per feature for the [feature] lines and
  // DevTools). Fire-and-forget, no await — the boot order stays untouched; a dev server has none.
  void loadFeatureChunks();
  // plan-652 §2.4.6: once the first model is on screen, prefetch (download only, no parse) the
  // chunks of every declared, inactive feature when the browser is idle — gated to fine pointers,
  // no Save-Data, no slow connection. Never before the first model (plan-598 boot lesson).
  let idlePrefetchScheduled = false;
  viewer.on('model-loaded', () => {
    if (idlePrefetchScheduled) return;
    idlePrefetchScheduled = true;
    void loadFeatureChunks().then(() => scheduleIdlePrefetch(viewer.features));
  });
  registerFeatureRetryCommand(commandRegistry);
  installPreloadErrorHandler();
  viewer.use(new StatsHubPlugin(), 'core');
  registerPerformanceStats(viewer);
  // plan-680: DES is declared by the core (lazy body), before the private features.
  registerDesFeature(viewer);
  registerInterfaceFeatures(viewer);
}
