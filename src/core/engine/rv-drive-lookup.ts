// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import { parseNodeAddress } from './rv-node-id';

/** Only registry capabilities: shared command infrastructure, independent of component type. */
export interface ComponentLookupDeps {
  readonly registry?: Pick<NodeRegistry,
    'getNodeExact' | 'getPathForNode' | 'getAddressForNode' | 'getNodeByAddress'
    | 'getComponentsAt' | 'getAll' | 'findNodeForUser'> | null;
}

export interface ComponentCandidate {
  readonly path: string;
  readonly address: string | null;
}

export type ComponentUserResolution<T> =
  | ({ readonly kind: 'hit'; readonly component: T } & ComponentCandidate)
  | { readonly kind: 'ambiguous'; readonly candidates: ComponentCandidate[] }
  | { readonly kind: 'not-found' };

/**
 * Resolve typed user input only; never use this guessing policy for stored references.
 * Exact paths, occurrence-qualified addresses and authored paths precede the bounded
 * candidate scan. Only instances of the requested type compete, never bare NodeIds.
 * Missing identity stays null; looking up a command argument never authors identity.
 */
export function resolveComponentForUser<T = unknown>(
  deps: ComponentLookupDeps | null | undefined, input: string, type: string,
): ComponentUserResolution<T> {
  try {
    const registry = deps?.registry;
    const wanted = typeof input === 'string' ? input.trim().replace(/^\/+/, '') : '';
    if (!registry || !wanted) return { kind: 'not-found' };

    const atNode = (node: Object3D | null): ComponentUserResolution<T> | null => {
      if (!node) return null;
      const path = registry.getPathForNode(node);
      if (path === null) return null;
      const entry = registry.getComponentsAt(path).find(([key]) => key === type);
      return entry ? { kind: 'hit', component: entry[1] as T, path, address: registry.getAddressForNode(node) } : null;
    };

    const exact = atNode(registry.getNodeExact(wanted));
    if (exact) return exact;

    // Addresses never fall through to name/suffix guessing when unresolved.
    if (wanted.includes('#')) {
      const { nodeId, occurrence } = parseNodeAddress(wanted);
      return atNode(registry.getNodeByAddress(nodeId, occurrence)) ?? { kind: 'not-found' };
    }

    const user = registry.findNodeForUser(wanted);
    if (user && user.via !== 'guess') {
      const authored = atNode(user.node);
      if (authored) return authored;
    }

    const matches = new Map<T, ComponentCandidate>();
    for (const { path: registeredPath, instance } of registry.getAll<T>(type)) {
      const node = registry.getNodeExact(registeredPath);
      const path = (node && registry.getPathForNode(node)) ?? registeredPath;
      if (path !== wanted && !path.endsWith('/' + wanted) && node?.name !== wanted) continue;
      if (!matches.has(instance)) matches.set(instance, { path, address: node ? registry.getAddressForNode(node) : null });
    }
    if (matches.size === 1) {
      const [component, candidate] = matches.entries().next().value!;
      return { kind: 'hit', component, ...candidate };
    }
    if (matches.size > 1) {
      return { kind: 'ambiguous', candidates: [...matches.values()]
        .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).slice(0, 10) };
    }
  } catch { /* A malformed typed target must remain a refusal, never an exception. */ }
  return { kind: 'not-found' };
}
