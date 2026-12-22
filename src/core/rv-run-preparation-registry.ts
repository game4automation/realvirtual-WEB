// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { memoizeAsync } from './rv-memoize-async';
import { clearProblem, reportProblem } from './hmi/problems-store';
import type { PreparationEntry, RunHooks, RunPreparation } from './sim-run-preparation';

/**
 * Adopt the current registrations once, after the import has completed. Reading
 * the live map here includes owners added during import and excludes removed
 * identities. DES also uses this seam synchronously, before its first run.
 * The startup holder retains no import promise: a failed import is reported by
 * FeatureLoader.preloadAll and the next attempt imports again, without a lock.
 * It uses the existing feature-import URL retry to bypass a browser's failed
 * module-map entry when the error supplies the chunk URL.
 */
export function preparationRegistry(state: RunHooks | undefined): RunPreparationRegistry | undefined {
  if (!state) return undefined;
  if (!state.registry) {
    const registry = state.registry = new RunPreparationRegistry();
    for (const [id, entry] of state.pending) entry.unregister = registry.register(id, entry.hook);
  }
  clearProblem('run-preload:registry');
  return state.registry;
}

/** Shared code readiness; subscriptions never store runner resources on entries. */
export class RunPreparationRegistry {
  private entries = new Map<string, PreparationEntry>();
  private added = new Set<(id: string, entry: PreparationEntry) => void>();
  private removed = new Set<(id: string, entry: PreparationEntry) => void>();
  private preparing = 0;

  /** Number of current owners. */
  get size(): number { return this.entries.size; }
  /** True with no owners, or once all current owners have loaded their code. */
  get ready(): boolean { return [...this.entries.values()].every(entry => entry.ready); }
  /** Current identity for an owner; stale snapshots must be checked before callbacks. */
  get(id: string): PreparationEntry | undefined { return this.entries.get(id); }
  /** Snapshot in registration order; runners sort owner IDs before preparation. */
  snapshot(): [string, PreparationEntry][] { return [...this.entries]; }

  /** Register a unique owner ID; the returned unregister handle is idempotent. */
  register(id: string, hook: RunPreparation): () => void {
    if (this.entries.has(id)) throw new Error(`Duplicate run preparation: ${id}`);
    let ready = !hook.preload;
    const entry: PreparationEntry = {
      hook,
      get ready() { return ready; },
      load: memoizeAsync(async () => {
        await hook.preload?.();
        ready = true;
      }),
    };
    this.entries.set(id, entry);
    for (const listener of [...this.added]) listener(id, entry);
    return () => {
      if (this.entries.get(id) !== entry) return;
      this.entries.delete(id);
      for (const listener of [...this.removed]) listener(id, entry);
    };
  }

  /** Observe registrations; the returned handle removes only this subscription. */
  onAdded(listener: (id: string, entry: PreparationEntry) => void): () => void {
    this.added.add(listener);
    return () => { this.added.delete(listener); };
  }

  /** Observe unregistrations by identity, including replacement of the same owner ID. */
  onRemoved(listener: (id: string, entry: PreparationEntry) => void): () => void {
    this.removed.add(listener);
    return () => { this.removed.delete(listener); };
  }

  /** Reject destructive reentry while any runner executes preparation or its phases. */
  assertIdle(): void {
    if (this.preparing) throw new Error('Reset, rebind or mode switch during run preparation is not allowed');
  }

  /** Count active preparation frames; each handle leaves only its own frame, once. */
  beginPreparation(): () => void {
    this.preparing++;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.preparing--;
    };
  }

  /** Report failures independently; successful owners stay ready, failed loads may retry. */
  async preloadAll(): Promise<void> {
    await Promise.all(this.snapshot().map(async ([id, entry]) => {
      const code = 'run-preload', key = `${code}:${id}`;
      try {
        await entry.load();
        if (this.get(id) === entry) clearProblem(key);
      } catch (error) {
        if (this.get(id) === entry) {
          reportProblem({ id: key, code, severity: 'error', title: `Preload ${id}`, detail: String(error) });
        }
      }
    }));
  }
}
