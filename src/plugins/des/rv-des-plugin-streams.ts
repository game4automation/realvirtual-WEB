// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RngStream } from '../../core/rv-rng-distribution';
import type { DESManager } from './rv-des-manager';
import type { RngStreamsDoc } from './rv-des-rng-state';

export interface PluginStreamPair { id: string; purpose: string }

/** Live registrations are services; only their cursors belong to des.rng. */
export class DesPluginStreams {
  private readonly active = new Map<string, Map<string, () => void>>();

  constructor(private readonly manager: DESManager) {}

  has(id: string, purpose: string): boolean { return this.active.get(id)?.has(purpose) === true; }

  pairs(): PluginStreamPair[] {
    return [...this.active].flatMap(([id, purposes]) => [...purposes.keys()].map(purpose => ({ id, purpose })));
  }

  validateSnapshotScope(doc: RngStreamsDoc): void {
    const saved = doc.pluginPairs ?? [];
    for (const { id, purpose } of saved) if (!this.has(id, purpose))
      throw new Error(`des-plugin-stream-unregistered: ${JSON.stringify([id, purpose])}`);
    for (const { id, purpose } of this.pairs()) if (!saved.some(pair => pair.id === id && pair.purpose === purpose))
      throw new Error(`des-plugin-stream-missing: ${JSON.stringify([id, purpose])}`);
  }

  registerRandomStream = (owner: string, purpose: string): { stream: RngStream; release(): void } => {
    if (this.manager.rngVersion !== 2) throw new Error('des-plugin-stream-rng-v1: select RNG v2 before registering plugin streams');
    if (!owner || typeof owner !== 'string' || typeof purpose !== 'string') throw new Error('des-plugin-stream-invalid-pair');
    const label = JSON.stringify([owner, purpose]);
    if (this.has(owner, purpose)) throw new Error(`des-plugin-stream-duplicate: ${label}`);
    if (this.manager.streamEntries().some(h => h.id === owner && h.purpose === purpose))
      throw new Error(`des-plugin-stream-pair-in-use: ${label}`);
    const handle = this.manager.stream(owner, purpose);
    let live = true;
    const check = (): void => { if (!live) throw new Error(`des-plugin-stream-released: ${label}`); };
    const stream: RngStream = {
      next: () => { check(); return handle.next(); },
      getState: () => { check(); return handle.getState(); },
      setState: state => { check(); handle.setState(state); },
    };
    const release = (): void => {
      if (!live) return;
      live = false;
      const purposes = this.active.get(owner)!;
      purposes.delete(purpose);
      if (!purposes.size) this.active.delete(owner);
      this.manager.releaseStream(owner, purpose);
    };
    let purposes = this.active.get(owner);
    if (!purposes) this.active.set(owner, purposes = new Map());
    purposes.set(purpose, release);
    return { stream, release };
  };

  dispose(): void {
    for (const purposes of this.active.values()) for (const release of purposes.values()) release();
  }
}
