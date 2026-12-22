// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** The part of the node registry the resolution needs (node-identity: user input goes through `findNodeForUser`). */
interface UserRegistry {
  findNodeForUser?(input: string): { node: unknown } | null;
  getPathForNode?(node: never): string | null;
}

export type DesComponentResolution =
  | { kind: 'ok'; path: string }
  | { kind: 'none' }
  | { kind: 'ambiguous'; candidates: string[] };

const unique = (list: string[]): string[] => [...new Set(list)];

/**
 * Resolves ONE user-typed component name to the path of a `des.stats` component. `known` are the paths
 * `des.stats` lists. Order: (1) exact des.stats path; (2) `findNodeForUser` -> the DES component at that node
 * or in its subtree (a placement and its same-named content are one thing to the user); (3) when the
 * registry finds nothing or is ambiguous: des.stats paths with a placement segment (any non-last segment)
 * equal to the input, else with the last segment equal to it. Only des.stats paths are ever returned, never an
 * arbitrary node. Two different DES components stay `ambiguous` with their candidate paths.
 */
export function resolveDesComponentForUser(
  registry: UserRegistry | null | undefined, input: string, known: readonly string[],
): DesComponentResolution {
  const wanted = input.trim();
  if (known.includes(wanted)) return { kind: 'ok', path: wanted };
  const node = registry?.findNodeForUser?.(wanted)?.node ?? null;
  const nodePath = node ? registry!.getPathForNode?.(node as never) ?? null : null;
  let candidates = nodePath ? known.filter(p => p === nodePath || p.startsWith(nodePath + '/')) : [];
  if (!candidates.length) {
    candidates = known.filter(p => p.split('/').slice(0, -1).includes(wanted));
    if (!candidates.length) candidates = known.filter(p => p.split('/').at(-1) === wanted);
  }
  const paths = unique(candidates);
  if (paths.length === 1) return { kind: 'ok', path: paths[0] };
  return paths.length ? { kind: 'ambiguous', candidates: paths } : { kind: 'none' };
}
