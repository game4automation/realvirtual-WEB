// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2480 Phase 1 (a) — the `Sign` component: schema, units, defaults, capabilities and the
 * geometry recipe (R1-3, R1-7, R2-1), and the Unity case creates nothing new (R2-1, R2-12).
 * Piece (d): without the commercial edition the sign commands answer "not available in this edition".
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Group, Mesh, MeshStandardMaterial, PlaneGeometry, Scene } from 'three';
import '../src/core/engine/rv-scene-loader';
import {
  geometryRecipeOf, getCapabilities, getConsumedFieldsFromSchema, getRegisteredSchema, getSchemaDefaults,
} from '../src/core/engine/rv-component-registry';
import { RVSign, registerSignComponent, SIGN_TYPE } from '../src/core/engine/rv-sign';
import { geometryRecipeRefusal } from '../src/core/editor/rv-geometry-recipe';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { disposeComponentsInSubtree } from '../src/core/engine/rv-scene-loader';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { createEditorCommandDescriptors } from '../src/core/hmi/editor-command-descriptors';
import { createQueryCommandDescriptors, SIGN_CATALOG_UNAVAILABLE } from '../src/core/hmi/query-commands';
import { ERR_EDITOR_UNAVAILABLE } from '../src/core/editor/rv-editor-guard-core';

afterEach(() => { resetProblemsForTests(); });

/** A Unity-shaped sign: the unit quad on the node itself, uniform scale = Size × 0.5. */
function unitySign(size: number, scale: number): { root: Group; sign: Mesh } {
  const root = new Group(); root.name = 'Machine';
  const sign = new Mesh(new PlaneGeometry(1, 1), new MeshStandardMaterial({ alphaTest: 0.5 }));
  sign.name = 'Sign';
  sign.scale.setScalar(scale);
  sign.userData.realvirtual = { Sign: { SignIndex: 78, SignName: 'danger-high-voltage', Size: size } };
  root.add(sign);
  return { root, sign };
}

describe('Sign schema (plan-2480 R1-3, R2-1)', () => {
  it('declares SignIndex, SignName, SizeMm (mm, 20..2000, default 500) and the read-only Unity Size', () => {
    const schema = getRegisteredSchema(SIGN_TYPE)!;
    expect(Object.keys(schema).sort()).toEqual(['SignIndex', 'SignName', 'Size', 'SizeMm']);
    expect(schema.SignIndex).toMatchObject({ type: 'number', integer: true, default: 0, min: 0, max: 255 });
    expect(schema.SignName).toMatchObject({ type: 'string', default: '' });
    expect(schema.SizeMm).toMatchObject({ type: 'number', unit: 'mm', default: 500, min: 20, max: 2000 });
    expect(schema.SizeMm.readonly).not.toBe(true);
    // Unity Size: a migration source only — no default, no inspector row, never stamped.
    expect(schema.Size).toMatchObject({ type: 'number', scope: 'none' });
    expect(schema.Size.default).toBeUndefined();
    expect(getSchemaDefaults(SIGN_TYPE)).toEqual({ SignIndex: 0, SignName: '', SizeMm: 500 });
    expect(getConsumedFieldsFromSchema(SIGN_TYPE)).not.toContain('Size');
    expect(schema).not.toHaveProperty('GeometryHash');
    expect(RVSign.schema).toEqual(schema);
  });

  it('claims its node, merges, is selectable, is not authorable and declares the recipe without GeometryHash', () => {
    expect(getCapabilities(SIGN_TYPE)).toMatchObject({ claimsNode: true, bake: 'merge', pick: 'select', authorable: false });
    expect(geometryRecipeOf(SIGN_TYPE)).toMatchObject({ converter: 'sign', childName: '_Shape', fields: ['SignName', 'SignIndex', 'SizeMm'] });
    expect(geometryRecipeOf(SIGN_TYPE)!.fields).not.toContain('GeometryHash');
    expect(geometryRecipeOf(SIGN_TYPE)!.fields).not.toContain('Size');
  });

  it('keeps every recipe field read-only while no writer for converter "sign" exists (R1-7)', () => {
    const doc = {} as unknown as AssetDocument;
    for (const field of ['SignName', 'SignIndex', 'SizeMm']) {
      expect(geometryRecipeRefusal(null, doc, 'Machine/Sign', SIGN_TYPE, field)).toEqual({
        code: 'sign-unavailable', reason: 'Shape editing is not available in this edition',
      });
    }
  });

  it('without the commercial edition the sign commands answer "not available in this edition" (tier-boundary 6)', async () => {
    const reg = new CommandRegistry();
    let loads = 0;
    for (const d of createEditorCommandDescriptors({ available: false, load: async () => { loads++; return { impls: {} }; } })) reg.register(d);
    for (const d of createQueryCommandDescriptors({ privateAvailable: false })) reg.register(d);
    const place = await reg.execute('editor.placeSign', { sign: 'first-aid', parent: 'Machine' }, { viewer: {} as never, origin: 'mcp' });
    expect(place).toMatchObject({ ok: false, reason: ERR_EDITOR_UNAVAILABLE });
    expect(ERR_EDITOR_UNAVAILABLE).toMatch(/not available in this edition/);
    const choose = await reg.execute('editor.chooseSign', { path: 'Machine/Sign' }, { viewer: {} as never, origin: 'mcp' });
    expect(choose).toMatchObject({ ok: false, reason: ERR_EDITOR_UNAVAILABLE });
    const catalog = await reg.execute('editor.signCatalog', {}, { viewer: {} as never, origin: 'mcp' });
    expect(catalog).toMatchObject({ ok: false, reason: SIGN_CATALOG_UNAVAILABLE });
    expect(SIGN_CATALOG_UNAVAILABLE).toMatch(/not available in this edition/);
    for (const id of ['editor.placeSign', 'editor.chooseSign', 'editor.signCatalog']) expect(reg.get(id)!.available, id).toBe(false);
    expect(loads).toBe(0);
    // The community seam carries no implementation.
    const stub = await import('../src/private-stubs/signs/rv-sign-commands');
    expect([stub.placeSignImpl, stub.signCatalogImpl, stub.chooseSignImpl]).toEqual([null, null, null]);
  });

  it('a loaded Unity sign becomes a Sign component and nothing new is created (no _Shape)', async () => {
    registerSignComponent();
    const { root, sign } = unitySign(0.4, 0.2);
    const result = await loadBakedGLB('sign-unity.glb', new Scene(), { data: await objectToGlb(root), loadKinematicsSidecar: false });
    try {
      const node = result.root.getObjectByName('Sign')!;
      expect(node, 'the sign node survives the bake').toBeDefined();
      let shapes = 0;
      result.root.traverse((o) => { if (o.name === '_Shape') shapes++; });
      expect(shapes).toBe(0);
      const component = result.registry.getComponentsAt(result.registry.getPathForNode(node)!)
        ?.find(([type]) => type === SIGN_TYPE)?.[1] as RVSign | undefined;
      expect(component).toBeInstanceOf(RVSign);
      expect(component).toMatchObject({ SignIndex: 78, SignName: 'danger-high-voltage', SizeMm: 200 });
      expect(node.scale.toArray()).toEqual([0.2, 0.2, 0.2]);
    } finally {
      disposeComponentsInSubtree(result.registry, result.root);
      sign.geometry.dispose(); (sign.material as MeshStandardMaterial).dispose();
    }
  });
});
