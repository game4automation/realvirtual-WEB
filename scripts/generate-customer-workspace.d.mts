// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Type declarations for `generate-customer-workspace.mjs` (see `_rv-guards.d.mts`).
 *
 * The script had no sidecar until plan-479 Phase 7, because its only test
 * (`tests/customer-workspace.node.test.ts`) is one of the private excludes and
 * therefore never reached `tsc`. `compileStagedProjectScripts` is tested from a
 * public file, so the declaration is now needed — and only the exports a test
 * may reach are declared, not the module's private machinery.
 */

/** `--projects a b c`, `--projects a,b`, or both. `[]` when the flag is absent. */
export function listArg(args: string[], name: string): string[];

/**
 * Build the `.js` sibling of every `scriptRef` in the STAGED project copies.
 *
 * Rejects when any script fails to compile, which stops the delivery before
 * anything is committed or pushed.
 */
export function compileStagedProjectScripts(
  workspaceRoot: string,
  projectKeys: readonly string[],
): Promise<void>;

export function snapshotPush(options: {
  workspaceRoot: string;
  remote: string;
  version: string;
  plasticChangeset?: number | null;
  push?: boolean;
  coreRoot?: string | null;
  replaceProjects?: string[];
  force?: boolean;
  acceptNewPrivateFiles?: boolean;
  /** plan-679 Phase 4: the approved new private files (release path) instead of the blanket flag. */
  approvedPrivateFiles?: string[] | null;
}): {
  pushed: boolean;
  remote: string;
  message: string;
  snapshot: unknown;
  preview?: unknown;
  baselineTag?: string;
};

/**
 * plan-2588 review round 3: the diagnosis package of a `--stage-only` run — `--connect-artifacts`
 * or a `--rag-cache` hit is taken, `--no-rag`/projectless yields `null`, anything else throws
 * before a build starts. `deps` (build, computeKey) reaches resolveRagPair.
 */
export function stageOnlyRagPair(
  args: string[],
  projectKey: string | null,
  projectDir: string | null,
  deps?: { build?: (output: string) => unknown; computeKey?: (input: Record<string, unknown>) => string },
): { dir: string; cache: { key: string; ragZipSha256: string; projectConfigSha256: string; hit: boolean } | null } | null;