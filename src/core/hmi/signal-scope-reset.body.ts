// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Pure candidate calculation, loaded before the reset transaction or mutation. */
import type { SignalRenameViewerLike } from '../engine/rv-signal-rename';
import { instanceScopePrefixResolver } from '../engine/rv-instance-scope';
import { instanceScopeWithSubstitution } from '../engine/rv-instance-scope-edit';
import { resolveSignalName, trackedSignalOf } from '../engine/rv-signal-construction';
import { isReleased } from '../rv-release-gate';
import { overrideBaseOf } from '../engine/rv-asset-reference';
import type { StoredReferenceLike } from '../engine/rv-node-registry';

export function signalScopeResetWouldRename(
  viewer: SignalRenameViewerLike | null | undefined, nodePath: string,
  changes: Record<string, Record<string, unknown>>,
): boolean {
  if (!isReleased('signals.placementLocal')) return false;
  const registry = viewer?.registry, store = viewer?.signalStore, node = registry?.getNode(nodePath);
  if (!registry || !store || !node) return false;
  const prefix = changes.InstanceScope;
  const edit = prefix && Object.prototype.hasOwnProperty.call(prefix, 'PrefixNode')
    ? { node, prefixNode: prefix.PrefixNode } : undefined;
  const currentResolver = instanceScopePrefixResolver(registry);
  const base = edit && overrideBaseOf(node, 'InstanceScope', 'PrefixNode');
  const resolver: ReturnType<typeof instanceScopePrefixResolver> = (marker, reference) => {
    if (marker === node && base && reference && typeof reference === 'object'
      && ('address' in reference || 'unresolvedPath' in reference)) {
      const result = registry.readStoredRef(marker, reference as StoredReferenceLike, { context: base.context });
      return result.status === 'resolved' ? result.node : null;
    }
    return currentResolver(marker, reference);
  };
  let renamed = false;
  registry.forEachNode((path, signal) => {
    if (renamed || registry.getPathForNode(signal) !== path) return;
    const tracked = trackedSignalOf(store, signal);
    if (!tracked) return;
    const data = signal.userData.realvirtual?.[tracked.type];
    if (!data) return;
    const fields = signal === node ? changes[tracked.type] : undefined;
    if (!edit && (!fields || !Object.prototype.hasOwnProperty.call(fields, 'Global'))) return;
    const next = fields && Object.prototype.hasOwnProperty.call(fields, 'Global') ? { ...data, Global: fields.Global } : data;
    renamed = resolveSignalName(signal, next, tracked.override,
      { scope: instanceScopeWithSubstitution(signal, edit, resolver) }).runtime !== tracked.name;
  });
  return renamed;
}
