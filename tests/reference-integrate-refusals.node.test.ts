// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Group } from 'three';
const calls = vi.hoisted(() => ({ captureError: null as unknown, bakeError: null as unknown,
  serialise: vi.fn(), persist: vi.fn() }));
vi.mock('../src/core/engine/rv-reference-integrate-capture', () => ({
  LIBRARY_PART_CHANGED: 'changed', LIBRARY_PART_UNVERIFIABLE: 'unverifiable',
  createIntegrationCapture: () => async () => { if (calls.captureError) throw calls.captureError; return source; },
}));
vi.mock('../src/core/hmi/scene/rv-integrate-payload', () => ({
  serialisePayload: (...args: unknown[]) => calls.serialise(...args), storePayload: (...args: unknown[]) => calls.persist(...args),
  payloadResolver: () => async () => null,
}));
vi.mock('../src/core/hmi/scene/rv-scene-glb-bake', () => ({
  makeRegistryBakeResolver: () => ({}), bakeIntoGlb: async () => {
    if (calls.bakeError) throw calls.bakeError;
    return { glb: new Uint8Array([1, 2, 3]), warnings: [] };
  },
}));
import { integrateReferences, applyBaseSwitchForward } from '../src/core/hmi/scene/scene-base-switch-apply';
import { IntegrationRefusal, INTEGRATION_REFUSALS } from '../src/core/engine/rv-reference-integrate-refusals';
import { IntegrationPlanError } from '../src/core/engine/rv-reference-integrate-plan';
import { IntegrationSourceError, type IntegrationSource } from '../src/core/engine/rv-reference-integrate-source';
import { setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { getProblems, clearAllProblems } from '../src/core/hmi/problems-store';
import type { SceneBaseSwitch } from '../src/core/hmi/scene/scene-base-switch';
import type { RvIntegrateReferenceOp } from '../src/core/ops/rv-unified-ops';

let source: IntegrationSource;
beforeEach(() => {
  clearAllProblems(); calls.captureError = null; calls.bakeError = null; vi.clearAllMocks();
  const tree = new Group(); tree.name = 'Part'; setNodeId(tree, 'r');
  source = { tree, key: 'part', sourceSha256: 'source-sha', scope: null, sources: {}, inner: {} };
  calls.serialise.mockResolvedValue({ sha256: 'payload-sha', bytes: new ArrayBuffer(3) }); calls.persist.mockResolvedValue('opfs');
});
afterEach(clearAllProblems);

function fixture() {
  const root = new Group(); root.name = 'Document'; const p = new Group(); p.name = 'Placement'; setNodeId(p, 'p');
  setAssetReference(p, { assetId: 'part' }); setPlacementMeta(p, {}); root.add(p);
  const ops: RvIntegrateReferenceOp[] = []; let refusal: IntegrationRefusal | null = null;
  const held = new Map<string, ArrayBuffer>(); const payloadBytes = new Map<string, ArrayBuffer>();
  const sw = { viewer: { currentModelRoot: root, registry: { getGltfNodeNames: () => [] }, getPlugin: () => undefined,
      getSignatureState: () => 'none', placements: { state: 'idle', keyOf: () => 'part',
        instanceOf: () => ({ baked: { template: source.tree, signatureState: 'none' } }), isPlacementRegistered: () => true } },
    refusalError: () => refusal, prepared: new Map(), integrationProblems: new Map(), held, payloadBytes, preparing: 0,
    document: { ops }, host: { settings: () => ({}), cancelAutosave: () => {} },
    effectiveBase: async () => new ArrayBuffer(3), bytesOf: async (id: string) => held.get(id) ?? null,
    reproject: vi.fn(async () => {}), adopt: (id: string, bytes: ArrayBuffer) => held.set(id, bytes),
    reconcile: () => { if (!ops.length) { held.clear(); payloadBytes.clear(); } },
    store: { applyOp: async (op: RvIntegrateReferenceOp) => { await applyBaseSwitchForward(sw, op); ops.push(op); } },
  } as unknown as SceneBaseSwitch;
  return { sw, root, p, ops, refuse: (error: IntegrationRefusal) => { refusal = error; } };
}

it.each(['entry', 'selection', 'capture', 'trial', 'executor'] as const)('reports exactly one refusal from %s, including nested caller/executor catches', async stage => {
  const f = fixture(); const before = JSON.stringify(f.root.toJSON());
  let code = 'integration-reference-missing'; let message: string = INTEGRATION_REFUSALS['integration-reference-missing'];
  if (stage === 'entry') { const e = new IntegrationRefusal('integration-variant-active'); f.refuse(e); code = e.code; message = e.message; }
  if (stage === 'capture') { const e = new IntegrationSourceError('integration-source-refused', 'Source refused before payload storage.'); calls.captureError = e; code = e.code; message = e.message; }
  if (stage === 'trial') { const e = new IntegrationPlanError('integration-trial-refused', 'Trial refused before any document change.'); calls.bakeError = e; code = e.code; message = e.message; }
  if (stage === 'executor') {
    const e = new IntegrationRefusal('integration-variant-active'); code = e.code; message = e.message;
    f.sw.store.applyOp = async op => { f.refuse(e); await applyBaseSwitchForward(f.sw, op as RvIntegrateReferenceOp); };
  }
  await expect(integrateReferences(f.sw, [stage === 'selection' ? 'missing' : 'p'], {}), `${stage}: code=${code}`).rejects.toMatchObject({ code });
  const problems = getProblems().filter(p => p.id.startsWith('integrate:'));
  expect(problems, `${stage}: exactly one report ${JSON.stringify(problems)}`).toHaveLength(1);
  expect(problems[0], `${stage}: central code and text`).toMatchObject({ code, severity: 'error', detail: expect.stringContaining(message) });
  expect(JSON.stringify(f.root.toJSON()), `${stage}: unchanged document`).toBe(before);
  expect(f.ops, `${stage}: no marker`).toEqual([]);
  expect(f.sw.payloadBytes.size, `${stage}: no held payload`).toBe(0);
  expect(calls.persist, `${stage}: no persistent payload`).not.toHaveBeenCalled();
});

it.each(['absent', 'unmaterialized'] as const)('accepts own stored replay bytes with %s former placement state in the new session', async state => {
  const f = fixture();
  if (state === 'absent') f.p.removeFromParent();
  else f.sw.viewer.placements.instanceOf = () => null;
  const op: RvIntegrateReferenceOp = { id: 'restored-marker', kind: 'integrateReference', schemaV: 1, ts: 0,
    references: [{ address: '#p', payloadSha256: 'payload-sha', sourceSha256: 'source-sha' }], recursive: false, integratedAt: '' };
  f.sw.held.set(op.id, new ArrayBuffer(3));
  await expect(applyBaseSwitchForward(f.sw, op), 'new-session replay uses the own-document storage boundary').resolves.toBeUndefined();
  expect(f.sw.reproject, 'restored own bytes are loaded without invented placement permissions').toHaveBeenCalledTimes(1);
  expect(getProblems(), 'own stored replay has no refusal').toEqual([]);
});
