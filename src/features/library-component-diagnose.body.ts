// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { RVViewer } from '../core/rv-viewer';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import { clearProblem, reportProblem } from '../core/hmi/problems-store';

const CODE = 'library-component-missing';

/** Old file globs are diagnostic evidence only. They never bind or mutate a node. */
function expectedType(name: string): string | null {
  if (name.includes('OverheadConveyor')) return 'OverheadConveyor';
  if (name.includes('ChainTransfer')) return 'ChainTransferUnit';
  if (name.includes('Conveyor')) return 'Conveyor';
  if (name.includes('Turntable')) return 'Turntable';
  if (/Agv|AGV/.test(name)) return 'Agv';
  return null;
}

function hasComponent(root: Object3D, type: string, wholeScene = false): boolean {
  if (root.userData.realvirtual?.[type] != null) return true;
  return root.children.some(child => (wholeScene || !child.userData.realvirtual?.LayoutObject) && hasComponent(child, type, wholeScene));
}

export class LibraryComponentDiagnosePlugin implements RVViewerPlugin {
  readonly id = 'library-component-diagnose';
  readonly core = true;
  private context?: PluginContext;
  private offs: Array<() => void> = [];
  private generation = 0;
  private readonly problems = new Set<string>();
  private removed = new WeakSet<Object3D>();

  init(_viewer: RVViewer, context?: PluginContext): void { this.context = context; this.listen(); }
  private listen(): void {
    const ctx = this.context;
    if (!ctx || this.offs.length) return;
    this.offs = [
      ctx.events.on('model-loaded', () => this.afterSceneReady()),
      ctx.events.on('scene-loaded', () => this.afterSceneReady()),
      ctx.events.on('layout-content-added', ({ root }) => { this.removed.delete(root); this.refresh(); }),
      // Removal is announced before registry disposal. Exclude it during this scan.
      ctx.events.on('layout-content-removed', ({ root }) => { this.removed.add(root); this.refresh(); }),
      ctx.events.on('editor-structure-changed', () => this.refresh()),
      ctx.events.on('model-cleared', () => this.clear()),
    ];
  }
  onActivate(): void { this.listen(); this.afterSceneReady(); }
  private afterSceneReady(): void {
    const ctx = this.context, generation = ++this.generation;
    if (!ctx) return;
    void ctx.whenSceneReady().then(() => {
      if (this.context === ctx && this.offs.length && generation === this.generation) this.refresh();
    });
  }

  /** First delivery is called by the body after registration, outside init. */
  refresh(): void {
    const ctx = this.context;
    if (!ctx || !this.offs.length) return;
    const next = new Set<string>(), main = ctx.documentRoot();
    ctx.scene.eachNode((node, path) => {
      if (node !== main && !node.userData.realvirtual?.LayoutObject) return;
      for (let parent: Object3D | null = node; parent; parent = parent.parent) {
        if (this.removed.has(parent)) return;
      }
      const rv = node.userData.realvirtual;
      const candidates = [node.name.replace(/_\d+$/, ''),
        ...(node === main ? [ctx.documentUrl] : [rv?.AssetReference?.path, rv?.LayoutObject?.Label])];
      const match = candidates.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .map(source => source.split(/[?#]/)[0].split(/[\\/]/).pop()!)
        .map(name => ({ name, type: expectedType(name) }))
        .find(({ type }) => type && !hasComponent(node, type, node === main));
      if (!match?.type) return;
      const { name, type } = match;
      const id = `${CODE}:${node.uuid}`;
      next.add(id);
      reportProblem({ id, code: CODE, severity: 'warning', title: 'Library component missing',
        nodePath: path, componentType: type,
        detail: `Part '${node.name || name}' (${name}) is missing component ${type}. `
          + `Place the part again from the library, or add the component ${type} on its root in the Inspector.` });
    });
    for (const id of this.problems) if (!next.has(id)) clearProblem(id);
    this.problems.clear();
    for (const id of next) this.problems.add(id);
  }
  private clear(): void {
    ++this.generation;
    for (const id of this.problems) clearProblem(id);
    this.problems.clear(); this.removed = new WeakSet();
  }
  onDeactivate(): void { for (const off of this.offs.splice(0)) off(); this.clear(); }
  dispose(): void { this.onDeactivate(); this.context = undefined; }
}

export function activate(viewer: RVViewer): void {
  if (viewer.getPlugin('library-component-diagnose')) return;
  const plugin = new LibraryComponentDiagnosePlugin();
  viewer.use(plugin, 'core');
  plugin.refresh();
}
