// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import type { Object3D } from 'three';
import type { RVViewer } from '../core/rv-viewer';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import type { LoadResult } from '../core/engine/rv-scene-loader';
import { getComponentInstances } from '../core/engine/rv-component-registry';
import {
  createMUDataHooks, MUDataStore, RVMUData, hasMUDataLabelTemplates, subscribeMUDataLabelTemplates,
} from '../core/engine/rv-mu-data';
import type { MUDataConfig } from '../core/engine/rv-mu-data';
import {
  MUDataWriterRuntime, installMUDataWriterRuntime, uninstallMUDataWriterRuntime,
} from '../core/engine/rv-mu-data-writer';
import {
  BarcodeReaderRuntime, installBarcodeReaderRuntime, uninstallBarcodeReaderRuntime,
} from '../core/engine/rv-barcode-reader';
import { emitLogicalSpawn, installMuLifecycleHooks, uninstallMuLifecycleHooks } from '../core/engine/rv-mu-lifecycle-hooks';
import type { MuLifecycleHooks } from '../core/engine/rv-mu-lifecycle-hooks';
import { clearProblem, reportProblem } from '../core/hmi/problems-store';
import { MUDataLabelPool } from '../core/engine/rv-mu-data-label-pool';
import { muDataIdOf } from '../core/engine/rv-mu-data-access';
import type { RVMovingUnit, InstancedMovingUnit } from '../core/engine/rv-mu';
import { MUDataInspectorSection } from '../core/hmi/MUDataInspectorSection';
import { registerInspectorSection } from '../core/hmi/rv-inspector-section-registry';
import {
  isOverlayVisible, subscribeOverlayVisibility, registerOverlayProducer, unregisterOverlayProducer,
} from '../core/overlay-visibility-store';

import type { UISlotEntry } from '../core/rv-ui-plugin';
import { TOOL_GROUP } from '../core/hmi/button-panel-sections';
import { MUDataLabelsButton } from './mu-data-labels-button';
import { registerMUDataFieldRenderers } from '../core/hmi/rv-mu-data-field-renderers';
import { installMUDataFacade, releaseMUDataFacades } from '../core/facades/mu-data-facade';
import { MUDataTextRoutes } from '../core/engine/rv-mu-data-text-routes';
import type { SignalStore } from '../core/engine/rv-signal-store';

// Inspector presentation of the stations (plan-2396); registered when the feature loads.
registerMUDataFieldRenderers();
installMUDataFacade();

export const MU_DATA_PLUGIN_ID = 'mu-data-runtime';
export const MU_DATA_DES_UNSUPPORTED_CODE = 'mu-data-des-stations-unsupported';
let desStationsForTests = false;

/** Test seam only; set before preparing a fresh run. */
export function setMUDataDESStationsForTests(enabled: boolean): void { desStationsForTests = enabled; }

/** Future stations/commands obtain this handle only after ensuring the feature. */
export interface MUDataHandle {
  readonly store: MUDataStore;
  readonly active: boolean;
  readonly documentsActive: boolean;
  readonly stationsActive: boolean;
  textLimit(instance: object, field: string, store: SignalStore): number | undefined;
}

/** Body imports register MUData, MUDataWriter and BarcodeReader before construction. */
export function activate(viewer: RVViewer): void {
  if (!viewer.getPlugin(MU_DATA_PLUGIN_ID)) viewer.use(new MUDataPlugin(), 'core');
}

export function getMUDataHandle(viewer: Pick<RVViewer, 'getPlugin'>): MUDataHandle | null {
  return viewer.getPlugin<MUDataPlugin>(MU_DATA_PLUGIN_ID)?.handle ?? null;
}

function resolveTemplate(node: Object3D): MUDataConfig | null {
  // Prefer the applied component (including edits); templates can carry other components too.
  const components = getComponentInstances(node);
  for (let i = 0; i < components.length; i++) {
    if (components[i] instanceof RVMUData) return components[i] as RVMUData;
  }
  return node.userData.realvirtual?.MUData ?? null;
}

/** Hook/listener ownership is the feature lifetime; model clear releases its data. */
export class MUDataPlugin implements RVViewerPlugin {
  readonly id = MU_DATA_PLUGIN_ID;
  readonly core = true;
  readonly slots: UISlotEntry[] = [
    { slot: 'button-group', component: MUDataLabelsButton, order: 54, group: TOOL_GROUP.view, visibilityRule: {} },
  ];
  readonly handle: MUDataHandle;
  private readonly store = new MUDataStore(visit => this.eachMU(mu => visit(muDataIdOf(mu))));
  private readonly hooks: MuLifecycleHooks;
  private readonly writers: MUDataWriterRuntime;
  private readonly readers: BarcodeReaderRuntime;
  private desCode: typeof import('./mu-data-des') | null = null;
  private des: import('./mu-data-des').MUDataDES | null = null;
  private context: PluginContext | null = null;
  private offs: Array<() => void> = [];
  private installed = false;
  private stationsResetting = false;
  private runId: string | null = null;
  private problemId: string | null = null;
  private labels: MUDataLabelPool | null = null;
  private selectedNodes: readonly Object3D[] = [];
  private hoveredNode: Object3D | null = null;
  private readonly eachMU = (visit: (mu: RVMovingUnit | InstancedMovingUnit) => void): void => {
    this.context?.transport?.forEachMU(visit);
  };
  private readonly reinitializePreplaced = (mu: RVMovingUnit | InstancedMovingUnit): void => {
    if (!mu.isInstanced && mu.preplaced) emitLogicalSpawn(this.context!.events, mu, mu.node);
  };

  constructor() {
    const hooks = createMUDataHooks(this.store, resolveTemplate);
    this.hooks = {
      onLogicalSpawn: (mu, template) => {
        if (this.continuousActive()) hooks.onLogicalSpawn!(mu, template);
      },
      onLogicalConsume: mu => { if (this.continuousActive()) hooks.onLogicalConsume!(mu); },
      onSimReset: () => { if (this.continuousActive()) hooks.onSimReset!(); },
    };
    const owner = this;
    const textRoutes = new MUDataTextRoutes();
    this.handle = { store: this.store, get active() { return owner.stationsActive() && !owner.stationsResetting; },
      get documentsActive() { return owner.documentsActive() && !owner.stationsResetting; }, get stationsActive() { return owner.stationsActive() && !owner.stationsResetting; },
      textLimit: (instance, field, store) => textRoutes.limit(this.context?.signalBindings, store, instance, field) };
    const stationHandle = { store: this.store, get active() { return owner.stationsActive() && !owner.stationsResetting; },
      textLimit: this.handle.textLimit };
    this.writers = new MUDataWriterRuntime(stationHandle, () => this.context?.simulationTime);
    this.readers = new BarcodeReaderRuntime(stationHandle);
  }

  init(_viewer: RVViewer, context?: PluginContext): void {
    if (!context) throw new Error('MU data requires a PluginContext');
    this.context = context;
    // Infrastructure only: no model scan in init (plugins 3). The hooks must be
    // ready before the loader emits the first preplaced MU's logical spawn.
    this.install();
  }

  private documentsActive(): boolean {
    return this.installed;
  }

  private stationsActive(): boolean {
    return this.continuousActive() || (this.installed && desStationsForTests && this.des?.stationsPrepared === true);
  }

  private continuousActive(): boolean {
    return this.installed && this.context?.simulationMode === 'continuous' && !this.des?.stationsPrepared;
  }

  private install(): void {
    if (this.installed || !this.context) return;
    this.installed = true;
    this.stationsResetting = true;
    this.writers.resume();
    this.readers.resume();
    this.endStationReset();
    installMUDataWriterRuntime(this.context.events, this.writers);
    installBarcodeReaderRuntime(this.context.events, this.readers);
    installMuLifecycleHooks(this.context.events, this.hooks);
    const events = this.context.events;
    // The overlay category is present only while a live template has labels
    // (component lifecycle drives it, placements included; no scan).
    let producing = false;
    const syncProducer = (): void => {
      const want = hasMUDataLabelTemplates();
      if (want === producing) return;
      producing = want;
      if (want) registerOverlayProducer('mu-data-labels');
      else unregisterOverlayProducer('mu-data-labels');
    };
    syncProducer();
    this.offs = [
      subscribeMUDataLabelTemplates(syncProducer),
      () => { if (producing) { producing = false; unregisterOverlayProducer('mu-data-labels'); } },
      registerInspectorSection(events, ({ node }) => createElement(MUDataInspectorSection, {
        node, store: this.store, eachMU: this.eachMU,
      }), { runtimeCopy: true }),
      subscribeOverlayVisibility(() => {
        this.labels?.setEnabled(isOverlayVisible('mu-data-labels'));
        this.context?.overlay?.markDirty();
      }),
      events.on('selection-changed', snapshot => {
        this.selectedNodes = snapshot.nodes;
        this.context?.overlay?.markDirty();
      }),
      events.on('object-hover', hit => {
        this.hoveredNode = hit?.node ?? null;
        this.context?.overlay?.markDirty();
      }),
      events.on('object-unhover', () => {
        this.hoveredNode = null;
        this.context?.overlay?.markDirty();
      }),
      // Sensor feedback refresh during reset also emits MU-enter events. They
      // establish occupancy, preserving defaults and CounterStart until reset ends.
      events.on('simulation-reset', () => this.beginStationReset()),
      events.on('simulation-reset-complete', () => this.endStationReset()),
      events.on('simulation-tick-start', () => { if (this.continuousActive()) this.writers.update(); }),
      events.on('simulation-run-started', ({ runId }) => this.startRun(runId)),
      events.on('simulation-run-ending', ({ runId, status }) => {
        if (runId === this.runId && status !== 'completed') this.clearRun();
      }),
      events.on('simulation-mode-changed', () => {
        if (this.context?.simulationMode === 'des' && this.des?.stationsPrepared) return;
        // Notification follows the kernel commit. Feedback listeners must not
        // start station work while the preplaced data is being initialized.
        this.beginStationReset();
        try {
          if (this.context?.simulationMode === 'continuous') {
            this.store.clear();
            this.clearRun();
            this.eachMU(this.reinitializePreplaced);
          } else if (!this.des) {
            // DES without the run participant holds no documents (same rule as startRun).
            this.store.clear();
          }
        } finally {
          this.endStationReset();
        }
      }),
      events.on('model-cleared', () => this.clearModel()),
      events.on('plugins-changed', ({ id, kind }) => {
        if (['disabled', 'user-disabled', 'removed'].includes(kind)) this.store.releaseDeclarations(`plugin:${id}`);
      }),
      this.context.registerRunPreparation?.(MU_DATA_PLUGIN_ID, {
        preload: async () => { this.desCode = await import('./mu-data-des'); },
        prepare: run => {
          if (!this.desCode) throw new Error('MU data DES code was not preloaded');
          this.des ??= new this.desCode.MUDataDES(this.context!, this.store, resolveTemplate,
            () => desStationsForTests ? { writers: this.writers, readers: this.readers } : null);
          this.des.prepare(run);
        },
      }) ?? (() => {}),
    ];
  }

  private beginStationReset(): void {
    this.stationsResetting = true;
    this.writers.beginReset();
    this.readers.beginReset();
  }

  private endStationReset(): void {
    this.writers.endReset();
    this.readers.endReset();
    this.stationsResetting = false;
  }

  // Read run state only at lifecycle boundaries, including retroactive delivery
  // when activation happened during an existing DES run. No scene traversal.
  onModelLoaded(_result: LoadResult): void { this.syncRun(); }
  onActivate(): void { this.install(); this.syncRun(); }
  onModelCleared(): void { this.releaseComponents(); this.clearModel(); }

  // Read the completed sensor detection for this fixed simulation step.
  onFixedUpdatePost(dt: number): void { if (this.continuousActive()) this.readers.update(dt); }

  // Prepare the overlay before the viewer makes its render decision (also for
  // paused scenes and render strategies). No model scan or visual work in init.
  onBeforeFrame(): void {
    if (!this.continuousActive() || !this.context) return;
    // The facade reattaches its root if a model load replaced the scene.
    const root = this.context.overlay.scene;
    if (!this.labels) {
      this.labels = new MUDataLabelPool(this.store, root,
        () => this.context?.overlay.markDirty(), isOverlayVisible('mu-data-labels'));
    }
    const hoveredNode = this.context.overlay.hoveredNode;
    this.labels.setFocus(this.context.overlay.selectedNodes ?? this.selectedNodes,
      hoveredNode === undefined ? this.hoveredNode : hoveredNode, this.context.overlay.hoveredMUId ?? null);
    this.labels.update(this.eachMU, this.context.overlay.camera(), this.context.overlay.domElement?.clientHeight ?? 0);
  }

  private syncRun(): void {
    if (!this.installed || this.context?.simulationMode !== 'des') return;
    const runId = this.context.activeSimulationRunId;
    if (runId) this.startRun(runId);
  }

  private startRun(runId: string): void {
    if (this.runId === runId) return;
    this.clearRun();
    if (!this.des) this.store.clear();
    this.runId = runId;
    if (desStationsForTests && this.des?.stationsPrepared) return;
    this.problemId = `${MU_DATA_DES_UNSUPPORTED_CODE}:${runId}`;
    reportProblem({
      id: this.problemId, code: MU_DATA_DES_UNSUPPORTED_CODE, severity: 'warning',
      title: 'MU data stations are unavailable in DES',
      detail: `MUDataWriter and BarcodeReader are inactive in DES run ${runId}. MU data documents remain available.`,
    });
  }

  private clearRun(): void {
    if (this.problemId) clearProblem(this.problemId);
    this.problemId = null;
    this.runId = null;
  }

  private clearModel(): void {
    this.des?.dispose(); this.des = null;
    if (this.context) releaseMUDataFacades(this.context.events);
    this.selectedNodes = [];
    this.hoveredNode = null;
    this.labels?.dispose(); this.labels = null;
    this.context?.overlay?.release();
    this.store.clearModel(); this.clearRun();
  }

  private releaseComponents(): void {
    this.writers.clear();
    this.readers.clear();
    // The viewer does not dispose ordinary components on a model switch.
    // Release validation/conflict entries while this registry is still live.
    this.context?.nodes?.forEachNode((_path, node) => {
      const components = getComponentInstances(node);
      for (let i = 0; i < components.length; i++) {
        if (components[i] instanceof RVMUData) (components[i] as RVMUData).dispose();
      }
    });
  }

  onDeactivate(): void {
    this.installed = false;
    this.writers.suspend();
    this.readers.suspend();
    if (this.context) uninstallMuLifecycleHooks(this.context.events, this.hooks);
    for (const off of this.offs) off();
    this.offs = [];
    this.clearModel();
  }

  dispose(): void {
    this.releaseComponents(); this.onDeactivate();
    if (this.context) uninstallMUDataWriterRuntime(this.context.events, this.writers);
    if (this.context) uninstallBarcodeReaderRuntime(this.context.events, this.readers);
    this.context = null;
  }
}
