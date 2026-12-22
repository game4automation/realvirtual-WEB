// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Capabilities, CapabilityKey, CapabilityResult, CapabilitySlot, PluginCapabilitiesFacade } from './rv-capabilities';
import type { RVViewer } from './rv-viewer';
import { clearProblem, reportProblem } from './hmi/problems-store';

type Failure = Extract<CapabilityResult<never>, { ok: false }>;

export function problem(slot: CapabilitySlot, key: CapabilityKey, kind: Failure['kind'] | 'duplicate', detail: string): void {
  const code = `capability-${kind}`;
  slot.clear ??= () => {
    delete slot.clear;
    for (const kind of ['timeout', 'not-provided', 'unprovided', 'duplicate']) clearProblem(`capability-${kind}:${key}`);
  };
  reportProblem({ id: `${code}:${key}`, code, severity: 'warning', title: `Capability ${key}`, detail });
}

function failure(kind: Failure['kind'], reason: string): Failure {
  return { ok: false, kind, reason };
}

/** Each waiter joins the registry's change list for its key. Only the loader's activation
 * is shared, so release or timeout of one requester cannot cancel another request. */
export async function request<K extends CapabilityKey>(
  viewer: RVViewer, facade: PluginCapabilitiesFacade, key: K, slot: CapabilitySlot, signal: AbortSignal,
  refused: string | null, start: number, timeoutMs = 30_000,
): Promise<CapabilityResult<Capabilities[K]>> {
  if (signal.aborted || refused) return failure('released', `Requester ${refused ?? 'released'}`);
  const value = facade.get(key);
  if (value !== undefined) return { ok: true, value };

  timeoutMs = Number.isFinite(timeoutMs) ? Math.min(2 ** 31 - 1, Math.max(1, timeoutMs)) : 30_000;
  const remaining = timeoutMs - (Date.now() - start);
  const timeout = () => failure('timeout', `Timed out waiting for ${key} after ${timeoutMs} ms`);
  const { features } = viewer;
  const entry = features.capabilityEntry(key);
  function report(result: Failure) {
    problem(slot, key, result.kind, result.reason);
    return result;
  }
  if (!entry) return report(failure('unprovided', `No feature declares ${key}`));
  const { id, plugin } = entry.def;
  const owner = plugin?.id ?? id;
  const released = () => failure('released', `Provider ${owner} released`);
  if (viewer.isPluginUserDisabled(owner)) return released();
  if (remaining <= 0) return report(timeout());
  return new Promise<CapabilityResult<Capabilities[K]>>(resolve => {
    const cleanup: Array<() => void> = [];
    let done = false;
    function finish(result: CapabilityResult<Capabilities[K]>) {
      if (done) return;
      done = true;
      for (const off of cleanup) off();
      resolve(result);
      if (!result.ok && (result.kind === 'timeout' || result.kind === 'not-provided')) {
        report(result);
      }
    }

    const failed = (error: unknown) => finish(failure('failed', String(error) || `Feature ${id} failed`));
    try {
      // Record each disposer before the next subscription can throw.
      const release = () => finish(failure('released', `Requester for ${key} released`));
      signal.addEventListener('abort', release);
      cleanup.push(() => signal.removeEventListener('abort', release));
      const timer = setTimeout(() => finish(timeout()), remaining);
      cleanup.push(() => clearTimeout(timer));
      cleanup.push(facade.onChange(key, () => {
        const service = facade.get(key);
        if (service !== undefined) finish({ ok: true, value: service });
      }));
      cleanup.push(viewer.on('plugins-changed', e => {
        if (e.id === owner && !e.pending && (e.kind === 'user-disabled' || e.kind === 'removed')) {
          finish(released());
        }
      }));
      cleanup.push(features.subscribe(() => {
        // The host parks declarations before emitting user-disabled.
        if (features.capabilityEntry(key) !== entry) {
          finish(viewer.isPluginUserDisabled(owner) ? released() : failure('unavailable', `Feature ${id} withdrawn`));
        }
      }));

      // Install every listener before ensure. It may synchronously notify status subscribers.
      features.ensure(id, `capability:${key}`, () => !done).then(() => {
        if (done) return;
        if (viewer.isPluginUserDisabled(owner)) finish(released());
        else if (!features.isActive(id)) finish(failure('unavailable', `Feature ${id} declined activation`));
        else finish(failure('not-provided', `Feature ${id} activated without providing ${key}`));
      }, failed);
    } catch (error) { failed(error); }
  });
}
