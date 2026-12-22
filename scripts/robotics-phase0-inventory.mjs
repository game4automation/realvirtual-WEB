// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { WEB, PRIVATE, codeFiles, graph, coreMcpEdges, collisionConsumers } from './lib/robotics-phase0-graph.mjs';

// Explicit recording of NEW phase-0 observations only. Never rewrites an existing guard baseline.
const inventory = {
  coreMcpEdges: coreMcpEdges(graph(codeFiles(resolve(WEB, 'src/core')))),
  collisionConsumers: collisionConsumers(graph([
    ...codeFiles(resolve(WEB, 'tests')), ...codeFiles(resolve(PRIVATE, 'tests')),
  ])),
};
writeFileSync(resolve(WEB, 'tests/fixtures/robotics-phase0-inventory.json'), JSON.stringify(inventory, null, 2) + '\n', { flag: 'wx' });
console.log(`phase0: ${inventory.coreMcpEdges.length} core/MCP edges; ${inventory.collisionConsumers.length} collision consumer imports`);
