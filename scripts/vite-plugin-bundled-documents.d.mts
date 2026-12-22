// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Plugin } from 'vite';

export function bundledDocumentsPlugin(viteRoot: string): Plugin;
export function modelNamesPlugin(): Plugin[];
export function pluginSourceMetaPlugin(): Plugin[];
export function pluginMetadataGuardPlugin(): Plugin;
