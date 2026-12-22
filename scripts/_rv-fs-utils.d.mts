// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Dirent } from 'node:fs';

/** Converts a path to forward slashes. */
export function toPosix(path: string): string;
/** Reads and parses a JSON file; `label` names the file in the error message. */
export function readJson(path: string, label?: string): unknown;
/**
 * Depth-first tree walk. The visitor receives `(absolute, relativePath, entry)` and may return
 * `false` for a directory to skip its subtree. A missing root is not an error.
 */
export function walk(
  root: string,
  visitor: (absolute: string, relativePath: string, entry: Dirent) => boolean | void,
  relativeRoot?: string,
): void;
/** Compiles a glob pattern (`*`, `**`) into an anchored regular expression. */
export function globRegex(pattern: string): RegExp;
/** The literal path prefix of a glob pattern, before its first wildcard. */
export function fixedPrefix(pattern: string): string;
/** True when two glob patterns can match a common path. */
export function patternsOverlap(a: string, b: string): boolean;
/** True when `candidate` lies inside `root` (or is `root`). */
export function isWithin(root: string, candidate: string): boolean;
/** Throws when `path` is a symbolic link or junction. */
export function assertNotLink(path: string): void;
/** Copies a tree; `filter` receives the source-relative path and the entry and decides what is copied. */
export function copyTree(
  source: string,
  destination: string,
  filter?: (relativePath: string, entry: Dirent) => boolean,
  sourceRoot?: string,
): void;
