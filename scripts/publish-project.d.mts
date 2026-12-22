// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export interface PublishArguments {
  operation?: 'init' | 'preview';
  code?: string | null;
  help: boolean;
  list: boolean;
  project: string | null;
  projectsDir: string | null;
  /** plan-778: every `--library <projectId>=<folder>`. */
  libraries: Record<string, string>;
  /** false with `--no-build`: publish the existing `dist/`. */
  build: boolean;
  dryRun: boolean;
  force: boolean;
  draco?: boolean;
}

/** One discovered project: its manifest, its folder name and the absolute folder. */
export interface DiscoveredProject {
  project: { name: string; code: string; [key: string]: unknown };
  projectDir: string;
  folderName: string;
}

/** A staged file as `collectLocalFiles` reports it. */
export interface StagedFile {
  abs: string;
  rel: string;
  size: number;
}

/** Fills `env` from RV_WEB_DEPLOY_ENV or local production/env files, with workspace fallback; shell values win. */
export function loadDotEnv(root?: string, env?: Record<string, string | undefined>): Record<string, string | undefined>;
export function parsePublishArguments(argv: string[]): PublishArguments;
export function resolveProjectsDir(options?: {
  projectsDir?: string | null;
  env?: Record<string, string | undefined>;
  root?: string;
}): string;
export function pickProject(projects: DiscoveredProject[], wanted: string): DiscoveredProject;
/**
 * Project documents whose `sha256` differs from the published manifest, as staging-relative
 * paths (`p/<path>`). A null/unparsable remote manifest forces every document.
 */
export function changedProjectDocuments(
  localManifestText: string,
  remoteManifestText: string | null | undefined,
): string[];
/** Project bytes first, `index.html` last — the ordering contract, as a sort. */
export function orderForUpload(files: StagedFile[]): StagedFile[];
export function publishedUrl(code: string, options?: {
  zone?: string;
  env?: Record<string, string | undefined>;
}): string;

/** Run the workspace CLI; the client, staging and live HTTP seams keep publish tests offline. */
export function main(argv?: string[], deps?: {
  root?: string;
  beforeCommit?: () => void;
  preview?: Pick<import('./lib/rv-unpublish.mjs').PreviewOptions, 'registrations' | 'list'>;
  env?: Record<string, string | undefined>;
  client?: Pick<import('./_bunny-lib.mjs').BunnyClient, 'listRecursive' | 'getFileIfExists' | 'putFile' | 'purge'> & {
    deleteFile(path: string): Promise<void>;
  };
  stageHostedProject?: typeof import('./_bunny-lib.mjs').stageHostedProject;
  compileProjectDir?: typeof import('./compile-project-scripts.mjs').compileProjectDir;
  runBuild?: (dryRun: boolean, root: string, env: Record<string, string | undefined>) => void;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void>;
