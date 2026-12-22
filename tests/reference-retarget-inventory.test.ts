// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { inventoryRetargetReferences } from '../src/core/engine/rv-retarget-inventory';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { clearAllProblems, reportProblem } from '../src/core/hmi/problems-store';
import { OLD_ROBOT_ID, retargetFixture, robotRef } from './helpers/retarget-fixture';

describe('retarget inventory of the storing scene', () => {
  it('groups fields and direct override orphans per occurrence and excludes asset-internal data', () => {
    const f = retargetFixture();
    const groups = inventoryRetargetReferences(f.registry);
    expect(groups.map(g => g.address)).toEqual([`p1#${OLD_ROBOT_ID}`, `p2#${OLD_ROBOT_ID}`]);
    expect(groups[0].sites.map(s => s.kind)).toEqual(['field', 'override']);
    expect(groups[0].expectedTypes).toEqual(['AssetSocket', 'RobotIK']);
    expect(groups[0].sites[0].trail).toEqual(['RobotIK']);
    expect(groups[0].sites[0].value).toBe(f.path.userData.realvirtual.IKPath.RobotIK);
    expect(groups[1].sites).toHaveLength(1);
  });

  it('retains list/struct trails and the original leaves, including inside override patches', () => {
    const f = retargetFixture({ placements: 1 });
    const leaf = robotRef(`p1#${OLD_ROBOT_ID}`);
    f.path.userData.realvirtual.Custom = { Rows: [{ refs: [leaf, leaf] }] };
    const patch = f.placements[0].userData.realvirtual.AssetOverrides.byAddress[`#${OLD_ROBOT_ID}`];
    patch.IKPath = { RobotIK: leaf };
    const sites = inventoryRetargetReferences(f.registry)[0].sites;
    expect(sites.filter(s => s.component === 'Custom').map(s => s.trail)).toEqual([
      ['Rows', 0, 'refs', 0], ['Rows', 0, 'refs', 1],
    ]);
    const overridden = sites.find(s => s.kind === 'field' && s.trail[0] === 'AssetOverrides')!;
    expect(overridden.trail).toEqual(['AssetOverrides', 'byAddress', `#${OLD_ROBOT_ID}`, 'RobotIK']);
    expect(overridden.value).toBe(leaf);
  });

  it('lists socket and mapping addresses, with component and source frames kept distinct', () => {
    const f = retargetFixture({ placements: 1 });
    const extras = f.placements[0].userData.realvirtual;
    extras.AssetOverrides.byAddress['#socket-old'] = { AssetReference: { assetId: 'tool' } };
    extras.PlacementMeta = { signalMappings: [{ componentAddress: `#${OLD_ROBOT_ID}`, sourceKind: 'internal', sourceAddress: `p1#${OLD_ROBOT_ID}` }] };
    f.path.userData.realvirtual.SignalLinks = { Mappings: [{ componentAddress: `p1#${OLD_ROBOT_ID}` }] };
    const groups = inventoryRetargetReferences(f.registry);
    expect(groups.find(g => g.oldId === 'socket-old')?.sites[0].kind).toBe('socket');
    expect(groups.find(g => g.oldId === OLD_ROBOT_ID)?.sites.filter(s => s.kind === 'mapping')).toHaveLength(3);
  });

  it('does not cap or duplicate physical sites when multiple diagnostics report a field', () => {
    const f = retargetFixture({ fields: 240, placements: 1 });
    for (const code of ['reference-unresolved', 'ik-path-robot-unresolved']) reportProblem({
      id: code, code, severity: 'error', title: 'Missing RobotIK', detail: 'IKPath.RobotIK',
    });
    const groups = inventoryRetargetReferences(f.registry);
    expect(groups[0].sites.filter(s => s.kind === 'field')).toHaveLength(240);
    expect(new Set(groups[0].sites.map(s => s.id)).size).toBe(241);
    expect(inventoryRetargetReferences(f.registry)).toEqual(groups);
    clearAllProblems();
  });

  it('leaves an unchanged re-export healthy', () => {
    expect(inventoryRetargetReferences(retargetFixture({ renamed: false }).registry)).toEqual([]);
  });

  it('excludes ambiguous, placement-missing/refused/cap, and late targets', () => {
    const f = retargetFixture({ placements: 1 });
    f.path.userData.realvirtual.IKPath.RobotIK = { type: 'ComponentReference', unresolvedPath: 'ambiguous', reason: 'ambiguous' };
    const extras = f.placements[0].userData.realvirtual;
    delete extras.AssetOverrides.byAddress[`#${OLD_ROBOT_ID}`];
    for (const id of ['late', 'placement-missing', 'placement-refused', 'placement-cap']) {
      extras.AssetOverrides.byAddress[`${id}#gone`] = { RobotIK: {} };
      f.path.userData.realvirtual[id] = { Target: robotRef(`p1/${id}#gone`) };
    }
    const late = new Object3D(); setNodeId(late, 'late');
    setAssetReference(late, { assetId: 'still-loading', path: 'late.glb' });
    f.placements[0].add(late); f.registry.registerSubtreeIds(late);
    expect(f.registry.resolveRefInOccurrence('', { address: 'p1/late#gone' }).status).toBe('pending');
    const duplicate = () => { const n = new Object3D(); setNodeId(n, 'duplicate'); return n; };
    f.placements[0].add(duplicate(), duplicate());
    extras.AssetOverrides.byAddress['#duplicate'] = { RobotIK: {} };
    expect(inventoryRetargetReferences(f.registry)).toEqual([]);
  });

  it('includes a directly missing node in a materialized nested occurrence, owned by the outer placement', () => {
    const f = retargetFixture({ placements: 1 });
    const nested = new Object3D(); nested.name = 'Nested'; setNodeId(nested, 'nested');
    f.placements[0].add(nested);
    f.registry.registerSubtreeIds(nested);
    f.registry.registerOccurrence(nested, 'p1/nested');
    f.placements[0].userData.realvirtual.AssetOverrides.byAddress['nested#gone'] = { RobotIK: {} };
    const group = inventoryRetargetReferences(f.registry).find(g => g.address === 'p1/nested#gone')!;
    expect(group.sites).toHaveLength(1);
    expect(group.sites[0].owner).toBe('#p1');
  });

  it('keeps a placement id out of its content scope, even when an asset reuses that id', () => {
    const f = retargetFixture({ placements: 1 });
    f.placements[0].userData.realvirtual.AssetOverrides.byAddress['#p1'] = { RobotIK: {} };
    expect(inventoryRetargetReferences(f.registry).some(g => g.address === 'p1#p1')).toBe(true);
    const child = new Object3D(); setNodeId(child, 'p1');
    f.placements[0].add(child); f.registry.registerSubtreeIds(child);
    expect(inventoryRetargetReferences(f.registry).some(g => g.address === 'p1#p1')).toBe(false);
    f.registry.registerOccurrence(f.placements[0], 'p1', { contentRootId: 'asset-root' });
    f.placements[0].userData.realvirtual.AssetOverrides.byAddress['#asset-root'] = { RobotIK: {} };
    expect(inventoryRetargetReferences(f.registry).some(g => g.address === 'p1#asset-root')).toBe(false);
  });
});
