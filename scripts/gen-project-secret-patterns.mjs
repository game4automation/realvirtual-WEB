// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Same update-and-compare workflow as gen:mcp-docs and RV_UPDATE_MCP_CLASSES.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

if (!existsSync(fileURLToPath(new URL('../../realvirtual-Connect~', import.meta.url)))) {
  console.error('[gen:project-secret-patterns] The realvirtual-Connect~ sibling checkout is required.');
  process.exit(1);
}
const result = spawnSync(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['vitest', 'run', '--config', 'vitest.node.config.ts', 'tests/project-secret-patterns.node.test.ts'],
  {
    stdio: 'inherit',
    env: { ...process.env, RV_UPDATE_PROJECT_SECRET_PATTERNS: '1' },
    shell: process.platform === 'win32',
  },
);
process.exit(result.status ?? 1);
