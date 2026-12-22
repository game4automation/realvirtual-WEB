// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useSyncExternalStore } from 'react';
import { commandRegistry, type CommandImpl } from '../core/hmi/rv-command-registry';
import { readLocalStorage, removeLocalStorage, writeLocalStorage } from '../core/hmi/rv-storage-keys';
import type { RVViewer } from '../core/rv-viewer';
import { isReleased } from '../core/rv-release-gate';

// Like the other hierarchy preferences, both values are shared by viewers
// on this origin. Storage events only reach other tabs.
function preference<T>(key: string, parse: (raw: string | null) => T) {
  const listeners = new Set<() => void>();
  const read = () => parse(readLocalStorage(key));
  let current: T;
  function publish(value: T) {
    current = value;
    for (const listener of listeners) listener();
  }
  function onStorage(event: StorageEvent) {
    if (!event.key || event.key === key) publish(read());
  }
  function subscribe(listener: () => void) {
    if (!listeners.size) {
      current = read();
      window.addEventListener('storage', onStorage);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) window.removeEventListener('storage', onStorage);
    };
  }
  const snapshot = () => listeners.size ? current : read();
  return {
    useValue: () => useSyncExternalStore(subscribe, snapshot),
    set(value: T) {
      if (value === null) removeLocalStorage(key);
      else writeLocalStorage(key, String(value));
      publish(value);
    },
  };
}

export const modes = ['Selection', 'Hover', 'Off'] as const;
export type SignalsMode = typeof modes[number];
const mode = preference<SignalsMode>('rv-hierarchy-signals-mode', raw => modes.find(value => value === raw) ?? 'Selection');
export const useSignalsMode = mode.useValue;
export const signalsHeight = preference('rv-hierarchy-signals-height', raw => {
  const height = Number(raw);
  return Number.isSafeInteger(height) && height > 0 ? height : null;
});

const id = 'ui.hierarchy.setSignalsMode';
const impl: CommandImpl<{ mode: SignalsMode }> = {
  enabled: (_, args) => modes.includes(args?.mode) ? true
    : { kind: 'invalid-args', reason: 'Choose Selection, Hover or Off.' },
  run: (_, args) => { mode.set(args.mode); return args.mode; },
};

export function ensureSignalsModeCommand() {
  if (commandRegistry.get(id)) return;
  commandRegistry.register({
    id, label: 'Set hierarchy signals mode (Selection, Hover or Off)', scope: 'none', readOnly: false,
    argsSchema: { mode: 'string' }, available: true, availableNow: () => isReleased('hierarchy.selectionSignals'),
    unavailableReason: 'Hierarchy signals unavailable', eagerImpl: impl, impl: async () => impl,
  });
}

export function setSignalsMode(viewer: RVViewer | undefined, mode: string) {
  // Settings can open before the first scene activates the plugin.
  ensureSignalsModeCommand();
  return commandRegistry.execute(id, { mode }, { viewer, origin: 'ui' });
}
