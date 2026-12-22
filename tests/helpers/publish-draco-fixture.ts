// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Document, NodeIO } from '@gltf-transform/core';

/** Small synthetic geometry; use a reduced threshold in pipeline tests. */
export async function publishDracoFixture(extras: Record<string, unknown> = {}): Promise<Buffer> {
  const document = new Document();
  const buffer = document.createBuffer();
  const position = document.createAccessor().setType('VEC3').setBuffer(buffer)
    .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0.37, 0.41, 0]));
  const indices = document.createAccessor().setType('SCALAR').setBuffer(buffer)
    .setArray(new Uint16Array([0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4]));
  const primitive = document.createPrimitive().setAttribute('POSITION', position).setIndices(indices);
  const mesh = document.createMesh('Synthetic panel').addPrimitive(primitive);
  const node = document.createNode('Panel').setMesh(mesh).setExtras(extras);
  document.createScene('Synthetic scene').addChild(node);
  return Buffer.from(await new NodeIO().writeBinary(document));
}
