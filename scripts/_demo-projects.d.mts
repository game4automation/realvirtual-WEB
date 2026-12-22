// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

//! Type declarations for _demo-projects.mjs; keep in sync with its runtime exports.
import type { ProjectIgnoreRule } from './_rv-guards.mjs';
import type { LibrarySources } from './lib/rv-library-trim.mjs';
import type { LibraryTrimPlan } from '../src/core/project/rv-library-trim-core.mjs';

export const DEMO_PROJECTS_PREFIX: 'projects';
export const DEMO_PROJECTS_LIST_FILE: 'demo-projects.json';
export const DEMO_CODE_RE: RegExp;
export const DEMO_COPY_EXTENSIONS: Set<string>;
export const DEMO_CONTROL_FILES: string[];
export const DEMO_MANAGED_TOP_LEVEL: string[];

export type DemoProjectsGit = (args: string[], cwd: string) => { status: number | null; stdout: string };

export interface DemoProjectPlan {
  code: string;
  name: string;
  folder: string;
  srcDir: string;
  ignoreRules: ProjectIgnoreRule[];
  files: string[];
  denied: { rel: string; reason: string }[];
  symlinks: string[];
  /** Paths of `devOnly` rows, pruned from the copy after staging (plan-2331 B10'). */
  devOnly?: string[];
  startDocument?: string;
  thumbnail?: string;
  libraryPlan?: LibraryTrimPlan;
  librarySources?: LibrarySources;
  libraryGit?: DemoProjectsGit;
}

export interface DemoProjectsPlan {
  projects: DemoProjectPlan[];
  privateRoot: string;
  trustedLibraryCodeKeys?: string[];
}

export interface DemoProjectListEntry {
  code: string;
  name: string;
  href: string;
  thumbnail?: string;
}

export interface DemoProjectsList {
  schemaVersion: 1;
  projects: DemoProjectListEntry[];
}

export function planDemoProjects(privateRoot: string, options?: { git?: DemoProjectsGit; librarySources?: LibrarySources }): DemoProjectsPlan;
export const DEMO_PROJECTS_REFERENCE_REF: string;
export function assertDemoProjectsComplete(
  plan: DemoProjectsPlan,
  privateRoot: string | null | undefined,
  options?: { git?: DemoProjectsGit; env?: Record<string, string | undefined> },
): { ref: string; allowedMissing: string[] };
export function stageDemoProjects(distDir: string, plan: DemoProjectsPlan, options?: {
  /** False only for projects-only staging; the real demo build checks its staged app library. */
  appLibraryStaged?: boolean;
}): {
  projects: DemoProjectListEntry[];
  list: DemoProjectsList;
};
export function demoProjectsReportLines(plan: DemoProjectsPlan): string[];
export function isDemoProjectManifestRel(rel: string): boolean;
export function demoUploadRank(rel: string): 0 | 1 | 2;
