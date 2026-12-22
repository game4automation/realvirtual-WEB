// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';

/** Shared across contexts captured before component activation. */
export interface TransparencyHost {
  manager?: TransparencyManager;
  requestRender?: () => void;
}

/** Structural seam: the runtime body stays on demand. */
export interface TransparencyEntry {
  checkIdentity(): boolean;
  releaseBelow(root: Object3D): void;
  dispose(): void;
}

/** Viewer-owned, including while simulation is paused. No allocation on ticks. */
export class TransparencyManager {
  private readonly entries: TransparencyEntry[] = [];
  private readonly owners = new Set<TransparencyEntry>();
  private dirty = false;

  constructor(private readonly requestRender?: () => void) {}

  get size(): number { return this.entries.length; }

  track(entry: TransparencyEntry): void { this.owners.add(entry); }

  untrack(entry: TransparencyEntry): void {
    this.unregister(entry);
    this.owners.delete(entry);
  }

  register(entry: TransparencyEntry): void {
    this.track(entry);
    if (!this.entries.includes(entry)) this.entries.push(entry);
  }

  unregister(entry: TransparencyEntry): void {
    const index = this.entries.indexOf(entry);
    if (index >= 0) this.entries.splice(index, 1);
  }

  markDirty(): void {
    this.dirty = true;
    this.requestRender?.();
  }

  update(): boolean {
    let changed = this.dirty;
    this.dirty = false;
    for (let i = 0; i < this.entries.length; i++) {
      if (this.entries[i].checkIdentity()) changed = true;
    }
    this.dirty = false;
    return changed;
  }

  /** Restore and forget placement targets while their installed materials are still live. */
  releaseBelow(root: Object3D): void {
    for (const owner of this.owners) owner.releaseBelow(root);
  }

  clear(): void {
    for (const owner of this.owners) owner.dispose();
    this.owners.clear();
    this.entries.length = 0;
    this.dirty = false;
  }
}
