// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * The files that make up the former connect-store.ts (plan-2364 3b). Other connect-*.ts modules (commands, performance, nvl ...)
 * are their own surfaces and not part of the store's writer rules; a new store split file must be added here.
 */
export const CONNECT_STORE_SOURCE_FILES: string[] = ['store', 'state', 'types', 'rest', 'config-ops', 'signal-ops', 'profiles']
  .map((name) => `src/core/hmi/connect-${name}.ts`)
  .concat('src/core/hmi/rv-connect-interface-normalize.ts');

export function readConnectStoreSourceFiles(root: string = ROOT): Record<string, string> {
  return Object.fromEntries(CONNECT_STORE_SOURCE_FILES.map((file) => [file, readFileSync(resolve(root, file), 'utf8')]));
}

export function readConnectStoreSources(root: string = ROOT): string {
  return Object.values(readConnectStoreSourceFiles(root)).join('\n');
}
