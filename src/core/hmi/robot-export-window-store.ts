// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { RVIKPath } from '../engine/rv-ik-path';
import type { Object3D } from 'three';
import type { RvOp } from '../ops/rv-unified-ops';
import type { PanelOpener } from './panel-registry';
import type { CommandContext } from './rv-command-registry';
import { subscribeActiveAsset } from '../editor/active-asset-store';
import { subscribeEditTarget } from './rv-edit-target';
import { getSceneStore } from './scene/scene-store-ref';

export interface RobotExportWindowTarget {
  readonly pathAddress: string;
  readonly robotAddress: string;
  readonly session: RVViewer['currentModelRoot'];
  readonly revision: number;
}

/** Panel targets are explicit occurrence addresses, never a selection/name fallback. */
export function resolveRobotExportPath(viewer: RVViewer, address: string): RVIKPath | undefined {
  if (!address.includes('#')) return undefined;
  const ref = viewer.registry?.resolveRefInOccurrence('', { address });
  return ref?.status === 'resolved' ? viewer.registry?.componentOn<RVIKPath>(ref.node, 'IKPath') ?? undefined : undefined;
}

/** One preview per viewer. State and subscriptions live only as long as its window. */
export class RobotExportWindowStore {
  private target: RobotExportWindowTarget | null = null;
  private listeners = new Set<() => void>();
  private offs: Array<() => void> = [];
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private dependencies = new Map<Object3D, string>();
  constructor(private readonly viewer: RVViewer) {}
  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getSnapshot = (): RobotExportWindowTarget | null => this.target;
  private publish(target: RobotExportWindowTarget | null): void {
    this.target = target;
    for (const fn of this.listeners) fn();
  }
  open(address: string | undefined): string | void {
    const path = address && resolveRobotExportPath(this.viewer, address);
    if (!path) return 'The IKPath reference does not resolve';
    const robotAddress = path.robot && this.viewer.registry?.getAddressForNode(path.robot.node);
    if (!robotAddress) return 'The IKPath has no bound robot occurrence';
    this.close();
    this.publish({ pathAddress: address!, robotAddress, session: this.viewer.currentModelRoot, revision: 0 });
    this.dependencies = this.dependenciesOf(path);
    this.offs.push(subscribeActiveAsset(this.close), subscribeEditTarget(this.close),
      this.viewer.on('model-cleared', this.close), this.viewer.on('model-loaded', () => {
        if (this.viewer.currentModelRoot !== this.target?.session) this.close();
      }),
      this.viewer.on('layout-content-removed', e => {
        const nodePath = this.viewer.registry?.getPathForNode(e.root);
        if (nodePath != null && this.affectsPath(nodePath)) this.scheduleRefresh();
      }),
      this.viewer.on('editor-structure-changed', e => {
        // Some hierarchy edits supply no rebuilt roots. Compare our own nodes then,
        // rather than treating an edit elsewhere as an export invalidation.
        const current = resolveRobotExportPath(this.viewer, this.target?.pathAddress ?? '');
        const next = current && this.dependenciesOf(current);
        if (!next || next.size !== this.dependencies.size
          || [...next].some(([node, path]) => this.dependencies.get(node) !== path)
          || e.rebuiltRoots?.some(root => {
            const path = this.viewer.registry?.getPathForNode(root);
            return path != null && this.affectsPath(path);
          })) this.scheduleRefresh();
      }));
    for (const event of ['component-reloaded', 'component-field-changed'] as const) {
      this.offs.push(this.viewer.on(event, e => { if (this.affectsPath(e.nodePath)) this.scheduleRefresh(); }));
    }
    const document = getSceneStore()?.document;
    if (document) {
      // Ops are immutable (including coalesced replacements). Check only changed
      // leaves for relevance; a rename must not reclassify old history as edits.
      const leaves = (): Set<RvOp> => {
        const flatten = (op: RvOp): RvOp[] => op.kind === 'composite' ? op.ops.flatMap(flatten) : [op];
        return new Set(document.ops.flatMap(flatten));
      };
      let previous = leaves();
      this.offs.push(document.attachCommitHook(() => {
        const next = leaves();
        if ([...next].some(op => !previous.has(op) && this.affectsOp(op))
          || [...previous].some(op => !next.has(op) && this.affectsOp(op))) this.scheduleRefresh();
        previous = next;
      }));
    }
  }
  close = (): void => {
    clearTimeout(this.refreshTimer); this.refreshTimer = undefined;
    for (const off of this.offs.splice(0)) off();
    this.dependencies.clear();
    if (this.target) this.publish(null);
  };
  private dependenciesOf(path: RVIKPath): Map<Object3D, string> {
    const nodes = [path.node, ...path.targets.map(point => point.node), ...(path.robot ? [path.robot.node] : [])];
    const dependencies = new Map<Object3D, string>();
    for (const node of nodes) {
      const path = this.viewer.registry?.getPathForNode(node);
      if (path != null) dependencies.set(node, path);
    }
    return dependencies;
  }
  private affectsPath(path: string): boolean {
    return [...this.dependencies.values()].some(dependency => path === '' || dependency === '' || path === dependency
      || path.startsWith(`${dependency}/`) || dependency.startsWith(`${path}/`));
  }
  private affectsOp(op: RvOp): boolean {
    if ('nodePath' in op && op.kind !== 'removePlacement') return this.affectsPath(op.nodePath);
    if ('rootPath' in op) return this.affectsPath(op.rootPath);
    if ('placementId' in op) {
      return [...this.dependencies.keys()].some(node => {
        for (let ancestor: Object3D | null = node; ancestor; ancestor = ancestor.parent) {
          if (ancestor.userData._layoutId === op.placementId) return true;
        }
        const address = this.viewer.registry?.getAddressForNode(node);
        return address?.split('#')[0].split('/').includes(op.placementId);
      });
    }
    return false;
  }
  private scheduleRefresh = (): void => {
    const target = this.target;
    if (!target) return;
    clearTimeout(this.refreshTimer);
    // Removal events can precede registry teardown. Never re-open a closed/replaced window.
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (this.target !== target) return;
      const path = resolveRobotExportPath(this.viewer, target.pathAddress);
      if (this.viewer.currentModelRoot !== target.session || !path?.robot
        || this.viewer.registry?.getAddressForNode(path.robot.node) !== target.robotAddress) { this.close(); return; }
      this.dependencies = this.dependenciesOf(path);
      this.publish({ ...target, revision: target.revision + 1 });
    }, 150);
  };
}

const stores = new WeakMap<RVViewer, RobotExportWindowStore>();
export function robotExportWindowFor(viewer: RVViewer): RobotExportWindowStore {
  let store = stores.get(viewer);
  if (!store) { store = new RobotExportWindowStore(viewer); stores.set(viewer, store); }
  return store;
}

/** Keep the opener's target tracking and feature readiness behind the lazy store. */
export async function setRobotExportWindowOpen(opener: PanelOpener, open: boolean, target: string | undefined,
  ctx: CommandContext, root: RVViewer['currentModelRoot']): Promise<string | void> {
  await ctx.viewer.features.ensure('robot-quick-program', 'command:ui.panel.open');
  if (ctx.signal?.aborted || ctx.isCurrent?.() === false || root !== ctx.viewer.currentModelRoot) return 'The document changed while opening the panel';
  const store = robotExportWindowFor(ctx.viewer);
  opener.currentTarget = () => store.getSnapshot()?.pathAddress;
  if (open) return store.open(target);
  // A close addressed to another path leaves the open window alone (plan-2578 P4, W3).
  if (target === undefined || store.getSnapshot()?.pathAddress === target) store.close();
}
