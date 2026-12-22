// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Type declarations for `test-args-guard.mjs`.
 *
 * Required because the Node tests import the module statically from TypeScript;
 * without it `npx tsc --noEmit` fails with TS7016. Keep in step with the .mjs.
 */

/** Vitest options whose separate next token is a value, not a file. */
export const VALUE_OPTIONS: Set<string>;

export type VitestFileArgsCheck =
  | { ok: true; files: string[] }
  | { ok: false; message: string };

/** Refuses accidental substring filters and, in unattended runs, an implicit full suite. */
export function checkVitestFileArgs(
  args: readonly string[],
  options?: {
    env?: Record<string, string | undefined>;
    cwd?: string;
    exists?: (path: string) => boolean;
  },
): VitestFileArgsCheck;
