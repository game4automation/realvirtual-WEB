// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { BootContext } from './boot-context';
import { whenUsageGranted } from '../core/hmi/usage-gate';
import { initTestRunner } from '../rv-test-runner';

export async function bootDev(ctx: BootContext) {
  const { perfMode, viewer } = ctx;
  // --- Dev-only: Inspector building-block gallery (plan-510, DESIGN.md) ---
  // `?rvDev=inspector-gallery` on the dev server. The statically false
  // `import.meta.env.DEV` of a production build drops this branch, the dynamic
  // import and its chunk (tests/inspector-gallery-gate.node.test.ts).
  if (import.meta.env.DEV && new URLSearchParams(location.search).get('rvDev') === 'inspector-gallery') {
    void import('../core/hmi/dev/mount-inspector-gallery').then((m) => m.mountInspectorGallery());
  }

  // --- Dev-only: test runner + debug endpoint ---
  if (import.meta.env.DEV) {
    void whenUsageGranted().then(() => initTestRunner());
    // The React dev build's performance track fills the unbounded User-Timing buffer with one
    // `performance.measure` (+ props diff) per re-rendered component; a long dev session with a
    // busy panel grew the renderer by 0.2 GB/min (2026-11-03). Dev only: production has no track.
    // `?rvKeepMeasures=1` keeps the buffer intact for a session that reads it (profiling).
    if (!new URLSearchParams(location.search).has('rvKeepMeasures')) {
      const { installUserTimingGuard } = await import('../core/engine/perf/rv-user-timing-guard');
      installUserTimingGuard({ onClear: dropped => console.debug(`[rv-dev] cleared ${dropped} React performance measures (User-Timing buffer guard; ?rvKeepMeasures=1 keeps them)`) });
    }
    // NOT under `?perf` (plan-465 fix 2026-09-06): DebugEndpointPlugin walks
    // every drive/sensor/surface/signal once a second, `serializeProps`-es the
    // lot and POSTs it to Vite. On the synthetic line (216 sensors + 216
    // surfaces) that measured ~14 % of CPU and produced fetch stalls INSIDE the
    // observation window — the harness was largely profiling its own telemetry.
    // Removing it took frame p50 at 100 MUs from ~45 ms to ~22 ms. Every perf
    // report records `debugPlugins: 'off'` so a run can never be misread as
    // having measured the normal dev configuration.
    if (!perfMode) {
      const { DebugEndpointPlugin } = await import('../plugins/debug-endpoint-plugin');
      viewer.use(new DebugEndpointPlugin(), 'core');
    }

    // --- Dev-only: expose window.__rvInstruction for Playwright E2E + manual QA ---
    const instrStore = await import('../core/hmi/instruction-store');
    (window as unknown as { __rvInstruction?: unknown }).__rvInstruction = {
      show: instrStore.showInstruction,
      hide: instrStore.hideInstruction,
      clearBySource: instrStore.clearBySource,
      list: instrStore.getInstructions,
    };

    // --- Dev-only: large-scale performance harness (plan-465) ---
    // Three globals, all driven by scripts/perf-*.mjs through page.evaluate:
    //   window.__rvSyntheticLine — build/dispose the parameterised line
    //   window.__rvPerfProbe     — per-frame / per-step probe + report
    //   window.__rvSyntheticLoad — in-browser signal-load generator
    // They live behind this DEV guard (and are reached from PerfTestPlugin via
    // globalThis, never by import), so the perf harness is 0 KB in production.
    {
      const { installSyntheticLineHook } = await import('../core/engine/perf/rv-synthetic-line');
      const { RVPerfProbe } = await import('../core/engine/perf/rv-perf-probe');

      installSyntheticLineHook({
        get scene() { return viewer.scene; },
        get transportManager() { return viewer.transportManager!; },
        get signalStore() { return viewer.signalStore!; },
        get drives() { return viewer.drives; },
        fixedTimeStep: viewer.loop.fixedTimeStep,
      });

      // plan-469: the A/B prototype switches that live below the transport
      // manager (`RVMovingUnit.updateAABB`, `MUInstancePool`). Dev-only, both
      // false until `?proto=walk,bounds` arms them.
      const { rvProtoFlags } = await import('../core/engine/rv-mu');
      (window as unknown as { __rvProtoFlags?: unknown }).__rvProtoFlags = rvProtoFlags;

      // The Object3D CONSTRUCTOR, for the probe's world-matrix wrappers. Taken
      // via a dynamic import inside the DEV guard so `main.ts` keeps no
      // top-level three.js import.
      const { Object3D: PerfObject3D } = await import('three');

      const probe = new RVPerfProbe();
      (window as unknown as { __rvPerfProbe?: unknown }).__rvPerfProbe = {
        instance: probe,
        // plan-469 `?hooks=off`: leave the manager's region hooks null (the
        // production state) so the run prices the instrumentation by difference.
        get regionHooksEnabled() { return probe.regionHooksEnabled; },
        set regionHooksEnabled(v: boolean) { probe.regionHooksEnabled = v; },
        start: () => probe.start({
          loop: viewer.loop,
          transport: viewer.transportManager,
          // plan-469 Phase 0d: the live renderer (main/shadow pass split) and the
          // Object3D constructor (world-matrix counters). Both are handed IN so
          // the probe module keeps its zero three.js dependency; both are only
          // touched while `regionHooksEnabled` is true, so `?hooks=off` is still
          // the untouched production frame.
          renderer: (viewer as unknown as { renderer?: unknown }).renderer as never,
          object3D: PerfObject3D as unknown as { prototype: Record<string, unknown> },
          rendererInfo: () => viewer.getRendererInfo(),
          signalStats: () => viewer.signalStore!.stats(),
          readSignal: (name: string) => viewer.signalStore?.get(name),
        }),
        stop: () => probe.stop(),
        reset: () => probe.reset(),
        markGc: (on: boolean) => probe.markGc(on),
        setHeapUsed: (bytes: number | undefined) => probe.setHeapUsed(bytes),
        report: () => probe.report(),
        reportJSON: () => probe.reportJSON(),
        samples: () => probe.samples(),
      };

      const { SyntheticLoadInterface } = await import('../interfaces/synthetic-load-interface');
      let loadIface: InstanceType<typeof SyntheticLoadInterface> | null = null;
      (window as unknown as { __rvSyntheticLoad?: unknown }).__rvSyntheticLoad = {
        async start(cfg: Record<string, unknown> = {}) {
          if (loadIface) loadIface.dispose();
          loadIface = new SyntheticLoadInterface();
          loadIface.configure(cfg);
          viewer.use(loadIface, 'core');
          const { INTERFACE_DEFAULTS } = await import('../interfaces/interface-settings-store');
          await loadIface.connect({ ...INTERFACE_DEFAULTS, autoConnect: false });
        },
        stop() { loadIface?.dispose(); loadIface = null; },
        stats: () => loadIface?.stats() ?? null,
      };
    }

    // --- Dev-only: MU compute-transform spike benchmark (plan-271 Phase 4) ---
    // Installed LAST: its module graph reaches the WebGPU/TSL material factory,
    // which a cold Vite dev server needs tens of seconds to transform. Anything
    // installed after it would be unavailable for that whole window (plan-465).
    // window.__rvMuComputeBench(counts?, frames?) — driven by
    // scripts/mu-compute-bench.mjs (headed Chromium, real GPU).
    const { installMuComputeBench } = await import('../core/engine/rv-mu-compute-bench');
    installMuComputeBench(viewer);
  }

}
