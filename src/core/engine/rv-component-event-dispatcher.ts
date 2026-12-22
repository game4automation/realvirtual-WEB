// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * ComponentEventDispatcher — routes RVViewer-level raycast/selection events to
 * per-component callbacks (onHover/onClick/onSelect).
 *
 * Event-name mapping (verified against rv-viewer.ts):
 * - Subscribes to 'object-clicked' (NOT 'object-click' — declared but never emitted).
 * - SelectionSnapshot uses `selectedPaths: string[]` + `primaryPath` — we resolve
 *   paths via NodeRegistry to obtain Object3D instances.
 * - All viewer listeners return unsubscribe functions; stored for dispose().
 * - All callback invocations wrapped in try/catch to isolate faulty components.
 */

import type { Object3D } from 'three';
import type { ViewerHost } from './rv-viewer-host';
import type { SelectionSnapshot } from './rv-selection-manager';
import type { NodeRegistry } from './rv-node-registry';
import type { ObjectHoverData, ObjectUnhoverData } from './rv-raycast-manager';
import type { RVComponent } from './rv-component-registry';
import { getComponentInstances, getCapabilities, getComponentTypeName } from './rv-component-registry';

const MAX_PARENT_DEPTH = 32;

/** The component callbacks this dispatcher routes. */
type ComponentHook = 'onHover' | 'onClick' | 'onSelect' | 'onPress';

export class ComponentEventDispatcher {
  private _lastHoveredNode: Object3D | null = null;
  /** Nodes currently in selection — used to detect deselection. */
  private _selectedNodes = new Set<Object3D>();
  private _unsubs: Array<() => void> = [];

  constructor(private viewer: ViewerHost, private registry: NodeRegistry) {
    this._unsubs.push(
      viewer.on('object-hover', (data) => this._dispatchHover((data as ObjectHoverData | null)?.node ?? null, data as ObjectHoverData | null)),
      viewer.on('object-unhover', (data) => this._dispatchHover(null, null, data as ObjectUnhoverData | undefined)),
      viewer.on('object-clicked', (data) => this._dispatchClick((data as { path: string; node: Object3D; longPress?: boolean; clickCount?: number }).node, data as { path: string; node: Object3D; longPress?: boolean; clickCount?: number })),
      viewer.on('selection-changed', (snap) => this._dispatchSelect(snap as SelectionSnapshot)),
    );
  }

  private _dispatchHover(
    node: Object3D | null,
    data: ObjectHoverData | null,
    _unhoverData?: ObjectUnhoverData,
  ): void {
    if (this.viewer.logicRunState && this.viewer.logicRunState !== 'active') return;
    // If new hover target equals last → no-op (avoids double-fires from
    // object-hover:null + object-unhover).
    if (node === this._lastHoveredNode) return;

    if (this._lastHoveredNode) {
      const prev = this._findComponent(this._lastHoveredNode, 'onHover');
      this._safeCall(() => prev?.onHover?.(false));
    }
    if (node) {
      const comp = this._findComponent(node, 'onHover');
      this._safeCall(() => comp?.onHover?.(true, data ?? undefined));
    }
    this._lastHoveredNode = node;
  }

  private _dispatchClick(node: Object3D, data: { path: string; node: Object3D; longPress?: boolean; clickCount?: number }): void {
    const comp = this._findComponent(node, 'onClick');
    if (!comp) return;
    if (this.viewer.logicRunState && this.viewer.logicRunState !== 'active'
      && !getCapabilities(getComponentTypeName(comp) ?? '').clickWhenGated) return;
    const mode = this.viewer.modes?.activeMode;
    this._safeCall(() => comp.onClick?.(mode ? { ...data, mode } : data));
  }

  private _dispatchSelect(snap: SelectionSnapshot): void {
    if (this.viewer.logicRunState && this.viewer.logicRunState !== 'active') return;
    const newSelected = new Set<Object3D>();
    const paths = snap?.selectedPaths ?? [];
    for (const path of paths) {
      const n = this.registry.getNode(path);
      if (n) newSelected.add(n);
    }

    // Newly selected
    for (const node of newSelected) {
      if (!this._selectedNodes.has(node)) {
        const comp = this._findComponent(node, 'onSelect');
        this._safeCall(() => comp?.onSelect?.(true));
      }
    }
    // Deselected
    for (const node of this._selectedNodes) {
      if (!newSelected.has(node)) {
        const comp = this._findComponent(node, 'onSelect');
        this._safeCall(() => comp?.onSelect?.(false));
      }
    }
    this._selectedNodes = newSelected;
  }

  /**
   * Starts a press-and-hold on the first component up the parent chain that
   * implements `onPress` (plan-2376). Returns the component when it accepted
   * the press (`onPress(true)` answered true), otherwise null. Gated like the
   * click: nothing is routed while the logic run state is not active. A
   * throwing hook is isolated and counts as "not accepted".
   */
  pressNode(node: Object3D | null): RVComponent | null {
    if (!node) return null;
    if (this.viewer.logicRunState && this.viewer.logicRunState !== 'active') return null;
    const comp = this._findComponent(node, 'onPress');
    if (!comp) return null;
    let accepted = false;
    this._safeCall(() => { accepted = comp.onPress?.(true) === true; });
    return accepted ? comp : null;
  }

  /**
   * READ-ONLY: the canonical press identity (`pressKey ?? component`) of the
   * component that would receive a press on `node`, or null. Calls nothing on
   * the component — used to compare a hover sample with the held button
   * (plan-2376 E17: base and cap of one button share the same key).
   */
  resolvePressTarget(node: Object3D | null): object | null {
    if (!node) return null;
    const comp = this._findComponent(node, 'onPress');
    if (!comp) return null;
    return comp.pressKey ?? comp;
  }

  /**
   * First component up the parent chain that IMPLEMENTS the requested hook.
   *
   * Two refinements over the original "first instance wins" walk (plan-417
   * §2.4): a node may carry SEVERAL components (the demo scene button puts
   * `SceneButtonMoveable` and `SceneButtonBase` on the same node), and an
   * instance without the hook must not swallow the event for an ancestor that
   * has it. Ordered per node by registration order, so a single-instance node
   * behaves exactly as before.
   */
  private _findComponent(node: Object3D, hook: ComponentHook): RVComponent | null {
    let n: Object3D | null = node;
    let depth = 0;
    while (n && depth < MAX_PARENT_DEPTH) {
      for (const candidate of getComponentInstances(n)) {
        const inst = candidate as RVComponent;
        if (typeof inst[hook] === 'function') return inst;
      }
      n = n.parent;
      depth++;
    }
    return null;
  }

  private _safeCall(fn: () => void): void {
    try { fn(); } catch (e) { console.error('[ComponentEventDispatcher] callback threw:', e); }
  }

  dispose(): void {
    for (const u of this._unsubs) {
      try { u(); } catch { /* ignore */ }
    }
    this._unsubs.length = 0;
    this._selectedNodes.clear();
    this._lastHoveredNode = null;
  }
}
