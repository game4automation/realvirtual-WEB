// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2588: the source-root flags of a delivery. */
export const SOURCE_ROOT_FLAGS: readonly ['--core-root', '--private-root', '--connect-root'];
/** plan-2588: the source trees a delivery stages; `explicit` is false when no root flag was given. */
export interface SourceRoots { coreRoot: string; privateRoot: string; connectRoot: string; explicit: boolean }
/** Without root flags: `defaultCoreRoot` and its siblings, exactly as before plan-2588. */
export function resolveSourceRoots(argv: readonly string[], defaultCoreRoot: string): SourceRoots;
/** The argv indices (flag and value) the root flags occupy. */
export function sourceRootArgvSlots(argv: readonly string[]): Set<number>;
/** The flags that forward explicit roots to a child script; `[]` when nothing was named. */
export function sourceRootArgv(roots: Pick<SourceRoots, 'coreRoot' | 'privateRoot' | 'explicit'> & { connectRoot: string | null } | null | undefined): string[];
/** plan-2588 review round 2: the feature catalog file of a core tree. */
export const SOURCE_FEATURE_CATALOG_FILE: 'features.catalog.json';
/** Staging options of explicit roots (CONNECT checkout, feature catalog); `{}` without root flags. */
export function sourceStagingOptions(roots: SourceRoots | null | undefined): { connectRoot?: string; featureCatalogPath?: string };
/** plan-2588 review round 3: the native real path (SUBST, junctions, short names resolved); a missing tail is kept. */
export function nativeRealPath(path: string): string;
/** Two paths name the same directory after native resolution (case-insensitive on Windows). */
export function sameDirectory(a: string, b: string): boolean;
/** Problems of a projects directory / release marker that contradict explicit roots; `[]` without root flags. */
export function explicitProjectsDirProblems(
  roots: SourceRoots | null | undefined,
  options?: { projectsDir?: string | null; envProjectsDir?: string | null; releasePrivateRoot?: string | null },
): string[];
