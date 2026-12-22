// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { collectMainBootSources } from './main-boot-contract';
export { mainBootOrderProblems, mainBootAbsenceViolations } from './main-boot-contract';

export const MAIN_BOOT_SOURCE_FILES = ['src/main.ts', ...readdirSync(resolve(__dirname, '../../src/boot'))
  .filter(name => name.endsWith('.ts')).sort().map(name => `src/boot/${name}`)];

export function readMainBootSources() {
  const root = resolve(__dirname, '../..');
  const modules = Object.fromEntries(readdirSync(resolve(root, 'src/boot'))
    .filter(name => name.endsWith('.ts'))
    .map(name => [name, readFileSync(resolve(root, 'src/boot', name), 'utf8')]));
  return collectMainBootSources(readFileSync(resolve(root, 'src/main.ts'), 'utf8'), modules);
}
