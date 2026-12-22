// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Fixture generation only: does not load Vitest or execute tests.
import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'vite';
if (process.env.RV_UPDATE_ROBOT_PROGRAM_GOLDENS !== '1') {
  throw new Error('Set RV_UPDATE_ROBOT_PROGRAM_GOLDENS=1 to deliberately update fixtures.');
}
// Canonicalize Windows junctions so source imports share one solver/config registry.
const server = await createServer({ root: realpathSync.native(new URL('..', import.meta.url)), configFile: false, server: { middlewareMode: true },
  optimizeDeps: { noDiscovery: true, include: [] } });
try {
  const emitGoldenFiles = process.argv.includes('--product')
    ? (await server.ssrLoadModule('/tests/helpers/robot-program-product-golden.ts')).emitProductGoldenFiles
    : process.argv.includes('--frames')
    ? (await server.ssrLoadModule('/tests/helpers/robot-program-frame-golden.ts')).emitFramedGoldenFiles
    : (await server.ssrLoadModule('/tests/helpers/robot-program-golden.ts')).emitGoldenFiles;
  const directory = new URL('../tests/fixtures/robot-program/', import.meta.url);
  await mkdir(directory, { recursive: true });
  for (const [name, content] of Object.entries(await emitGoldenFiles())) {
    await writeFile(new URL(name, directory), content);
    console.log(`Generated ${name}`);
  }
} finally { await server.close(); }
