// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function panelModules(root: string, directory = 'src/core/hmi/connect'): string[] {
  return readdirSync(resolve(root, directory), { withFileTypes: true }).flatMap(entry => {
    const file = `${directory}/${entry.name}`;
    return entry.isDirectory() ? panelModules(root, file) : /\.tsx?$/.test(file) ? [file] : [];
  }).sort();
}

/** Include future components and field families so absence guards cannot lose coverage. */
export const CONNECT_PANEL_SOURCE_FILES = ['src/core/hmi/ConnectPanel.tsx', 'src/core/hmi/ConnectFileSection.tsx', 'src/core/hmi/ConnectAutoMapSection.tsx', ...panelModules(ROOT)];

export function readConnectPanelSourceFiles(root: string = ROOT): Record<string, string> {
  const files = ['src/core/hmi/ConnectPanel.tsx', 'src/core/hmi/ConnectFileSection.tsx', 'src/core/hmi/ConnectAutoMapSection.tsx', ...panelModules(root)];
  return Object.fromEntries(files.map(file => [file, readFileSync(resolve(root, file), 'utf8')]));
}

export function readConnectPanelSources(root: string = ROOT): string {
  return Object.values(readConnectPanelSourceFiles(root)).join('\n');
}
