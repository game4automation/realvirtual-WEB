// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { loadPlacementSignalProblems } from '../src/core/engine/rv-signal-placement-problems';
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, type Object3D } from 'three';
import { integrateReferenceNode, INTEGRATED_REFERENCE_TYPE } from '../src/core/engine/rv-reference-integrate';
import type { IntegrationSource } from '../src/core/engine/rv-reference-integrate-source';
import { decodeBinding } from '../src/core/engine/rv-integrated-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetReference, setPlacementMeta, type AssetReference } from '../src/core/engine/rv-asset-reference';
import { resolveSignalName, registerSignal } from '../src/core/engine/rv-signal-construction';
import { resolveSignalAccessName, signalPlacementScopeNode } from '../src/core/engine/rv-signal-placement-scope';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { parseGlbSubtree } from '../src/core/engine/rv-glb-parse';
import { clearAllProblems } from '../src/core/hmi/problems-store';

function node(name: string, id: string, extras: Record<string, unknown> = {}) {
  const n = new Group(); n.name = name; n.userData.realvirtual = extras; setNodeId(n, id); return n;
}
function part() {
  const tree = node('Part', 'part');
  tree.add(node('Start', 'start', { PLCInputBool: { Name: 'Start', Global: false } }),
    node('Interface', 'interface', { PLCInputBool: { Name: 'Plant.Ready', Global: true } }));
  const source: IntegrationSource = { tree, key: 'part', sourceSha256: 'sha', scope: null, sources: {}, inner: {} };
  return source;
}
function placement(root: Object3D, source: IntegrationSource, name: string) {
  const p = node(name, name.toLowerCase(), { LayoutObject: {} });
  setAssetReference(p, { assetId: 'part' }); setPlacementMeta(p, {});
  root.add(p); p.add(...source.tree.children.map(n => n.clone(true))); return p;
}
function names(root: Object3D) {
  const store = new SignalStore(), registry = new NodeRegistry();
  root.traverse(n => {
    const data = n.userData.realvirtual?.PLCInputBool;
    if (!data) return;
    const path = NodeRegistry.computeNodePath(n);
    registry.registerNode(path, n); registerSignal(n, 'PLCInputBool', data, path, store, registry);
  });
  return [...store.getAll().keys()].sort();
}
// Same Node FileReader shim as reference-integrate-addresses.node.test.ts; real
// GLTFExporter + GLTFLoader, with no DOM, renderer or browser.
class NodeFileReader {
  result: ArrayBuffer | string | null = null;
  onload: (() => void) | null = null;
  onloadend: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  private finish(value: ArrayBuffer | string) { this.result = value; this.onload?.(); this.onloadend?.(); }
  readAsArrayBuffer(blob: Blob) { void blob.arrayBuffer().then(b => this.finish(b)).catch(e => this.onerror?.(e)); }
  readAsDataURL(blob: Blob) {
    void blob.arrayBuffer().then(b => this.finish(`data:${blob.type};base64,${Buffer.from(b).toString('base64')}`))
      .catch(e => this.onerror?.(e));
  }
}
for (const on of [false, true]) describe(`F14 integrated placement: gate ${on}`, () => {
  beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', on ? ['signals.placementLocal'] : []); vi.stubGlobal('FileReader', NodeFileReader); });
  afterEach(() => { vi.unstubAllGlobals(); clearAllProblems(); });

  it('retains authored names through integration, GLB save/load and rematerialising the archived binding', async () => {
    const root = node('Document', 'document'), source = part();
    const placements = ['P', 'Q'].map(name => placement(root, source, name));
    const expected = on ? ['P.Start', 'Plant.Ready', 'Q.Start'] : ['Plant.Ready', 'Start'];
    expect(names(root)).toEqual(expected);
    for (const p of placements) {
      integrateReferenceNode({ root, placement: p, payload: source.tree, source, sourceSha256: 'sha',
        payloadSha256: '', integratedAt: '2026-12-09', recursive: false });
      // Runtime placement stamps are absent after a save. Only the two stored
      // components may identify an integrated placement.
      delete p.userData.realvirtual.LayoutObject;
      expect(p.userData.realvirtual.InstanceScope).toBeDefined();
      expect(p.userData.realvirtual[INTEGRATED_REFERENCE_TYPE]).toBeDefined();
      const start = p.getObjectByName('Start')!;
      expect(signalPlacementScopeNode(start)).toBe(p);
      expect(resolveSignalAccessName(start, 'Start')).toBe(on ? `${p.name}.Start` : 'Start');
    }
    expect(names(root)).toEqual(expected);
    const loaded = await parseGlbSubtree(await objectToGlb(root));
    expect(names(loaded)).toEqual(expected);
    for (const name of ['P', 'Q']) {
      const p = loaded.getObjectByName(name)!;
      const global = p.children.find(n => n.userData.realvirtual?.PLCInputBool?.Global === true)!.userData.realvirtual.PLCInputBool;
      expect(global.Global).toBe(true);
      expect(resolveSignalName(p.children.find(n => n.userData.realvirtual?.PLCInputBool?.Name === 'Start')!, { Name: 'Start' }).runtime).toBe(on ? `${name}.Start` : 'Start');
      // restoreReference is reserved for plan-2494. Exercise its available
      // Core representation: archived binding + original rematerialised part.
      const binding = decodeBinding(p.userData.realvirtual[INTEGRATED_REFERENCE_TYPE].Binding);
      expect(binding.reference).toEqual({ assetId: 'part' });
      const restored = placement(new Group(), source, name);
      setAssetReference(restored, binding.reference as AssetReference);
      p.parent!.add(restored); p.removeFromParent();
    }
    expect(names(loaded)).toEqual(expected);
  });

  it('does not treat either marker alone, or a disabled InstanceScope, as a placement', () => {
    for (const rv of [{ InstanceScope: {} }, { [INTEGRATED_REFERENCE_TYPE]: {} },
      { InstanceScope: { _enabled: false }, [INTEGRATED_REFERENCE_TYPE]: {} }]) {
      const p = node('P', 'p', rv), signal = node('Start', 'start'); p.add(signal);
      expect(signalPlacementScopeNode(signal)).toBeNull();
      expect(resolveSignalName(signal, { Name: 'Start' }).runtime).toBe('Start');
    }
  });
});

beforeAll(loadPlacementSignalProblems);
