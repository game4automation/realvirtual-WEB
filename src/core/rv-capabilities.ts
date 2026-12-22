// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';

/** Neutral service contracts. Extend by module augmentation outside the participating plugins. */
export interface Capabilities {
  'scenario.active': ScenarioActiveService;
}

export interface ScenarioActiveService {
  current(): Object3D | null;
  onChange(cb: (active: Object3D | null) => void): () => void;
}

export type CapabilityKey = keyof Capabilities & string;
export type CapabilityResult<T> =
  | { ok: true; value: T }
  | { ok: false; kind: 'unprovided' | 'unavailable' | 'not-provided' | 'failed' | 'released' | 'timeout'; reason: string };

export interface PluginCapabilitiesFacade {
  provide<K extends CapabilityKey>(key: K, service: Capabilities[K]): () => void;
  get<K extends CapabilityKey>(key: K): Capabilities[K] | undefined;
  require<K extends CapabilityKey>(key: K, options?: { timeoutMs?: number }): Promise<CapabilityResult<Capabilities[K]>>;
  /** Arrival or departure only. Read the current service again with get. */
  onChange(key: CapabilityKey, cb: () => void): () => void;
}

/** Per-key registry slot (internal to the registry and its lazy request module). */
export interface CapabilitySlot {
  provider?: { owner: string; value: unknown; off: () => void };
  listeners: Set<() => void>;
  /** Installed only by a diagnostic, so successful registrations never load request code. */
  clear?: () => void;
}

