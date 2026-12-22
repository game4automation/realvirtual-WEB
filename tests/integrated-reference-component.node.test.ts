// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import { defineDataFeatures } from '../src/features/data-features.register';
import { lazyCoreComponentFeatures } from '../src/core/engine/rv-lazy-core-components';
import { getCapabilities, getRegisteredSchema, getRawOdtDef, getOdtIndexGroup, loadSchemaFromSpec, bakeRoleOf, claimsNodeOf } from '../src/core/engine/rv-component-registry';
import { prepareAndBake } from '../src/core/engine/rv-prepare-and-bake';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { encodeBinding, encodeBaseline } from '../src/core/engine/rv-integrated-reference';
import odt from '../schema/v1/rv-odt.json';
import { webOnlyFieldsOf } from '../src/core/engine/web-only-fields';

describe('IntegratedReference data component and bake capabilities', () => {
  it('loads through the normal component feature trigger and declares a non-authorable, fully read-only schema', async () => {
    const features = new FeatureLoader({} as RVViewer); defineDataFeatures(features);
    expect(getRawOdtDef('IntegratedReference')).toBeUndefined(); // its definition is outside the startup structure
    expect(features.statuses()).toContainEqual(expect.objectContaining({ id: 'integrated-reference', state: 'declared', origin: 'core' }));
    await features.ensureForComponentTypes(['IntegratedReference']);
    expect(features.statuses()).toContainEqual(expect.objectContaining({ id: 'integrated-reference', state: 'active' }));
    const schema = getRegisteredSchema('IntegratedReference')!;
    expect(getRawOdtDef('IntegratedReference')).toBeDefined(); expect(getOdtIndexGroup('IntegratedReference')).toBe('structure');
    expect(loadSchemaFromSpec('IntegratedReference')).toEqual(schema);
    expect(Object.keys(schema)).toEqual(Object.keys(odt.$defs.IntegratedReference.properties));
    for (const field of Object.values(schema)) { expect(field.readonly).toBe(true); expect(field.default).toBeUndefined(); }
    expect(schema.IdRule).toMatchObject({ type: 'number', integer: true });
    expect(getCapabilities('IntegratedReference')).toMatchObject({ authorable: false, claimsNode: true, bake: 'chunk', pick: 'select', ui: { hidden: false } });
    // A WEB-native type, not additive fields of a Unity-mirrored component (rule 9).
    expect(webOnlyFieldsOf('IntegratedReference')).toEqual([]);
  });

  it('also loads through the embed component loader and preserves an archive-only owner through the real bake', async () => {
    await lazyCoreComponentFeatures.ensureForComponentTypes(['IntegratedReference']);
    const root = new Group(); root.name = 'Document'; setNodeId(root, 'doc');
    const part = new Group(); part.name = 'Integrated part'; setNodeId(part, 'p'); root.add(part);
    const archive = { Binding: encodeBinding({ reference: { assetId: 'original' }, overrides: { X: { Target: { type: 'ComponentReference', address: '#opaque' } } } }),
      SourceSha256: 'source-sha', PayloadSha256: 'payload-sha', IntegratedAt: '2026-11-25', Recursive: false, IdRule: 1, RootMerges: true,
      Baseline: encodeBaseline(['1234abcd']) };
    part.userData.realvirtual.IntegratedReference = archive;
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()); mesh.name = 'Plain mesh'; part.add(mesh);
    const spare = new Group(); spare.name = 'Unclaimed sibling'; root.add(spare);
    const opaque = new Group(); opaque.name = 'opaque'; setNodeId(opaque, 'opaque'); root.add(opaque);
    expect(claimsNodeOf('IntegratedReference')).toBe(true); expect(bakeRoleOf(part)).toBe('chunk');
    const pickPort = createPickBuildPort({ createWorker: () => null });
    try {
      const baked = await prepareAndBake(root, { assetId: 'integrated-component', renamedNodes: new Map(), signatureState: 'none', uber: null, isWebGPU: false, pickPort });
      try {
        const survivor = baked.template.getObjectByName('Integrated part');
        expect(survivor).toBeDefined(); expect(identityIdOf(survivor!)).toBe('p');
        expect(survivor!.userData.realvirtual.IntegratedReference).toEqual(archive);
        expect(baked.template.getObjectByName('Unclaimed sibling')).toBeUndefined();
        expect(baked.template.getObjectByName('opaque')).toBeUndefined();
        expect(baked.chunks.length).toBeGreaterThan(0);
      } finally { baked.retired = true; baked.dispose(); }
    } finally { pickPort.dispose(); }
  });
  it('keeps the imported structure immutable and rejects a second conflicting deferred definition', async () => {
    const { default: structure } = await import('../schema/v1/rv-odt.structure.json');
    const { default: deferred } = await import('../schema/v1/rv-odt.deferred.json');
    const before = JSON.stringify(structure);
    loadSchemaFromSpec('IntegratedReference', deferred.IntegratedReference);
    expect(JSON.stringify(structure)).toBe(before);
    expect(Object.hasOwn(structure.$defs, 'IntegratedReference')).toBe(false);
    const changed = structuredClone(deferred.IntegratedReference); changed.properties.Binding.type = 'number';
    expect(() => loadSchemaFromSpec('IntegratedReference', changed)).toThrow('Conflicting deferred schema');
    expect(() => loadSchemaFromSpec('Group', deferred.IntegratedReference)).toThrow('Deferred schema is not supported');
    expect(getRawOdtDef('IntegratedReference')).toEqual(deferred.IntegratedReference);
  });

});
