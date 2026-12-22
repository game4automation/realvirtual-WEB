// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { Group } from 'three';
import { getRegisteredSchema, getSignalSlotFields } from '../src/core/engine/rv-component-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { carryIntegrationSource, ensureIntegrationComponentTypes, type IntegrationSource } from '../src/core/engine/rv-reference-integrate-source';
import { integratedNodeId as d } from '../src/core/engine/rv-reference-integrate-ids';
import { integrateReferencesIntoTree } from '../src/core/hmi/scene/rv-scene-glb-bake-integrate';

// One cold test in its own Node module context: no reset of a live registry.
it('awaits a lazy component schema in a recursively captured file before moving an outer mapping', async () => {
  expect(getRegisteredSchema('WebSoundEvent')).toBeUndefined();
  expect(getSignalSlotFields('WebSoundEvent')).toEqual([]);
  const node = (id: string) => { const n = new Group(); n.name = id; setNodeId(n, id); return n; };
  const root = node('doc'), placement = node('p'); root.add(placement);
  setAssetReference(placement, { assetId: 'part' });
  setPlacementMeta(placement, { signalMappings: [{ componentAddress: 'b#sound', componentType: 'WebSoundEvent',
    slot: 'Signal', kind: 'direct-property', sourceKind: 'connect', signal: 'PLC.Sound', enabled: true }] });
  const outer = node('r'), b = node('b'); outer.add(b); setAssetReference(b, { assetId: 'inner' });
  const inner = node('br'), sound = node('sound'); inner.add(sound); sound.userData.realvirtual.WebSoundEvent = { Signal: null };
  const child: IntegrationSource = { tree: inner, key: 'inner', sourceSha256: 'inner-sha', scope: null, sources: {}, inner: {} };
  const source: IntegrationSource = { tree: outer, key: 'part', sourceSha256: 'outer-sha', scope: null, sources: {}, inner: { b: child } };
  carryIntegrationSource(source);
  // The viewer path uses the SAME helper with its FeatureLoader as well as the
  // lazy-core source; verify that it sees the otherwise invisible inner type.
  const requested: string[][] = [];
  const features = { pendingAuthorableComponentTypes: () => new Set<string>(),
    ensureForComponentTypes: async (types: Iterable<string>) => { requested.push([...types]); } };
  await integrateReferencesIntoTree(root, [{ placementId: 'p', state: 'integrate', sourceSha256: 'outer-sha',
    payloadSha256: 'payload', integratedAt: '2026-11-25', recursive: true }], () => outer);
  expect(getSignalSlotFields('WebSoundEvent').map(field => field.field)).toContain('Signal');
  await ensureIntegrationComponentTypes(source, features);
  expect(requested).toHaveLength(1); expect(requested[0]).toContain('WebSoundEvent');
  const deepId = d(d('p', 'b'), 'sound');
  let moved: Group | undefined; placement.traverse(n => { if (n.userData.realvirtual?.NodeId === deepId) moved = n as Group; });
  expect(moved?.userData.realvirtual.SignalLinks.Mappings).toEqual([{ componentAddress: `#${deepId}`, componentType: 'WebSoundEvent',
    slot: 'Signal', kind: 'direct-property', sourceKind: 'connect', signal: 'PLC.Sound', enabled: true }]);
});
