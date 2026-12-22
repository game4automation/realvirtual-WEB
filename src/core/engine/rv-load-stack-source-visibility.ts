// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Mesh, Object3D } from 'three';
import { RV_INACTIVE_KEY, setNodeActive } from './rv-authored-inactive';
import { LOAD_STACK_MESH_MARK } from './rv-constants';

// Plain runtime data survives Source's JSON clone, including its original authored
// visibility. Exporters strip internal keys; this is never authored configuration.
const SNAPSHOT = '_rvLoadStackSourceVisibility';
interface Snapshot { visible: boolean; inactive?: unknown; mark?: unknown }
const hidden = new WeakMap<Object3D, { count: number; snapshot: Snapshot }>();

function hide(source: Object3D): (restore?: boolean) => void {
  let state = hidden.get(source);
  if (!state) {
    const snapshot: Snapshot = source.userData[SNAPSHOT] ?? {
      visible: source.visible, inactive: source.userData[RV_INACTIVE_KEY], mark: source.userData[LOAD_STACK_MESH_MARK],
    };
    state = { count: 0, snapshot }; hidden.set(source, state);
    source.userData[SNAPSHOT] = snapshot;
  }
  state.count++;
  setNodeActive(source, false);
  if ((source as Mesh).isMesh) source.userData[LOAD_STACK_MESH_MARK] = 'source';
  let live = true;
  return (restore = true) => {
    if (!live) return;
    live = false;
    if (--state.count) return;
    hidden.delete(source);
    // Plugin teardown drops ownership, but the template still selects this source.
    // Preserve the inherited snapshot so a later binding can restore authored state.
    if (!restore) return;
    source.visible = state.snapshot.visible;
    for (const [key, value] of [[RV_INACTIVE_KEY, state.snapshot.inactive], [LOAD_STACK_MESH_MARK, state.snapshot.mark]] as const) {
      if (value === undefined) delete source.userData[key]; else source.userData[key] = value;
    }
    delete source.userData[SNAPSHOT];
  };
}

interface CloneBinding { parent: Object3D; template: Object3D; source: Object3D | null; off: (restore?: boolean) => void }

/** Owns template and clone source visibility, independently of drawing or frame work. */
export class LoadStackSourceVisibility {
  private source: Object3D | null = null;
  private off: () => void = () => {};
  private readonly clones = new Set<CloneBinding>();
  constructor(private readonly node: Object3D) {}

  select(candidate: Object3D | null): void {
    let source: Object3D | null = null;
    if (candidate?.isObject3D) for (let n = candidate.parent; n; n = n.parent) {
      if (n === this.node) { source = candidate; break; }
    }
    if (source === this.source) return;
    this.off(); this.source = source; this.off = source ? hide(source) : () => {};
    for (const binding of this.clones) this.update(binding);
  }

  bind(parent: Object3D, template: Object3D): () => void {
    if (parent === template) return () => {};
    const binding: CloneBinding = { parent, template, source: null, off: () => {} };
    this.clones.add(binding); this.update(binding);
    return () => { binding.off(false); this.clones.delete(binding); };
  }

  private update(binding: CloneBinding): void {
    const path: number[] = [];
    let node = this.source;
    while (node && node !== binding.template) {
      if (!node.parent) { node = null; break; }
      path.unshift(node.parent.children.indexOf(node)); node = node.parent;
    }
    let counterpart: Object3D | null = node ? binding.parent : null;
    for (const index of path) counterpart = counterpart?.children[index] ?? null;
    if (counterpart === binding.source) return;
    binding.off(); binding.source = counterpart;
    binding.off = counterpart ? hide(counterpart) : () => {};
  }

  dispose(): void {
    this.off(); this.off = () => {}; this.source = null;
    for (const binding of this.clones) binding.off();
    this.clones.clear();
  }
}
