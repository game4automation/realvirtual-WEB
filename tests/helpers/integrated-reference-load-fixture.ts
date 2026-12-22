// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect } from 'vitest';

// Each caller runs in a separate browser test file and therefore a fresh ESM context.
export async function coldFixture() {
  const { Group, Mesh, BoxGeometry, MeshBasicMaterial } = await import('three');
  const { objectToGlb } = await import('../../src/core/import/rv-import-object');
  const { setNodeId } = await import('../../src/core/engine/rv-node-id');
  const registry = await import('../../src/core/engine/rv-component-registry');
  const root = new Group(); root.name = 'Document';
  const owner = new Group(); owner.name = 'ArchiveOnly'; setNodeId(owner, 'integrated');
  owner.userData.realvirtual.IntegratedReference = { Binding: '{}', Baseline: '', SourceSha256: 'source',
    PayloadSha256: 'payload', IntegratedAt: '2026-11-25', Recursive: false, IdRule: 1, RootMerges: true };
  root.add(owner, new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()));
  const bytes = await objectToGlb(root);
  expect(registry.getRawOdtDef('IntegratedReference')).toBeUndefined();
  expect(registry.getRegisteredSchema('IntegratedReference')).toBeUndefined();
  return { bytes, registry };
}
