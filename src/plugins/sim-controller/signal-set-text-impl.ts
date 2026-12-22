// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { parseSignalType } from '../../interfaces/base-industrial-interface';
import type { SignalStore } from '../../core/engine/rv-signal-store';
import type { CommandImpl } from '../../core/hmi/rv-command-registry';
import {
  NO_SIGNAL_STORE, signalNotFound, placementRootsOfAsset, signalPathInInstance,
  writerFor, fanOutSignal, type SignalSetArgs,
} from './sim-commands';

/** Text validation and writes load only when the command is requested. */
export const signalSetText: CommandImpl<SignalSetArgs<string>, Record<string, unknown>> = {
  enabled: (ctx, a) => {
    const store = ctx.viewer.signalStore;
    if (!store) return { reason: NO_SIGNAL_STORE };
    if (typeof a?.name !== 'string' || !a.name) return { reason: 'name is required' };
    if (typeof a?.value !== 'string') return { reason: 'value must be a string' };
    let names = [a.name];
    if (a.asset) {
      const registry = ctx.viewer.registry;
      if (!registry) return { reason: 'No viewer' };
      const roots = placementRootsOfAsset(ctx.viewer, a.asset);
      names = roots.flatMap((root) => {
        const path = signalPathInInstance(root, a.name, registry, store);
        const name = path ? store.exactNameForPath(path) : undefined;
        return name === undefined ? [] : [name];
      });
      if (names.length === 0) return { reason: `No text signal "${a.name}" found in asset "${a.asset}"` };
    }
    for (const name of names) {
      if (store.get(name) === undefined) return { reason: signalNotFound(name) };
      const plcType = store.getType(name);
      if (!plcType || parseSignalType(plcType).type !== 'text') {
        return { reason: `Signal "${name}" is not a text signal` };
      }
    }
    return true;
  },
  run: (ctx, a) => {
    if (a.asset) return fanOutSignal(ctx, a.name, a.value, a.asset);
    const store = ctx.viewer.signalStore as SignalStore;
    const previous = store.get(a.name);
    writerFor(store, ctx.origin).set(a.name, a.value);
    return { name: a.name, value: store.get(a.name), previous };
  },
};
