// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Type declarations for `generate-sbom.mjs` (plan-2574 Phase 4).
 *
 * Required because the Node test imports the module statically from TypeScript;
 * without it `npm run typecheck` fails with TS7016. Keep in step with the .mjs —
 * nothing ties the two together at compile time.
 */

/** Same contract as `spawnSync(..., { encoding: 'utf8' })`. */
export interface SbomRunResult {
  status: number | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
}
export type SbomRunner = (command: string, args: string[], options: { cwd: string }) => SbomRunResult;

export interface CycloneDxComponent {
  'bom-ref': string;
  name: string;
  version: string;
  [key: string]: unknown;
}
export interface CycloneDxDependency {
  ref: string;
  dependsOn: string[];
}
export interface CycloneDxBom {
  bomFormat: 'CycloneDX';
  specVersion: string;
  serialNumber: string;
  metadata: { component?: { 'bom-ref'?: string; [key: string]: unknown }; [key: string]: unknown };
  components: CycloneDxComponent[];
  dependencies: CycloneDxDependency[];
  [key: string]: unknown;
}

export interface SbomOptions {
  runner?: SbomRunner;
  /** Package-name prefixes that must not appear (e.g. `@nvidia/` for the pruned private package). */
  forbiddenPrefixes?: string[];
}

export const SBOM_ARGS: readonly string[];
export function defaultSbomRunner(command: string, args: string[], options: { cwd: string }): SbomRunResult;
export function runtimePackageIds(lock: unknown): Set<string>;
export function filterSbomToRuntime(sbom: Record<string, any>, lock: unknown): { sbom: Record<string, any>; missing: string[] };
export function normalizeSbom<T extends Record<string, any>>(sbom: T): T;
export function generateSbom(dir: string, options?: SbomOptions): CycloneDxBom;
export function writeSbom(dir: string, outputPath: string, options?: SbomOptions): CycloneDxBom;
/** Workspace-relative paths of the two delivered SBOMs. */
export const WORKSPACE_SBOM_FILES: Readonly<{ core: string; private: string }>;
export function writeWorkspaceSboms(workspaceRoot: string, coreDir: string, privateDir: string, options?: SbomOptions):
  { core: CycloneDxBom; private: CycloneDxBom };
