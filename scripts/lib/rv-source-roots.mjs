// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Source roots of a delivery (plan-2588 Phase 1, "Werkzeug kanonisch, Quelle Trio").
 *
 * The delivery scripts (`deliver.mjs`, `generate-customer-workspace.mjs`, `bunny-deploy.mjs`) are
 * TOOLS; the trees they stage are SOURCES. Before plan-2588 both were the checkout the script lives
 * in, so a hotfix of an older release base could only be staged with that base's own (outdated)
 * tools. `--core-root`, `--private-root` and `--connect-root` name the sources explicitly; without
 * them everything is exactly as before.
 */

import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

//! The three flags that name the SOURCE trees of a delivery.
export const SOURCE_ROOT_FLAGS = Object.freeze(['--core-root', '--private-root', '--connect-root']);

//! Resolves the source roots of a delivery from `argv`.
//!
//! Without any root flag the answer is today's: the core is `defaultCoreRoot` (the checkout the
//! calling script lives in) and its siblings `realvirtual-WebViewer-Private~` and
//! `realvirtual-Connect~`. A given `--core-root` moves the default siblings with it, so naming the
//! trio's core alone can never pair it with the canonical private tree. Every named root must exist.
//! `explicit` tells a caller whether it has to forward the roots (or pass `sourceRoot` to the build).
export function resolveSourceRoots(argv, defaultCoreRoot) {
  const named = {};
  for (const flag of SOURCE_ROOT_FLAGS) {
    const index = argv.indexOf(flag);
    if (index < 0) continue;
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} needs a directory.`);
    const path = resolve(value);
    if (!existsSync(path)) throw new Error(`${flag} points to a missing directory: ${path}`);
    named[flag] = path;
  }
  const coreRoot = named['--core-root'] ?? resolve(defaultCoreRoot);
  return {
    coreRoot,
    privateRoot: named['--private-root'] ?? resolve(coreRoot, '..', 'realvirtual-WebViewer-Private~'),
    connectRoot: named['--connect-root'] ?? resolve(coreRoot, '..', 'realvirtual-Connect~'),
    explicit: Object.keys(named).length > 0,
  };
}

//! The argv slots the root flags occupy (flag + value), so a caller that scans for a positional
//! argument never reads a root directory as one.
export function sourceRootArgvSlots(argv) {
  const slots = new Set();
  for (const flag of SOURCE_ROOT_FLAGS) {
    const index = argv.indexOf(flag);
    if (index >= 0) { slots.add(index); slots.add(index + 1); }
  }
  return slots;
}

//! The flags that hand resolved source roots on to a child script. Empty when nothing was named,
//! so a child started without roots keeps today's command line byte for byte. A trio without a
//! CONNECT checkout is legal (staging then warns about the missing STEP converter); naming a
//! missing directory would make the child refuse instead, so `--connect-root` is left out then.
export function sourceRootArgv(roots) {
  if (!roots?.explicit) return [];
  return ['--core-root', roots.coreRoot, '--private-root', roots.privateRoot,
    ...(roots.connectRoot && existsSync(roots.connectRoot) ? ['--connect-root', roots.connectRoot] : [])];
}

//! The public feature catalog of a core tree (same name as `FEATURE_CATALOG_FILE` in
//! `_workspace-lib.mjs`, which re-exports this module and so cannot be imported from here).
export const SOURCE_FEATURE_CATALOG_FILE = 'features.catalog.json';

//! The staging options that name the source trees beyond core/private (review round 2, finding 2):
//! the CONNECT checkout the native tools come from, and the feature catalog the generated README and
//! FEATURES.md describe. Both belong to the NAMED core; the staging library's own default is the
//! catalog of the checkout it lives in (the tool), which would describe main's features for an older
//! base. Empty without root flags, so a staging call without them is byte for byte what it was.
export function sourceStagingOptions(roots) {
  if (!roots?.explicit) return {};
  return { connectRoot: roots.connectRoot, featureCatalogPath: join(roots.coreRoot, SOURCE_FEATURE_CATALOG_FILE) };
}

//! The native real form of a path (review round 3, finding 1): SUBST drives, junctions, symlinks
//! and 8.3 short names resolved, as `release-cut` writes them into the marker. A path that does not
//! exist (yet) is resolved through its nearest existing ancestor and keeps its missing tail, so
//! `<alias>/projects` and `<native>/projects` still compare equal before the folder is created.
export function nativeRealPath(path) {
  let head = resolve(path);
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync.native(head);
      return tail.length ? join(real, ...tail) : real;
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      tail.unshift(basename(head));
      head = parent;
    }
  }
}

//! Two paths name the same directory: natively resolved (an alias path and the native path of the
//! marker are the same tree), trailing separators ignored, case-insensitive on Windows.
export function sameDirectory(a, b) {
  const norm = (path) => {
    const absolute = nativeRealPath(path).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  };
  return norm(a) === norm(b);
}

//! Review round 2, finding 1: with explicit source roots a deploy's projects (and with them the
//! register and the tier manifest the staging derives from the project path) are those of the NAMED
//! private tree, `<privateRoot>/projects`. A projects directory from `--projects-dir` or
//! `BUNNY_PRIVATE_PROJECTS_DIR` that names anything else — typically main's projects left in the
//! environment — would ship main's projects and entitlements under the base's code, so it is a
//! problem to refuse BEFORE anything is built. So is a release marker of the named core that names
//! another private tree. Without root flags: no problems, exactly as before.
export function explicitProjectsDirProblems(roots, { projectsDir = null, envProjectsDir = null, releasePrivateRoot = null } = {}) {
  if (!roots?.explicit) return [];
  const expected = join(roots.privateRoot, 'projects');
  const problems = [];
  for (const [source, dir] of [['--projects-dir', projectsDir], ['BUNNY_PRIVATE_PROJECTS_DIR', envProjectsDir]]) {
    if (dir && !sameDirectory(dir, expected)) {
      problems.push(`${source} ${resolve(dir)} contradicts --private-root ${roots.privateRoot}: with explicit source roots `
        + `the projects are ${expected}. Unset ${source} or point it there; a deploy never mixes trees.`);
    }
  }
  if (releasePrivateRoot && !sameDirectory(releasePrivateRoot, roots.privateRoot)) {
    problems.push(`The release marker of ${roots.coreRoot} names the private tree ${releasePrivateRoot}, not --private-root ${roots.privateRoot}.`);
  }
  return problems;
}
