// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { Scene } from 'three';
import { Document, NodeIO } from '@gltf-transform/core';
import { gltfLoader } from '../src/core/engine/rv-glb-parse';
import { parseGlbCollectingResources } from '../src/core/engine/rv-binary-resources';

const demand = vi.hoisted(() => ({ imports: 0, report: vi.fn() }));
vi.mock('../src/core/engine/rv-socket-problems', () => {
  demand.imports++;
  return { reportNonLeafSockets: demand.report };
});

it('a decoded document without sockets never imports the diagnostic module', async () => {
  const doc = new Document();
  const scene = doc.createScene('Plain'); scene.addChild(doc.createNode('PlainNode'));
  const bytes = (await new NodeIO().writeBinary(doc)).slice().buffer as ArrayBuffer;
  await parseGlbCollectingResources(bytes, 'plain-document', gltfLoader, true);
  expect(demand.imports).toBe(0); expect(demand.report).not.toHaveBeenCalled();
  const socket = new Scene(); socket.userData.realvirtual = { AssetSocket: {} };
  await parseGlbCollectingResources(bytes, 'catalogue-scan', { parseAsync: async () => ({ scene: socket }) });
  expect(demand.imports).toBe(0); expect(demand.report).not.toHaveBeenCalled();
  // Same public decode seam, using a parser-shaped result to make the import's
  // positive control independent of bake/registry setup.
  await parseGlbCollectingResources(bytes, 'socket-document', { parseAsync: async () => ({ scene: socket }) }, true);
  expect(demand.imports).toBe(1); expect(demand.report).toHaveBeenCalledExactlyOnceWith(socket);
});
