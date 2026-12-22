// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Material, Mesh, Object3D } from 'three';
import {
  loadSchemaFromSpec, registerComponent, removeComponentInstance, resolveComponentRefs,
  type ComponentContext, type RVComponent,
} from './rv-component-registry';
import { isMUNode } from './rv-mu-collider-bounds';
import { isChunkMesh } from './rv-node-classification';
import { NodeRegistry } from './rv-node-registry';
import { TransparencyManager } from './rv-transparency-manager';
import { claimMaterialLayer, materialBase, materialLayerOwner, registerMaterialBase, releaseMaterialBase, releaseMaterialLayer } from './rv-material-base';
import { wireDisplaySignal } from './rv-signal-wiring';
import { slotCommand, slotTryRead } from './rv-slot-io';
import { clearProblem, reportProblem } from '../hmi/problems-store';

const components = new WeakMap<Object3D, RVTransparency[]>();
export const TRANSPARENCY_LAMP_SKIPPED_CODE = 'transparency-lamp-skipped';
export const TRANSPARENCY_CHUNK_SKIPPED_CODE = 'TRANSPARENCY_CHUNK_SKIPPED';
interface Slot { base: Material; clone: Material | null }
interface Target { mesh: Mesh; slots: Slot[]; base: Material | Material[]; registered: boolean }

/** A signal-controlled optical layer. Other owners keep their materials and maps. */
export class RVTransparency implements RVComponent {
  static readonly schema = loadSchemaFromSpec('Transparency');
  isOwner = true;
  SignalTransparent: string | null = null;
  Opacity = 0.35;

  private ctx?: ComponentContext;
  private unsubscribe?: () => void;
  private offModelCleared?: () => void;
  private offContentRemoved?: () => void;
  private ready = false;
  private want = false;
  private exportHolds = 0;
  private refreshAfterExport = false;
  private readonly targets: Target[] = [];
  private readonly meshes = new WeakMap<Mesh, Target>();
  private readonly own = new WeakSet<Material>();
  private readonly bases = new WeakMap<Material, Material>();
  private readonly disposed = new WeakSet<Material>();
  private readonly problemId: string;
  private lampCount = 0;
  private readonly lampProblemId: string;

  constructor(readonly node: Object3D) {
    this.problemId = `transparency-chunk:${node.uuid}`;
    this.lampProblemId = `transparency-lamp:${node.uuid}`;
  }

  init(ctx: ComponentContext): void {
    if (ctx.authoring) {
      // The editor never applies transparency, but the signal slot must stay declared so the
      // inspector offers it for binding (an undeclared slot shows as unavailable).
      resolveComponentRefs(this as unknown as Record<string, unknown>, ctx.registry);
      this.unsubscribe = wireDisplaySignal(ctx.signalStore, this.SignalTransparent, () => {}, undefined, undefined,
        { instance: this, field: 'SignalTransparent', unbound: false }).unsubscribe;
      return;
    }
    // The embed host uses the same lazy body without a FeatureLoader activation.
    if (ctx.transparency) ctx.transparency.manager ??= new TransparencyManager(ctx.transparency.requestRender);
    this.ctx = ctx;
    ctx.transparency?.manager?.track(this);
    this.offModelCleared = ctx.events?.on('model-cleared', () => this.dispose());
    this.offContentRemoved = ctx.events?.on('layout-content-removed', ({ root }) => this.releaseBelow(root));
    const siblings = components.get(this.node);
    if (siblings) siblings.push(this);
    else components.set(this.node, [this]);
    this.bind();
  }

  onSceneReady(_ctx: ComponentContext): void {
    if (!this.ctx || this.ready) return;
    let skipped = 0;
    const visit = (node: Object3D): void => {
      const rv = node.userData.realvirtual as Record<string, unknown> | undefined;
      if (isMUNode(node) || Object.keys(rv ?? {}).some((key) => rv?.[key] && /^Source(?:_\d+)?$/.test(key))) return;
      const mesh = node as Mesh;
      if (mesh.isMesh) {
        if (isChunkMesh(mesh)) skipped++;
        else {
          const target: Target = { mesh, slots: [], base: mesh.material, registered: this.ctx!.registry.getPathForNode(mesh) !== null };
          this.meshes.set(mesh, target);
          this.targets.push(target);
        }
      }
      for (const child of node.children) visit(child);
    };
    visit(this.node);
    if (skipped) reportProblem({
      id: this.problemId, code: TRANSPARENCY_CHUNK_SKIPPED_CODE, severity: 'info',
      title: `Transparency on "${this.node.name}" skipped merged geometry`,
      detail: `${skipped} merged mesh(es) keep their authored material. Shared chunks cannot carry an individual transparency state.`,
      nodePath: NodeRegistry.computeNodePath(this.node),
    });
    this.ready = true;
    this.enforce(this.want);
  }

  reapplyConfig(): void {
    if (!this.ctx) return;
    if (this.exportHolds) {
      this.refreshAfterExport = true;
      this.bind();
      if (!this.want) this.reportLamps(0);
      return;
    }
    // A new factor derives from the base, never from an already dimmed clone.
    this.enforce(false);
    this.bind();
    this.enforce(this.want);
  }

  setLiveField(field: string, value: unknown): boolean {
    if (field !== 'Opacity') return false;
    this.Opacity = this.opacity(value);
    this.reapplyConfig();
    return true;
  }

  private opacity(value: unknown): number {
    const n = typeof value === 'number' ? value : Number.NaN;
    return Math.min(1, Math.max(0.05, Number.isFinite(n) ? n : 0.35));
  }

  private bind(): void {
    const ctx = this.ctx!;
    const direct = slotTryRead(ctx.signalStore, this, 'SignalTransparent', null);
    this.unsubscribe?.();
    this.Opacity = this.opacity(this.Opacity);
    this.want = false;
    resolveComponentRefs(this as unknown as Record<string, unknown>, ctx.registry);
    this.unsubscribe = wireDisplaySignal(ctx.signalStore, this.SignalTransparent, (value) => {
      this.want = value === true;
      this.enforce(this.want);
    }, undefined, ctx.reapply, { instance: this, field: 'SignalTransparent', unbound: false }).unsubscribe;
    if (direct !== undefined && typeof this.SignalTransparent !== 'string') slotCommand(this, 'SignalTransparent', direct);
  }

  /** Checks only retained slots. Stable TRUE frames allocate and write nothing. */
  checkIdentity(): boolean {
    if (!this.want || this.exportHolds) return false;
    let lamps = 0;
    for (let i = this.targets.length - 1; i >= 0; i--) {
      const target = this.targets[i];
      if (this.retired(target)) { this.forget(target, true); continue; }
      if (target.mesh.userData._rvLampMesh === true) lamps++;
      if (!this.eligible(target.mesh)) {
        if (materialLayerOwner(target.mesh) === this) return this.enforce(true);
        continue;
      }
      if (materialLayerOwner(target.mesh) !== this) return this.enforce(true);
      const material = target.mesh.material;
      if (Array.isArray(material)) {
        if (material.length !== target.slots.length) return this.enforce(true);
        for (let j = 0; j < material.length; j++) {
          if (material[j] !== target.slots[j].clone) return this.enforce(true);
        }
      } else if (target.slots.length !== 1 || material !== target.slots[0].clone) return this.enforce(true);
    }
    this.reportLamps(lamps);
    return false;
  }

  private release(clone: Material | null): void {
    if (!clone || this.disposed.has(clone)) return;
    this.disposed.add(clone);
    releaseMaterialBase(clone);
    clone.dispose(); // Textures belong to their original owner.
  }

  /** Idempotent per-slot ownership: never overwrite a foreign replacement on FALSE. */
  enforce(want: boolean): boolean {
    if (!want) this.reportLamps(0);
    if (!this.ctx || !this.ready || this.exportHolds) return false;
    let changed = false;
    let lamps = 0;
    for (let i = this.targets.length - 1; i >= 0; i--) {
      const target = this.targets[i];
      if (this.retired(target)) { this.forget(target, true); continue; }
      if (target.mesh.userData._rvLampMesh === true) lamps++;
      const active = want && this.eligible(target.mesh);
      if (active) claimMaterialLayer(target.mesh, this);
      changed = this.applyTarget(target, active) || changed;
    }
    this.reportLamps(want ? lamps : 0);
    const manager = this.ctx.transparency?.manager;
    if (want) manager?.register(this);
    else manager?.unregister(this);
    if (changed) manager?.markDirty();
    return changed;
  }

  /** The nearest enabled component wins; the order on one node is registration order. */
  private eligible(mesh: Mesh): boolean {
    if (mesh.userData._rvLampMesh === true) return false;
    for (let node: Object3D | null = mesh; node; node = node.parent) {
      const entries = components.get(node);
      if (!entries) continue;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.ready && entry.ctx && entry.want) return entry === this;
      }
    }
    // Retained detached meshes still have to release their old optical layer.
    return false;
  }

  private reportLamps(count: number): void {
    if (count === this.lampCount) return;
    this.lampCount = count;
    if (!count) { clearProblem(this.lampProblemId); return; }
    reportProblem({
      id: this.lampProblemId, code: TRANSPARENCY_LAMP_SKIPPED_CODE, severity: 'info',
      title: `Transparency on ${this.node.name}: ${count} part(s) with a Lamp stay opaque`,
      detail: 'Lamp-owned emissive materials keep their appearance and illumination; Transparency applies to the other parts in this subtree.',
      componentType: 'Transparency',
      nodePath: NodeRegistry.computeNodePath(this.node),
    });
  }

  /** Called before another optical layer or a late Lamp captures this mesh. */
  releaseMaterialOn(mesh: Mesh): void {
    const target = this.meshes.get(mesh);
    if (!target) return;
    if (this.retired(target)) this.forget(target, true);
    else if (this.applyTarget(target, false)) this.ctx?.transparency?.manager?.markDirty();
  }

  /** Placement removal is announced before BakeRegistry disposes its materials. */
  releaseBelow(root: Object3D): void {
    let changed = false;
    let lamps = 0;
    for (let i = this.targets.length - 1; i >= 0; i--) {
      const target = this.targets[i];
      if (this.retired(target)) { this.forget(target, true); continue; }
      let node: Object3D | null = target.mesh;
      while (node && node !== root) node = node.parent;
      if (node === root) {
        changed = this.applyTarget(target, false) || changed;
        this.forget(target);
      } else if (target.mesh.userData._rvLampMesh === true) lamps++;
    }
    this.reportLamps(this.want ? lamps : 0);
    if (changed) this.ctx?.transparency?.manager?.markDirty();
  }

  private retired(target: Target): boolean {
    if (target.registered && this.ctx?.registry.getPathForNode(target.mesh) === null) return true;
    for (let node: Object3D | null = target.mesh; node; node = node.parent) if (node === this.node) return false;
    return true;
  }

  private forget(target: Target, retired = false): void {
    if (retired) {
      // A missed removal may already have disposed the installed clone. Never write
      // or dispose again; displaced bases can only be collected in this fallback.
      for (const slot of target.slots) {
        if (slot.clone) { this.disposed.add(slot.clone); releaseMaterialBase(slot.clone); }
        slot.clone = null;
      }
      releaseMaterialLayer(target.mesh, this);
    }
    this.meshes.delete(target.mesh);
    this.targets.splice(this.targets.indexOf(target), 1);
  }

  private applyTarget(target: Target, want: boolean): boolean {
    let changed = false;
    const current = target.mesh.material;
    const array = Array.isArray(current) ? current : null;
    const count = array ? array.length : 1;
    let next: Material | Material[] = current;
    for (let i = 0; i < count; i++) {
      const material = array ? array[i] : current as Material;
      let slot = target.slots[i];
      if (!slot) target.slots[i] = slot = { base: material, clone: null };
      if (want && this.own.has(material) && !this.disposed.has(material)) continue;
      let replacement = material;
      if (want) {
        slot.base = materialBase(material);
        this.release(slot.clone);
        const clone = slot.base.clone();
        delete clone.userData._rvShared;
        if (clone.name === '__rvUberMaterial') clone.name = 'Transparency';
        clone.transparent = true;
        clone.depthWrite = false;
        clone.alphaToCoverage = false;
        clone.alphaHash = false;
        clone.opacity = slot.base.opacity * this.Opacity;
        clone.alphaTest = slot.base.alphaTest * this.Opacity;
        this.own.add(clone);
        this.bases.set(clone, slot.base);
        registerMaterialBase(clone, slot.base);
        slot.clone = replacement = clone;
      } else {
        if (this.own.has(material)) replacement = this.bases.get(material)!;
        this.release(slot.clone);
        slot.clone = null;
      }
      if (replacement !== material) {
        if (array) {
          if (next === current) next = array.slice();
          (next as Material[])[i] = replacement;
        } else next = replacement;
        changed = true;
      }
    }
    for (let i = count; i < target.slots.length; i++) this.release(target.slots[i].clone);
    target.slots.length = count;
    if (want && next !== current) {
      // Retain the original array as well as the per-slot bases.
      if (!array || !array.some((m) => this.own.has(m))) target.base = current;
    }
    if (!want && next !== current && Array.isArray(next) && Array.isArray(target.base)
      && next.length === target.base.length && next.every((m, i) => m === (target.base as Material[])[i])) next = target.base;
    if (next !== current) target.mesh.material = next;
    if (!want) releaseMaterialLayer(target.mesh, this);
    return changed;
  }

  /** Exports run after the scroll shield; only identities owned here are unwrapped. */
  restoreAuthoredMaterialOn(cloneNode: Object3D): void {
    const visit = (live: Object3D, clone: Object3D): void => {
      if ((live as Mesh).isMesh && (clone as Mesh).isMesh && this.meshes.has(live as Mesh)) {
        const mesh = clone as Mesh;
        const restore = (m: Material): Material => this.own.has(m) ? this.bases.get(m)! : m;
        mesh.material = Array.isArray(mesh.material) ? mesh.material.map(restore) : restore(mesh.material);
      }
      for (let i = 0; i < Math.min(live.children.length, clone.children.length); i++) visit(live.children[i], clone.children[i]);
    };
    visit(this.node, cloneNode);
  }

  /** Keep signal changes pending while a live-tree export borrows authored materials. */
  suspendMaterialUpdates(): () => void {
    const ctx = this.ctx;
    this.exportHolds++;
    let resumed = false;
    return () => {
      if (resumed || this.ctx !== ctx || !ctx) return;
      resumed = true;
      if (--this.exportHolds === 0) {
        if (this.refreshAfterExport) this.enforce(false);
        this.refreshAfterExport = false;
        this.enforce(this.want);
      }
    };
  }

  dispose(): void {
    this.offModelCleared?.();
    this.offModelCleared = undefined;
    this.offContentRemoved?.();
    this.offContentRemoved = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.want = false;
    this.exportHolds = 0;
    this.enforce(false);
    this.ctx?.transparency?.manager?.untrack(this);
    while (this.targets.length) this.forget(this.targets[this.targets.length - 1]);
    this.ready = false;
    this.ctx = undefined;
    clearProblem(this.problemId);
    clearProblem(this.lampProblemId);
    this.lampCount = 0;
    const siblings = components.get(this.node);
    const index = siblings?.indexOf(this) ?? -1;
    if (index >= 0) siblings!.splice(index, 1);
    if (siblings?.length === 0) components.delete(this.node);
    removeComponentInstance(this.node, this);
  }
}

// Schema and capabilities are eager; importing the lazy body supplies only the factory.
registerComponent({
  type: 'Transparency', schema: RVTransparency.schema, create: (node) => new RVTransparency(node),
  // Same capabilities as the eager descriptor in rv-scene-loader.ts (the lazy-core loader needs an authorable factory).
  capabilities: { bake: 'keep', ownsMaterial: true, authorable: true, pick: 'none', ui: { filter: 'Visual', category: 'hmi' } },
});
