// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const VIEWER_SOURCE_FILES: string[] = [
  'src/core/rv-viewer.ts',
  'src/core/rv-viewer-features.ts',
  ...readdirSync(resolve(ROOT, 'src/core/viewer')).filter((file) => file.endsWith('.ts')).sort()
    .map((file) => `src/core/viewer/${file}`),
];

export function readViewerSources(root: string = ROOT): string {
  return VIEWER_SOURCE_FILES.map((file) => readFileSync(resolve(root, file), 'utf8')).join('\n');
}
