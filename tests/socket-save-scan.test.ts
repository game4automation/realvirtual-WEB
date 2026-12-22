// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Phase 3 pre-check iii exercises the production writer and its private scan. */
import { describe, expect, it } from 'vitest';
import { bakeIntoGlb, SaveReferenceCycleError } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { assembleGlb } from './helpers/glb-fixture';
import { socketBakeResolver, socketDocument } from './helpers/socket-save-fixture';

/** No AssetSocket declarations: the scan must work for any override target. */
function withPatches(patches: Record<string, unknown>): ArrayBuffer {
  const json = parseGlbChunks(socketDocument()).json;
  const nodes = json.nodes as Array<{ extras: { realvirtual: Record<string, unknown> } }>;
  nodes[0].extras.realvirtual.AssetOverrides = { byAddress: patches };
  return assembleGlb(json, null);
}

describe('plan-2308 Phase 3 pre-check iii: effective socket references at save', () => {
  it('includes a reference stored in AssetOverrides.byAddress in writtenReferences', async () => {
    const saved = await bakeIntoGlb(socketDocument({ assetId: 'tool' }), materialise([]), socketBakeResolver);
    expect(saved.writtenReferences).toEqual(expect.arrayContaining([
      { assetId: 'robot', path: '' },
      { assetId: 'tool', path: '' },
    ]));
  });

  it('refuses a socket referencing the document being saved', async () => {
    await expect(bakeIntoGlb(
      socketDocument({ assetId: 'layout' }), materialise([]), socketBakeResolver,
      { self: { assetId: 'layout' } },
    )).rejects.toBeInstanceOf(SaveReferenceCycleError);
  });

  it('refuses a socket referencing its containing robot asset', async () => {
    await expect(bakeIntoGlb(
      socketDocument({ assetId: 'robot' }), materialise([]), socketBakeResolver,
      { self: { assetId: 'layout' } },
    )).rejects.toBeInstanceOf(SaveReferenceCycleError);
  });

  it('an emptied socket patch contributes no reference', async () => {
    const saved = await bakeIntoGlb(
      socketDocument({}), materialise([]), socketBakeResolver,
      { self: { assetId: 'layout' } },
    );
    expect(saved.writtenReferences).toEqual([{ assetId: 'robot', path: '' }]);
  });

  it('keeps sibling references independent, including two sockets with the same tool', async () => {
    const saved = await bakeIntoGlb(withPatches({
      '#left': { AssetReference: { assetId: 'tool' } },
      '#right': { AssetReference: { assetId: 'tool' } },
      '#empty': { AssetReference: {} },
      '#embedded': { AssetReference: { assetId: 'embedded-tool', embedded: true } },
    }), materialise([]), socketBakeResolver, { self: { assetId: 'layout' } });
    expect(saved.writtenReferences).toEqual([
      { assetId: 'robot', path: '' }, { assetId: 'tool', path: '' }, { assetId: 'tool', path: '' },
    ]);
  });

  it('scans nested override bags and rejects a cycle through them', async () => {
    const bytes = withPatches({ '#adapter': {
      AssetReference: { assetId: 'adapter' },
      AssetOverrides: { byAddress: { '#tool': { AssetReference: { assetId: 'tool' } } } },
    } });
    const saved = await bakeIntoGlb(bytes, materialise([]), socketBakeResolver);
    expect(saved.writtenReferences.map(ref => ref.assetId)).toEqual(['robot', 'adapter', 'tool']);
    await expect(bakeIntoGlb(bytes, materialise([]), socketBakeResolver, {
      self: { assetId: 'tool' },
    })).rejects.toBeInstanceOf(SaveReferenceCycleError);
    await expect(bakeIntoGlb(withPatches({ '#adapter': {
      AssetReference: { assetId: 'adapter' },
      AssetOverrides: { byAddress: { '#tool': { AssetReference: { assetId: 'adapter' } } } },
    } }), materialise([]), socketBakeResolver)).rejects.toBeInstanceOf(SaveReferenceCycleError);
  });

  it('uses compound override addresses as ancestry, regardless of entry order', async () => {
    await expect(bakeIntoGlb(withPatches({
      'adapter#tool': { AssetReference: { assetId: 'adapter' } },
      '#adapter': { AssetReference: { assetId: 'adapter' } },
    }), materialise([]), socketBakeResolver)).rejects.toBeInstanceOf(SaveReferenceCycleError);
  });

  it('scans the final op projection, so a cleared saved value no longer blocks save', async () => {
    const saved = await bakeIntoGlb(socketDocument({ assetId: 'layout' }), materialise([{
      id: 'detach', ts: 1, schemaV: 1, kind: 'setField', nodePath: 'Layout/Robot',
      componentType: 'AssetOverrides', fieldName: 'byAddress',
      value: { '#nid-socket': { AssetReference: {} } }, prev: undefined,
    }]), socketBakeResolver, { self: { assetId: 'layout' } });
    expect(saved.writtenReferences).toEqual([{ assetId: 'robot', path: '' }]);
  });
});
