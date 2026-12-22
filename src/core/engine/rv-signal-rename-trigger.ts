// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Cache-independent trigger calculation shared with the synchronous history guard. */
import type { SignalRenameViewerLike } from './rv-signal-rename';
import { SIGNAL_TYPES, resolveSignalName, trackedSignalOf } from './rv-signal-construction';
import { instanceScopePrefixResolver } from './rv-instance-scope';
import { instanceScopePrefixTarget, instanceScopeWithSubstitution } from './rv-instance-scope-edit';

export type SignalRenameTrigger =
  | { kind: 'rename-node'; nodePath: string; prev: string; value: string }
  | { kind: 'set-field'; nodePath: string; componentType: string; field: 'Global' | 'PrefixNode'; prev: unknown; value: unknown; unset?: boolean };

export interface SignalRenameMove { oldName: string; newName: string; owners: string[] }

/** Pure, cache-independent candidate calculation, also used by entry points and history guards. */
export function computeSignalRenameMoves(viewer: SignalRenameViewerLike, trigger: SignalRenameTrigger): {
  moves: SignalRenameMove[]; blockers: string[];
} {
  const registry = viewer.registry, store = viewer.signalStore;
  const node = registry?.getNode(trigger.nodePath);
  if (!registry || !node) return { moves: [], blockers: ['The scope edit target is no longer available.'] };
  if (!store) return { moves: [], blockers: [] };
  const edit = trigger.kind === 'rename-node' ? { node, name: trigger.value }
    : trigger.field === 'PrefixNode' ? { node, prefixNode: trigger.value } : undefined;
  const grouped = new Map<string, SignalRenameMove>();
  const resolvePrefix = instanceScopePrefixResolver(registry);
  const blockers: string[] = [];
  registry.forEachNode((path, signal) => {
    if (registry.getPathForNode(signal) !== path) return;
    const tracked = trackedSignalOf(store, signal);
    if (!tracked) return;
    if (trigger.kind === 'set-field' && trigger.field === 'Global' && signal !== node) return;
    const data = signal.userData?.realvirtual?.[tracked.type] as Record<string, unknown> | undefined;
    if (!data || !SIGNAL_TYPES.includes(tracked.type)) return;
    const nextData = trigger.kind === 'set-field' && trigger.field === 'Global' && signal === node
      ? { ...data, Global: trigger.value === true } : data;
    const scope = instanceScopeWithSubstitution(signal, edit, resolvePrefix);
    if (edit && scope === instanceScopeWithSubstitution(signal, undefined, resolvePrefix) && signal !== node) return;
    const newName = resolveSignalName(signal, nextData, tracked.override, { scope,
      ...(signal === node && trigger.kind === 'rename-node' ? { nodeName: trigger.value } : {}) }).runtime;
    if (tracked.name === newName) return;
    const previous = grouped.get(tracked.name);
    if (previous && previous.newName !== newName) blockers.push(`The owners of "${tracked.name}" would move to different names.`);
    else if (previous) previous.owners.push(path);
    else grouped.set(tracked.name, { oldName: tracked.name, newName, owners: [path] });
  });
  if (trigger.kind === 'rename-node' && grouped.size) {
    registry.forEachNode((path, marker) => {
      if (registry.getPathForNode(marker) === path && instanceScopePrefixTarget(marker, resolvePrefix) === node) {
        blockers.push(`"${path}" uses this node as its PrefixNode. Change the marker's PrefixNode field instead.`);
      }
    });
  }
  for (const move of grouped.values()) {
    const outside = store.registeredPaths(move.oldName).filter(p => !p.startsWith('__iface__/') && !move.owners.includes(p));
    if (outside.length) blockers.push(`The signal "${move.oldName}" also belongs to nodes outside this batch: ${outside.join(', ')}.`);
  }
  return { moves: [...grouped.values()], blockers };
}

