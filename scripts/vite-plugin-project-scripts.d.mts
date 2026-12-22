// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import type { Plugin } from 'vite';
import type { CompileProjectResult } from './compile-project-scripts.mjs';
export function projectScriptsPlugin(options?: {
  projectRoots?: string[];
  compile?: (projectDir: string, options?: { force?: boolean }) => Promise<CompileProjectResult>;
  debounceMs?: number;
}): Plugin;
