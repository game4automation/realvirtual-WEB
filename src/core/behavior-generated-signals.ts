// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { BEHAVIOR_SIGNALS_KEY } from './behavior-runtime';
import { signalDeclarationKey } from './behaviors';
import { SignalStore } from './engine/rv-signal-store';
import { setTrackedSignal, trackedSignalOf } from './engine/rv-signal-construction';
import type { GeneratedSignalRemoval, GeneratedSignalRemover } from './behavior-signal-lifecycle';

/** Loaded and injected by storage, never by the eager behavior manager. */
export const removeGeneratedSignals: GeneratedSignalRemover = (bind, unused, state) => {
  const { host, signals, containers } = state;
  const container = bind.signalsContainer;
  const declarations = bind.signalDeclarations;
  const extras = declarations?.root.userData.realvirtual;
  if (declarations && extras?.[BEHAVIOR_SIGNALS_KEY]) {
    // Keys include the root-local bind owner, so another bind declaring the
    // same signal retains its record, even after the extras bag was cloned.
    const counts = new Map<string, number>();
    for (const key of declarations.keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    const remaining = (extras[BEHAVIOR_SIGNALS_KEY] as { Name?: unknown; Type?: unknown }[]).filter(record => {
      const key = signalDeclarationKey(record), count = counts.get(key) ?? 0;
      if (!count) return true;
      counts.set(key, count - 1);
      return false;
    });
    if (remaining.length) extras[BEHAVIOR_SIGNALS_KEY] = remaining;
    else delete extras[BEHAVIOR_SIGNALS_KEY];
  }
  let removedNode = false;
  for (const node of unused) {
    const generated = signals.get(node)!;
    signals.delete(node);
    const store = host?.signalStore;
    if (store instanceof SignalStore) {
      const tracked = trackedSignalOf(store, node);
      store.unregisterPath(tracked?.path ?? generated.path, tracked?.name ?? generated.name);
      setTrackedSignal(store, node, null);
    }
    host?.registry?.unregisterSubtree?.(node);
    node.removeFromParent();
    removedNode = true;
  }
  if (container && containers.has(container) && container.children.length === 0) {
    host?.registry?.unregisterSubtree?.(container);
    container.removeFromParent();
    removedNode = true;
  }
  if (removedNode) state.refresh();
};

/** Plugins pass this token back to core without inspecting or implementing it. */
export const generatedSignalRemoval: GeneratedSignalRemoval =
  removeGeneratedSignals as GeneratedSignalRemover & GeneratedSignalRemoval;

/** Runtime-only features also release generated signals on clear/removal. */
export const transientGeneratedSignalRemoval: GeneratedSignalRemoval = Object.assign(
  ((...args: Parameters<GeneratedSignalRemover>) => removeGeneratedSignals(...args)) as GeneratedSignalRemover & GeneratedSignalRemoval,
  { removeOnDispose: true },
);
