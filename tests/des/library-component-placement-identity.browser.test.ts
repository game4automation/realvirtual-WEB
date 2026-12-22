// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Vector3 } from 'three';
import fixtures from '../fixtures/library-component-des-stamp.json';
import { createParityHost } from '../helpers/parity-harness';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { setAssetReference, setPlacementMeta } from '../../src/core/engine/rv-asset-reference';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { markLocalInputBytes } from '../../src/core/engine/rv-script-trust';
import { whenDocumentHashesSettled } from '../../src/core/engine/rv-model-content-ledger';
import { evictCachedGlbBytes } from '../../src/core/engine/rv-model-cache';
import { clearProblemsOfCode, getProblems } from '../../src/core/hmi/problems-store';
import { SnapPointPlugin } from '../../src/plugins/snap-point';
import type { DESRunner } from '../../src/plugins/des/des-runner';

// Bytes were generated with writeGlb + stampLibraryComponent on minimal glTFs.
// library-component-stamp.node.test.ts verifies their exact stamp provenance.
// `before` is a real pre-stamp library part: UnityGLTF names the scene after the
// file (peeled as a wrapper), the root carries the part's transform and no payload.
// `after` is the stamp output: neutral root with the payload, transform on `Body`.
function bytes(base64: string): ArrayBuffer {
  return Uint8Array.from(atob(base64), char => char.charCodeAt(0)).buffer;
}

describe('stamped library placement DES identity (plan-2667 D4/D6, 9.2/9.9)', () => {
  it.each(fixtures)('$type keeps the placement id, refuses an older snapshot, and reloads byte-identically', async fixture => {
    const assetPath = `/__plan2667-fixture/${fixture.type}.glb`;
    let assetBytes = bytes(fixture.before);
    const fetchOriginal = globalThis.fetch.bind(globalThis);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url, location.href).pathname === assetPath) {
        return Promise.resolve(new Response(assetBytes.slice(0), { headers: { 'Content-Type': 'model/gltf-binary' } }));
      }
      return fetchOriginal(input, init);
    });
    // `repaired`: the placement root itself carries the component, the D5 remedy for
    // a pre-stamp part (main bound it there by file name). Without it the
    // component can only come from the stamped asset root (carriesToPlacementRoot).
    const layoutBytes = async (repaired: boolean) => {
      const layout = new Group(); layout.name = 'StampLayout';
      setNodeId(layout, 'nid-2667-layout');
      const reference = new Object3D(); reference.name = 'RenamedPlacement';
      setNodeId(reference, 'nid-2667-placement');
      setAssetReference(reference, { assetId: `cat:2667-${fixture.type}`, path: assetPath });
      setPlacementMeta(reference, {}); layout.add(reference);
      if (repaired) (reference.userData.realvirtual as Record<string, unknown>)[fixture.type] = {};
      return objectToGlb(layout);
    };
    const documentBytes = await layoutBytes(true);
    const carriedDocumentBytes = await layoutBytes(false);

    const boot = async (layoutGlb: ArrayBuffer = documentBytes) => {
      const host = await createParityHost();
      const v = host.viewer;
      try {
        // Only this test URL is evicted: the asset bytes change under a stable
        // placement address, while the layout bytes remain identical.
        await evictCachedGlbBytes(assetPath);
        await evictCachedGlbBytes(new URL(assetPath, location.href).href);
        await v.features.ensureForComponentTypes([fixture.type]);
        v.use(new SnapPointPlugin());
        await v.loadModel('/__plan2667-fixture/layout.glb', { data: markLocalInputBytes(layoutGlb.slice(0)) });
        await v.whenSceneReady();
        v.scene.updateMatrixWorld(true);
        v.simulationKernel!.setMode('des');
        await Promise.resolve();
        await whenDocumentHashesSettled();
        await Promise.resolve();
        const runner = v.simulationKernel!.desControl() as unknown as DESRunner;
        expect(runner).toBeTruthy();
        expect(runner.liveInstances).toHaveLength(1);
        const instance = runner.liveInstances[0];
        // The AuxScene export wrapper can leave multiple nodes with this name.
        // Anchor placement identity to its expected address.
        const address = '#nid-2667-placement';
        const root = v.registry!.resolveAddressIn(v.currentModelRoot!, address);
        expect(root).toBeDefined();
        if (!root) throw new Error(`Missing placement at ${address}`);
        expect(v.registry!.getAddressForNode(root)).toBe(address);
        // identity is the address; the bake may give the DES adapter its own logic node
        expect(v.registry!.getAddressForNode(instance.adapter.node)).toBe(address);
        expect(instance.def.type).toBe(fixture.type);
        expect(instance.desId).toBe(`${address}@${fixture.desIdType}`);
        expect(v.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
        if (v.currentModelRoot!.getObjectByName('RenamedPlacement') !== root) {
          const namedNodes: Object3D[] = [];
          v.currentModelRoot!.traverse(node => {
            if (node.name === 'RenamedPlacement') namedNodes.push(node);
          });
          expect(
            namedNodes.filter(node => v.registry!.getAddressForNode(node) === address),
            `Exactly one of ${namedNodes.length} RenamedPlacement nodes must carry ${address}`,
          ).toHaveLength(1);
        }
        const mechanicalAddresses: Record<string, string> = {};
        // Check every addressed baked node against the real occurrence index.
        v.registry!.forEachNode((_path, node) => {
          const nodeAddress = v.registry!.getAddressForNode(node);
          if (nodeAddress) expect(v.registry!.resolveAddressIn(v.currentModelRoot!, nodeAddress)).toBe(node);
          if (/^(Transport-|Drive-Lin-|Sensor$)/.test(node.name)) {
            expect(nodeAddress).toBeTruthy();
            mechanicalAddresses[node.name] = nodeAddress!;
          }
        });
        expect(Object.keys(mechanicalAddresses)).toHaveLength(fixture.type === 'Conveyor' ? 2 : 4);
        const fingerprint = runner.fingerprintNow();
        if (!fingerprint.ok) throw new Error(fingerprint.reasons.join('; '));
        const bound = runner.fingerprintAtBind();
        if ('pending' in bound || !bound.ok) throw new Error('Bind fingerprint must be complete');
        expect(fingerprint.fingerprint.modelHash).toBe(bound.fingerprint.modelHash);
        return { host, runner, id: instance.desId, fingerprint: fingerprint.fingerprint, mechanicalAddresses };
      } catch (error) { host.dispose(); throw error; }
    };

    const code = 'des-snapshot-fingerprint';
    try {
      // Same layout bytes for before and after: only the asset bytes change.
      const before = await boot();
      let snapshot: ReturnType<DESRunner['fullSnapshot']>;
      let beforeHash: string;
      try {
        snapshot = before.runner.fullSnapshot();
        beforeHash = before.fingerprint.modelHash;
      } finally { before.host.dispose(); }
      assetBytes = bytes(fixture.after);
      let stampedHash: string | undefined;
      for (let reload = 0; reload < 2; reload++) {
        const after = await boot();
        try {
          expect(after.id).toBe(before.id);
          expect(after.mechanicalAddresses).toEqual(before.mechanicalAddresses);
          expect(after.fingerprint.modelHash).not.toBe(beforeHash);
          if (stampedHash) expect(after.fingerprint.modelHash).toBe(stampedHash);
          else stampedHash = after.fingerprint.modelHash;
          clearProblemsOfCode(code);
          expect(() => after.runner.restoreFull(snapshot)).toThrow(code);
          expect(getProblems().some(problem => problem.code === code)).toBe(true);
          // A failed preflight leaves the current model intact and capturable.
          expect(after.runner.liveInstances).toHaveLength(1);
          const current = after.runner.fullSnapshot();
          expect(() => after.runner.restoreFull(current)).not.toThrow();
        } finally { after.host.dispose(); }
      }
      // D4: the stamped part alone (no component in the layout) binds through the
      // neutral-root carry at the placement root, with the same DES id.
      const carried = await boot(carriedDocumentBytes);
      try {
        expect(carried.id).toBe(before.id);
        expect(carried.mechanicalAddresses).toEqual(before.mechanicalAddresses);
      } finally { carried.host.dispose(); }
    } finally { fetchSpy.mockRestore(); clearProblemsOfCode(code); }
  }, 60_000);

  // The shipped, stamped library parts on the real fetch path (public/library):
  // the DES instance is the placement root, exactly once, id <placement>@<token>
  // (main bound these parts by file name at the same node).
  // Frame (orchestrator 06.12., decision A): the parts keep their authoring root offset; the
  // carried component works in the placement root's frame as on main before plan-2667. World
  // values the behaviors read (snaps, sensor, surface directions) are pinned from the probe.
  type V3 = [number, number, number];
  it.each([
    { file: 'ChainConveyor-1m.glb', type: 'Conveyor', desIdType: 'Conveyor', content: 'ChainConveyor-1m',
      at: { 'Snap-ZN-convchain': [0.5, 0.5, 0], 'Snap-ZP-convchain': [-0.5, 0.5, 0], Sensor: [-0.4, 0, 0] } as Record<string, V3>,
      dirs: { 'Transport-Z': [-1, 0, 0] } as Record<string, V3> },
    { file: 'ChainTransferLeft.glb', type: 'ChainTransferUnit', desIdType: 'ChainTransfer', content: 'ChainTransferLeft',
      at: { 'Snap-ZN-convroll': [-0.133, 0.5, -0.8], 'Snap-ZP-convroll': [-0.133, 0.5, 0.8], 'Snap-XN-convchain': [0.867, 0.5, 0], Sensor: [-0.133, 0, 0.591] } as Record<string, V3>,
      dirs: { 'Transport-X': [0, 0, -1], 'Transport-Z': [0, 0, 1] } as Record<string, V3> },
    { file: 'Turntable.glb', type: 'Turntable', desIdType: 'Turntable', content: 'Turntable',
      at: { 'Snap-ZN-convroll': [-0.003, 0.49, -1.002], 'Snap-XN-convroll': [0.997, 0.49, -0.002], 'Snap-ZP-convroll': [-0.003, 0.49, 0.998], 'Snap-XP-convroll': [-1.003, 0.49, -0.002], Sensor: [-0.003, -0.01, 0.569] } as Record<string, V3>,
      dirs: { 'Transport-Z': [0, 0, 1] } as Record<string, V3> },
  ])('real library part $file binds DES at the placement root, in the placement root frame', async part => {
    const layout = new Group(); layout.name = 'RealLibraryLayout';
    setNodeId(layout, 'nid-2667-real-layout');
    const reference = new Object3D(); reference.name = 'RealPlacement';
    setNodeId(reference, 'nid-2667-real-placement');
    setAssetReference(reference, { assetId: `cat:${part.file}`, path: `/library/PalletHandling/${part.file}` });
    setPlacementMeta(reference, {}); layout.add(reference);
    const documentBytes = await objectToGlb(layout);
    const host = await createParityHost();
    const v = host.viewer;
    try {
      await v.features.ensureForComponentTypes([part.type]);
      v.use(new SnapPointPlugin());
      await v.loadModel('/__plan2667-real/layout.glb', { data: markLocalInputBytes(documentBytes.slice(0)) });
      await v.whenSceneReady();
      v.scene.updateMatrixWorld(true);
      v.simulationKernel!.setMode('des');
      await Promise.resolve();
      const runner = v.simulationKernel!.desControl() as unknown as DESRunner;
      expect(runner).toBeTruthy();
      const address = '#nid-2667-real-placement';
      const ofType = runner.liveInstances.filter(instance => instance.def.type === part.type);
      expect(ofType).toHaveLength(1);
      expect(v.registry!.getAddressForNode(ofType[0].adapter.node)).toBe(address);
      expect(ofType[0].desId).toBe(`${address}@${part.desIdType}`);
      expect(v.registry!.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
      // One carrier: the placement root holds the component, the content root clone no longer does.
      const root = v.registry!.resolveAddressIn(v.currentModelRoot!, address)!;
      const content = root.children.find(c => c.name === part.content)!;
      expect(content).toBeDefined();
      expect(root.userData.realvirtual?.[part.type]).toBeDefined();
      expect(content.userData.realvirtual?.[part.type]).toBeUndefined();
      // Frame: the component node is the placement root (self.root reads its world transform).
      const world = (o: Object3D): V3 => { const p = new Vector3(); o.getWorldPosition(p); return [p.x, p.y, p.z]; };
      expect(ofType[0].adapter.node).toBe(root);
      expect(world(ofType[0].adapter.node)).toEqual(world(root));
      const byName = (name: string): Object3D => { let hit: Object3D | undefined; root.traverse(o => { if (!hit && o.name === name) hit = o; }); return hit!; };
      for (const [name, expected] of Object.entries(part.at)) {
        const got = world(byName(name));
        expected.forEach((value, i) => expect(got[i], `${name}[${i}]`).toBeCloseTo(value, 2));
      }
      for (const [name, expected] of Object.entries(part.dirs)) {
        const d = new Vector3(); byName(name).getWorldDirection(d);
        expected.forEach((value, i) => expect([d.x, d.y, d.z][i], `${name} dir[${i}]`).toBeCloseTo(value, 3));
      }
    } finally { host.dispose(); }
  }, 60_000);
});
