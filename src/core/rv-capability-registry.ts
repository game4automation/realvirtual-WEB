// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Runtime of the capabilities seam (plan-2708): one registry per viewer, one facade per plugin
 * installation. The typed contract (Capabilities, CapabilityResult, …) lives in the type-only
 * module ./rv-capabilities, which is also the module-augmentation target for new keys.
 */
import type { RVViewer } from './rv-viewer';
import type { Capabilities, CapabilityKey, CapabilitySlot, PluginCapabilitiesFacade } from './rv-capabilities';

type Off = () => void;
const registries = new WeakMap<RVViewer, Map<CapabilityKey, CapabilitySlot>>();
const noop = () => {};

/** One facade per installation. Neither its owner nor the host release hook is plugin-writable. */
export function capabilitiesFor(
  viewer: RVViewer, owner: string, refused: () => string | null,
  load = () => import('./rv-capability-request'),
) {
  const slots = registries.get(viewer) ?? new Map<CapabilityKey, CapabilitySlot>();
  registries.set(viewer, slots);
  const subscriptions = new Set<Off>(), providers = new Set<Off>();
  let lifetime = new AbortController();
  let warned = false;

  function blocked(key: CapabilityKey) {
    const reason = refused();
    if (reason && !warned) {
      warned = true;
      console.warn(`[RVViewer] Plugin '${owner}' is ${reason}. Ignoring capability registration for ${key}.`);
    }
    return reason;
  }
  function slot(key: CapabilityKey): CapabilitySlot {
    if (!slots.has(key)) slots.set(key, { listeners: new Set() });
    return slots.get(key)!;
  }
  function own(releases: Set<Off>, remove: Off) {
    const off = () => { if (releases.delete(off)) remove(); };
    releases.add(off);
    return off;
  }

  const facade: PluginCapabilitiesFacade = {
    get: <K extends CapabilityKey>(key: K) => slots.get(key)?.provider?.value as Capabilities[K] | undefined,
    provide(key, value) {
      if (blocked(key)) return noop;
      const s = slot(key);
      const current = s.provider;
      if (current) {
        if (current.owner === owner && current.value === value) return current.off;
        const reason = `${key} already provided by ${current.owner}`;
        console.warn(reason);
        void load().then(m => {
          if (s.provider === current) m.problem(s, key, 'duplicate', reason);
        }).catch(console.error);
        return noop;
      }
      const notify = () => {
        for (const cb of [...s.listeners]) {
          try { cb(); } catch (e) { console.error(e); }
        }
      };
      const off = own(providers, () => { delete s.provider; notify(); });
      s.provider = { owner, value, off };
      s.clear?.();
      notify();
      return off;
    },
    onChange(key, cb) {
      if (blocked(key)) return noop;
      const { listeners } = slot(key);
      const listener = () => cb();
      listeners.add(listener);
      return own(subscriptions, () => listeners.delete(listener));
    },
    async require(key, options) {
      try {
        // Arm the owner watch before the import. Off/on during the import invalidates
        // this request even though the same stored facade is usable again.
        const status = refused(), start = Date.now();
        const { signal } = lifetime;
        const { request } = await load();
        return await request(viewer, facade, key, slot(key), signal, status, start, options?.timeoutMs);
      } catch (e) {
        return { ok: false, kind: 'failed', reason: String(e) || 'Capability request failed' } as const;
      }
    },
  };
  return { facade, release() {
    lifetime.abort();
    lifetime = new AbortController();
    for (const off of [...subscriptions, ...providers]) off();
  } };
}
