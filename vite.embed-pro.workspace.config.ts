// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { defineConfig } from 'vite';
import { resolve } from 'node:path';
// @ts-expect-error ? shared JavaScript build helper.
import { embedProConfig } from './scripts/embed-pro-config.mjs';

export default defineConfig(embedProConfig({
  coreRoot: __dirname,
  privateRoot: resolve(__dirname, '../realvirtual-web-pro'),
}));
