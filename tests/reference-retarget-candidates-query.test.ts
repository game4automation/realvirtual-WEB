// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureReferenceRetargetCommandsRegistered } from '../src/core/hmi/reference-retarget-command-descriptors';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { retargetFixture, NEW_ROBOT_ID, OLD_ROBOT_ID } from './helpers/retarget-fixture';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { inventoryRetargetReferences, retargetCandidates } from '../src/core/engine/rv-retarget-inventory';

function queryFixture(count: number) {
  const f = retargetFixture({ candidates: count });
  const viewer = {
    registry: f.registry, whenSceneReady: async () => {}, modes: { activeMode: 'hmi' },
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
  } as unknown as RVViewer;
  const commands = new CommandRegistry();
  ensureReferenceRetargetCommandsRegistered(commands);
  return { ...f, viewer, commands };
}

describe('reference.retargetCandidates', () => {
  for (const count of [0, 1, 3]) it(`returns ${count} candidates carrying the required types in the same occurrence`, async () => {
    const f = queryFixture(count);
    const result = await f.commands.execute('reference.retargetCandidates', {}, { origin: 'mcp', viewer: f.viewer });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    const value = result.value as { groups: { address: string; expectedTypes: string[]; candidates: { nodeId: string; displayPath: string }[] }[] };
    expect(value.groups.map(g => g.address)).toEqual([`p1#${OLD_ROBOT_ID}`, `p2#${OLD_ROBOT_ID}`]);
    // p1 combines IKPath.RobotIK (a union) with a RobotIK override patch.
    // p2 has only the override patch, which requires RobotIK specifically.
    expect(value.groups.map(g => g.expectedTypes)).toEqual([['AssetSocket', 'RobotIK'], ['RobotIK']]);
    for (const group of value.groups) {
      expect(group.candidates).toHaveLength(count);
      for (const candidate of group.candidates) expect(candidate.displayPath).toContain(group.address.startsWith('p1') ? 'Placement1' : 'Placement2');
    }
    if (count === 1) expect(value.groups[0].candidates[0].nodeId).toBe(NEW_ROBOT_ID);
  });

  it('leaves the live scene, stored extras, and source bytes unchanged after the lazy query', async () => {
    const f = queryFixture(1);
    const extras = () => { const rows: unknown[] = []; f.root.traverse(n => rows.push([n.name, n.userData, n.position.toArray()])); return JSON.stringify(rows); };
    const bytes = new Uint8Array(await objectToGlb(f.root));
    const before = extras();
    const original = bytes.slice();
    const project = installFakeDocumentProject({ files: { 'scenes/retarget.glb': bytes } });
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const idb = typeof IDBObjectStore === 'undefined' ? [] : (['put', 'add', 'delete'] as const).map(method => vi.spyOn(IDBObjectStore.prototype, method));
    const addresses = f.registry.getRegisteredAddresses();
    try {
      const result = await f.commands.execute('reference.retargetCandidates', {}, { origin: 'mcp', viewer: f.viewer });
      expect(result.ok).toBe(true);
      expect(extras()).toBe(before);
      expect(project.files.get('scenes/retarget.glb')).toEqual(original);
      expect(project.writes).toEqual([]);
      expect(storage).not.toHaveBeenCalled();
      for (const write of idb) expect(write).not.toHaveBeenCalled();
      expect(f.registry.getRegisteredAddresses()).toEqual(addresses);
    } finally {
      storage.mockRestore();
      for (const write of idb) write.mockRestore();
      project.restore();
    }
  });

  it('is discoverable before a panel is opened, idempotent and read-class', () => {
    const f = queryFixture(1);
    ensureReferenceRetargetCommandsRegistered(f.commands);
    const descriptors = f.commands.list().filter(d => d.id === 'reference.retargetCandidates');
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0].readOnly).toBe(true);
    expect(commandClassOf(descriptors[0])).toBe('read');
    expect(descriptors[0].eagerImpl).toBeUndefined();
  });

  it('accepts an optional occurrence or placement display path filter', async () => {
    const f = queryFixture(1);
    for (const placement of ['p2', 'Scene/Placement2']) {
      const result = await f.commands.execute('reference.retargetCandidates', { placement }, { origin: 'mcp', viewer: f.viewer });
      expect(result).toMatchObject({ ok: true, value: { groups: [{ occurrence: 'p2' }] } });
      if (result.ok) expect((result.value as { groups: unknown[] }).groups).toHaveLength(1);
    }
  });

  it('intersects schema field types and all override component types', () => {
    const f = queryFixture(1);
    f.path.userData.realvirtual.IKPath.RobotIK.componentType = 'Drive';
    f.placements[0].userData.realvirtual.AssetOverrides.byAddress[`#${OLD_ROBOT_ID}`].Drive = {};
    const group = inventoryRetargetReferences(f.registry)[0];
    expect(group.sites.find(s => s.kind === 'field')?.expectedTypes).toEqual(['RobotIK', 'AssetSocket']);
    expect(group.expectedTypes).toEqual(['AssetSocket', 'Drive', 'RobotIK']);
    expect(retargetCandidates(f.registry, group)).toEqual([]);
    f.robots[0].userData.realvirtual.Drive = {};
    expect(retargetCandidates(f.registry, group)).toEqual([{ nodeId: NEW_ROBOT_ID, displayPath: 'Scene/Placement1/RobotRenamed' }]);
  });
});
