// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { RVLoadStack, subscribeLoadStackTemplates } from '../core/engine/rv-load-stack';
import type { InstancedMesh, Object3D } from 'three';
import type { RVViewer } from '../core/rv-viewer';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import { clearProblem, reportProblem } from '../core/hmi/problems-store';
import { getComponentInstances } from '../core/engine/rv-component-registry';
import { getMuSource, RVSource } from '../core/engine/rv-source';
import {
  installMuLifecycleHooks, uninstallMuLifecycleHooks,
  type LogicalMU, type MuLifecycleHooks,
} from '../core/engine/rv-mu-lifecycle-hooks';
import { LoadStackTemplateView, disposeLoadStackMesh, loadStackSourceInTemplate, loadStackSourceUnreadable } from '../core/engine/rv-load-stack-view';
import { registerLazyInspectorSection } from '../core/hmi/rv-inspector-section-store';

export const LOAD_STACK_PLUGIN_ID = 'load-stack-runtime';
export const LOAD_STACK_NEEDS_MU_DATA = 'load-stack-needs-mu-data';
let nextProblemId = 0;

/** Await the dependency before installing the per-viewer runtime; retry is idempotent. */
export async function activate(viewer: RVViewer): Promise<void> {
  if (viewer.getPlugin(LOAD_STACK_PLUGIN_ID)) return;
  try {
    await viewer.features.ensure('mu-data', 'component:LoadStack');
  } catch {
    // The component remains authorable without the optional data feature.
    // Its runtime reports one actionable problem and draws nothing.
  }
  if (!viewer.getPlugin(LOAD_STACK_PLUGIN_ID)) viewer.use(new LoadStackPlugin(), 'core');
}

interface TemplateState {
  root: Object3D;
  config: RVLoadStack;
  view: LoadStackTemplateView | null;
  ids: Set<number>;
  rebuild: boolean;
  attempted: boolean;
  sourceFailed: boolean;
  off: () => void;
}
interface LoadState {
  mu: LogicalMU;
  root: Object3D;
  templates: TemplateState[];
  meshes: Map<TemplateState, InstancedMesh>;
  sourceOffs: Map<TemplateState, () => void>;
}
const DATA_FIELDS = new Set(['CountPath', 'ItemsPath', 'KeyPath', 'Colors', 'DefaultColor']);

/** Logical MU hooks own per-MU keys; only dirty keys do work at the frame boundary.
 * Each template owns the shared geometry, materials and fixed grid placements.
 */
export class LoadStackPlugin implements RVViewerPlugin {
  readonly id = LOAD_STACK_PLUGIN_ID;
  readonly core = true;
  private context: PluginContext | null = null;
  private problemId: string | null = null;
  private installed = false;
  private resetting = false;
  private generation = 0;
  private dependencyMode: 'continuous' | 'des' | null = null;
  private offData: (() => void) | null = null;
  private offs: Array<() => void> = [];
  private readonly templates = new Map<Object3D, TemplateState[]>();
  private emptyTemplates = new WeakSet<Object3D>();
  private readonly sourceProblems = new Map<Object3D, string>();
  private readonly unreadableSources = new Set<TemplateState>();
  private readonly loads = new Map<number, LoadState>();
  private readonly dirty = new Set<number>();
  private readonly changedTemplates = new Set<TemplateState>();
  private readonly hooks: MuLifecycleHooks = {
    onLogicalSpawn: (mu, template) => this.spawn(mu, template),
    onLogicalConsume: mu => this.consume(mu.id),
    onSimReset: () => this.clearLoads(),
  };

  init(_viewer: RVViewer, context?: PluginContext): void {
    if (!context) throw new Error('Load stack requires a PluginContext');
    this.context = context;
    // Infrastructure only. Existing MUs are considered after scene readiness.
    this.install();
  }

  private install(): void {
    if (this.installed || !this.context) return;
    this.installed = true;
    this.dependencyMode = this.context.simulationMode;
    installMuLifecycleHooks(this.context.events, this.hooks);
    this.offs = [
      subscribeLoadStackTemplates((config, disposed) => this.templateComponentChanged(config, disposed)),
      registerLazyInspectorSection(this.context.events, () => import('../core/hmi/rv-load-stack-clone-section'), { runtimeCopy: true }),
      this.context.events.on('model-cleared', () => this.clearModel()),
      // Documents are rebuilt by logical spawn hooks in an unspecified listener order.
      this.context.events.on('simulation-reset', () => {
        this.resetting = true;
        this.generation++; // Invalidate any scene-ready work queued before the reset.
      }),
      this.context.events.on('simulation-reset-complete', () => {
        this.resetting = false;
        this.restoreAfterReady();
      }),
      // MU data may re-emit preplaced spawns inside its own mode-change reset.
      // Scene readiness resumes after every synchronous mode listener has settled.
      this.context.events.on('simulation-mode-changed', () => this.restoreAfterReady()),
      this.context.events.on('component-field-changed', ({ nodePath, componentType, fieldName }) => {
        if (!/^LoadStack(?:_\d+)?$/.test(componentType)) return;
        const node = this.context?.nodes?.getNode(nodePath);
        for (const states of this.templates.values()) for (const state of states) {
          if (state.config.node === node) state.config.reapplyConfig(fieldName);
        }
      }),
      this.context.events.on('layout-content-removed', ({ root }) => {
        for (const [node, states] of this.templates) {
          for (let n: Object3D | null = node; n; n = n.parent) {
            if (n !== root) continue;
            for (const state of [...states]) this.releaseTemplate(state);
            this.templates.delete(node);
            break;
          }
        }
      }),
      this.context.events.on('plugins-changed', ({ id }) => {
        if (id !== 'mu-data-runtime') return;
        // Facade subscriptions are released by the dependency on disable as well.
        this.offData?.(); this.offData = null;
        if (this.resetting) return; // Reconcile the dependency after reset completes.
        if (this.checkDependency()) this.restoreAfterReady();
        else this.clearModel(false);
      }),
    ];
    this.checkDependency();
  }

  private checkDependency(): boolean {
    if (this.resetting) return false;
    const data = this.context?.muData;
    if (data?.active) {
      this.clearProblem();
      this.offData ??= data.onChange(change => {
        if (change.changed && this.loads.get(change.id)?.templates.length) this.dirty.add(change.id);
      });
      return true;
    }
    if (!this.context || this.problemId) return false;
    // A mode commit can close the document gate inside a nested logical spawn.
    // The mode event's scene-ready continuation makes the settled check below.
    if (data && this.context.simulationMode !== this.dependencyMode) return false;
    this.problemId = `${LOAD_STACK_NEEDS_MU_DATA}:${nextProblemId++}`;
    reportProblem({
      id: this.problemId, code: LOAD_STACK_NEEDS_MU_DATA, severity: 'warning',
      title: 'Load stack requires MU data',
      detail: 'Enable the mu-data feature to draw the load from MU data.',
    });
    return false;
  }

  private spawn(mu: LogicalMU, root: Object3D): void {
    // Preplaced carriers use their own node as the template (R2-3).
    // DES materialisation remains a separate step (2.9).
    if (!this.installed || mu.isInstanced || (!this.resetting && !this.checkDependency())) return;
    this.consume(mu.id);
    const states = this.ensureTemplate(root);
    if (!states.length) return;
    const sourceOffs = new Map<TemplateState, () => void>();
    this.loads.set(mu.id, { mu, root, templates: [...states], meshes: new Map(), sourceOffs });
    for (const state of states) {
      state.ids.add(mu.id);
      sourceOffs.set(state, state.config.bindCloneSource(mu.node, root));
    }
    // Remember reset spawns without consulting their not-yet-restored documents.
    if (!this.resetting && states.length) this.dirty.add(mu.id);
  }

  private ensureTemplate(root: Object3D): TemplateState[] {
    let states = this.templates.get(root);
    if (!states && !this.emptyTemplates.has(root)) {
      states = [];
      root.traverse(node => {
        for (const config of getComponentInstances(node)) {
          if (!(config instanceof RVLoadStack)) continue;
          states!.push(this.createTemplateState(root, config));
        }
      });
      if (states.length) this.templates.set(root, states);
      else this.emptyTemplates.add(root);
      this.refreshSourceProblem(root);
    }
    return states ?? [];
  }

  private createTemplateState(root: Object3D, config: RVLoadStack): TemplateState {
    const state: TemplateState = { root, config, view: null, ids: new Set(), rebuild: false,
      attempted: false, sourceFailed: false, off: () => {} };
    state.off = config.subscribeChanges((field, disposed) => {
      if (disposed) { this.releaseTemplate(state); return; }
      state.rebuild ||= !field || !DATA_FIELDS.has(field);
      if (!state.view) state.rebuild = true;
      this.changedTemplates.add(state);
      for (const id of state.ids) this.dirty.add(id);
    });
    return state;
  }

  /** Component lifecycle updates only cached ancestors; no subtree scan or frame work. */
  private templateComponentChanged(config: RVLoadStack, disposed: boolean): void {
    for (let root: Object3D | null = config.node; root; root = root.parent) {
      let states = this.templates.get(root);
      if (!states && !this.emptyTemplates.has(root)) continue;
      const previous = states?.find(state => state.config === config);
      if (disposed) {
        if (previous) this.releaseTemplate(previous);
        continue;
      }
      if (previous) continue;
      this.emptyTemplates.delete(root);
      if (!states) { states = []; this.templates.set(root, states); }
      const state = this.createTemplateState(root, config); states.push(state);
      for (const [id, load] of this.loads) {
        if (load.root !== root) continue;
        load.templates.push(state); state.ids.add(id);
        load.sourceOffs.set(state, config.bindCloneSource(load.mu.node, root));
        this.dirty.add(id);
      }
      // Negative cache hits allocate no per-MU state. Discover those live MUs
      // only at this component lifecycle boundary when their first stack arrives.
      this.context?.transport?.forEachMU(mu => {
        if (mu.isInstanced || this.loads.has(mu.id) || mu.logicalLifecycleEnded) return;
        if ((mu.preplaced ? mu.node : getMuSource(mu)?.muTemplate) === root) this.spawn(mu, root);
      });
      this.refreshSourceProblem(root);
    }
  }

  onBeforeFrame(): void {
    if (!this.installed || this.resetting || !this.context?.muData?.active) return;
    // Only sources with buffers in flight need polling; clones share this one check.
    for (const state of this.unreadableSources) {
      if (loadStackSourceUnreadable(state.config.CartonMesh)) continue;
      state.rebuild = true; this.changedTemplates.add(state);
      for (const id of state.ids) this.dirty.add(id);
    }
    if (this.dirty.size === 0 && this.changedTemplates.size === 0) return;
    let changed = false;
    for (const state of this.changedTemplates) {
      if (state.rebuild) {
        for (const id of state.ids) {
          const load = this.loads.get(id);
          const mesh = load?.meshes.get(state);
          if (mesh) { disposeLoadStackMesh(mesh); load!.meshes.delete(state); }
        }
        state.view?.dispose(); state.view = null; state.rebuild = false;
        state.attempted = false; state.sourceFailed = false;
      } else state.view?.configureData();
      this.refreshSourceProblem(state.root);
    }
    this.changedTemplates.clear();
    for (const id of this.dirty) {
      const load = this.loads.get(id);
      if (!load) continue;
      const document = this.context.muData.get(id, '') ?? {};
      for (const state of load.templates) {
        if (!state.view && !state.attempted) {
          // Record BEFORE construction: a failure never retries on every dirty frame/clone.
          state.attempted = true;
          try {
            state.view = new LoadStackTemplateView(state.config, state.root);
            state.sourceFailed = state.view.sourceUnreadable;
          } catch {
            state.sourceFailed = !!state.config.CartonMesh;
          }
          this.refreshSourceProblem(state.root);
        }
        if (!state.view) continue;
        let mesh = load.meshes.get(state);
        if (!mesh) {
          mesh = state.view.createMesh(load.mu.node, (hull, owner) => this.context!.overlay.pickHull(hull, owner));
          load.meshes.set(state, mesh);
        }
        state.view.update(mesh, document);
        changed = true;
      }
    }
    this.dirty.clear();
    // OverlayFacade.markDirty delegates to viewer.markRenderDirty; no viewer access.
    if (changed) this.context.overlay.markDirty();
  }

  private consume(id: number): void {
    const load = this.loads.get(id);
    if (!load) return;
    for (const mesh of load.meshes.values()) disposeLoadStackMesh(mesh);
    for (const off of load.sourceOffs.values()) off();
    for (const state of [...load.templates]) {
      state.ids.delete(id);
      // A preplaced MU's node is its private template. Consumption retires that
      // owner as well as the per-MU instance buffers; a reset rescans it on spawn.
      if (state.root === load.mu.node && state.ids.size === 0) this.releaseTemplate(state);
    }
    // Retiring drawing state did not dispose the preplaced node's components.
    // A reset or repeated logical spawn must discover those components again.
    if (load.root === load.mu.node) this.emptyTemplates.delete(load.root);
    this.loads.delete(id); this.dirty.delete(id);
    this.context?.overlay.markDirty();
  }

  /** One finding per template, independent of the number of live MU clones. */
  private refreshSourceProblem(root: Object3D): void {
    const states = this.templates.get(root) ?? [];
    for (const state of states) {
      if (loadStackSourceInTemplate(state.config.CartonMesh, root) &&
          loadStackSourceUnreadable(state.config.CartonMesh)) this.unreadableSources.add(state);
      else this.unreadableSources.delete(state);
    }
    const invalid = states.find(state => state.config.CartonMesh &&
      (!(state.config.CartonMesh as Object3D & { isMesh?: boolean }).isMesh ||
        !loadStackSourceInTemplate(state.config.CartonMesh, root) ||
        this.unreadableSources.has(state) || state.sourceFailed));
    const previous = this.sourceProblems.get(root);
    if (!invalid) {
      if (previous) clearProblem(previous);
      this.sourceProblems.delete(root);
      return;
    }
    const unreadable = loadStackSourceInTemplate(invalid.config.CartonMesh, root) &&
      (this.unreadableSources.has(invalid) || invalid.sourceFailed);
    const code = unreadable ? 'load-stack-carton-source-unreadable' : 'load-stack-carton-source-not-mesh';
    const id = previous?.startsWith(`${code}:`) ? previous : `${code}:${nextProblemId++}`;
    if (previous && previous !== id) clearProblem(previous);
    this.sourceProblems.set(root, id);
    reportProblem({
      id, code: unreadable ? 'load-stack-carton-source-unreadable' : 'load-stack-carton-source-not-mesh', severity: 'warning',
      title: unreadable ? 'Load stack carton source cannot be read' : 'Load stack carton source is not usable',
      detail: unreadable
        ? 'The carton source mesh is part of the drawn model and its CPU geometry cannot be read. Use a mesh that is switched off in the model as LoadStack.CartonMesh. Cartons use the default box from CartonSize until the source is usable.'
        : 'Set LoadStack.CartonMesh to a mesh node inside the load unit to use its geometry and material instead of the fallback box. For a Primitive, select _Shape/ShapeMesh, not the Primitive node. Changing dimensions or running editor.regeneratePrimitive replaces that body and loses the reference; prefer ordinary mesh geometry for a stable source.',
      nodePath: this.context?.nodes?.getPathForNode(invalid.config.CartonMesh!) ?? undefined,
      componentType: 'LoadStack',
    });
  }

  private clearLoads(): void {
    for (const id of this.loads.keys()) this.consume(id);
    this.dirty.clear();
  }

  private releaseTemplate(state: TemplateState): void {
    for (const id of state.ids) {
      const load = this.loads.get(id);
      const mesh = load?.meshes.get(state);
      if (mesh) { disposeLoadStackMesh(mesh); load!.meshes.delete(state); }
      if (load) {
        load.sourceOffs.get(state)?.(); load.sourceOffs.delete(state);
        load.templates = load.templates.filter(candidate => candidate !== state);
      }
    }
    state.ids.clear(); state.off(); state.view?.dispose(); state.view = null;
    this.changedTemplates.delete(state);
    this.unreadableSources.delete(state);
    const states = this.templates.get(state.root);
    if (states) {
      const index = states.indexOf(state); if (index >= 0) states.splice(index, 1);
      if (!states.length) { this.templates.delete(state.root); this.emptyTemplates.add(state.root); }
    }
    this.refreshSourceProblem(state.root);
    this.context?.overlay.markDirty();
  }

  private clearModel(clearProblem = true): void {
    // Model unload/deactivation also end an aborted reset that emits no completion.
    this.resetting = false;
    this.generation++;
    this.offData?.(); this.offData = null;
    this.clearLoads();
    for (const states of this.templates.values()) for (const state of [...states]) this.releaseTemplate(state);
    this.templates.clear(); this.changedTemplates.clear();
    this.emptyTemplates = new WeakSet();
    if (clearProblem) this.clearProblem();
  }

  private restoreAfterReady(): void {
    if (!this.installed || !this.context) return;
    const generation = ++this.generation;
    void this.context.whenSceneReady().then(() => {
      if (!this.installed || generation !== this.generation) return;
      this.dependencyMode = this.context!.simulationMode;
      if (!this.checkDependency()) return;
      // Includes preplaced MUs tracked during reset; all completion listeners have run.
      for (const [id, load] of this.loads) if (load.templates.length) this.dirty.add(id);
      // A source template must report invalid geometry even before its first spawn.
      this.context?.nodes?.forEachNode((_path, node) => {
        for (const component of getComponentInstances(node)) {
          if (component instanceof RVSource && component.muTemplate) this.ensureTemplate(component.muTemplate);
        }
      });
      this.context?.transport?.forEachMU(mu => {
        if (this.loads.has(mu.id) || mu.logicalLifecycleEnded) return;
        const template = !mu.isInstanced && mu.preplaced ? mu.node : getMuSource(mu)?.muTemplate;
        if (template) this.spawn(mu, template);
      });
    });
  }

  private clearProblem(): void {
    if (this.problemId) clearProblem(this.problemId);
    this.problemId = null;
  }

  onModelLoaded(): void { if (this.checkDependency()) this.restoreAfterReady(); }
  onModelCleared(): void { this.clearModel(); }
  onActivate(): void { this.install(); if (this.checkDependency()) this.restoreAfterReady(); }
  onDeactivate(): void {
    this.installed = false;
    if (this.context) uninstallMuLifecycleHooks(this.context.events, this.hooks);
    for (const off of this.offs) off();
    this.offs = [];
    this.clearModel();
  }
  dispose(): void { this.onDeactivate(); this.context = null; }
}
