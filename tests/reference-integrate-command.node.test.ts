// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { CommandRegistry, type CommandContext } from '../src/core/hmi/rv-command-registry';
import { ensureReferenceIntegrateCommandsRegistered } from '../src/core/hmi/reference-integrate-commands';
import { referenceIntegrate, documentIntegrateReferences } from '../src/core/hmi/reference-integrate-command-impl';
import { commandClassOf, callClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { RV_OP_ORIGIN, describeRvOp, rvOpTouchesHierarchy, type RvIntegrateReferenceOp } from '../src/core/ops/rv-unified-ops';
import { resolveOpTarget, RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { INTEGRATION_REFUSALS } from '../src/core/engine/rv-reference-integrate-refusals';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';
import vectors from './fixtures/command-class-vectors.json';

afterEach(() => vi.restoreAllMocks());

function context(): CommandContext {
  const root = new Group(); root.name = 'Document'; setNodeId(root, 'root');
  const p = new Group(); p.name = 'Placement'; setNodeId(p, 'p');
  setAssetReference(p, { assetId: 'part' }); setPlacementMeta(p, {}); root.add(p);
  const registry = new NodeRegistry(); registry.registerDocument(root);
  root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
  return { viewer: { registry, currentModelRoot: root, modes: { activeMode: 'planner' } } as unknown as RVViewer,
    doc: null, handle: null, selection: ['some-other-selection'], mode: 'planner' };
}

describe('integration commands: open registration and macro identity', () => {
  it('registers edit descriptors idempotently, with long jobs and explicit schemas', () => {
    const registry = new CommandRegistry(); ensureReferenceIntegrateCommandsRegistered(registry);
    ensureReferenceIntegrateCommandsRegistered(registry);
    expect(registry.list().map(d => d.id), 'only the two requested commands, no restore').toEqual(['reference.integrate', 'document.integrateReferences']);
    for (const d of registry.list()) {
      expect(d, `descriptor ${d.id}`).toMatchObject({ available: true, macro: true, scope: 'none', readOnly: false, timeoutMs: 180_000 });
      expect(commandClassOf(d), `${d.id} CONNECT class`).toBe('edit');
      expect(awaitableBody(d.impl), `${d.id} has a lazy loader`).toBe('function');
    }
    expect(registry.get('reference.integrate')?.argsSchema, 'single schema').toEqual({ address: 'string', recursive: 'boolean' });
    expect(registry.get('document.integrateReferences')?.argsSchema, 'whole-document schema').toEqual({});
  });

  it('resolves a typed path exactly once; the resulting macro line survives selection changes', () => {
    const ctx = context(); const input = ctx.viewer.registry!.getPathForNode(ctx.viewer.currentModelRoot!.children[0])!;
    const lookup = vi.spyOn(ctx.viewer.registry!, 'findNodeForUser');
    const args = referenceIntegrate.resolveArgs!(ctx, { address: input });
    expect(args, `input=${input}, args=${JSON.stringify(args)}`).toEqual({ address: '#p', recursive: false });
    expect(lookup.mock.calls, `typed input calls=${JSON.stringify(lookup.mock.calls)}`).toEqual([[input]]);
    const replay = referenceIntegrate.resolveArgs!({ ...ctx, selection: [] }, args);
    expect(replay, `replay=${JSON.stringify(replay)}`).toEqual(args);
    expect(lookup.mock.calls.length, 'replaying an address never uses the user/path resolver').toBe(1);
    expect(documentIntegrateReferences.resolveArgs!(ctx, {}), 'whole-document macro args').toEqual({});
  });

  it('never guesses a missing stored address, even when its text is a display name', () => {
    const ctx = context(); const lookup = vi.spyOn(ctx.viewer.registry!, 'findNodeForUser');
    expect(() => referenceIntegrate.resolveArgs!(ctx, { address: '#Placement' }), 'missing identity refuses').toThrow(INTEGRATION_REFUSALS['integration-address-unknown']);
    expect(lookup.mock.calls, 'address lookup has no path fallback').toEqual([]);
  });

  it.each(['reference.integrate', 'document.integrateReferences'])('preserves the central code in cold read-only preparation for %s', async id => {
    const registry = new CommandRegistry(); ensureReferenceIntegrateCommandsRegistered(registry);
    const restore = setViewLockPolicy({ readOnlyInspector: true });
    try {
      const result = await registry.prepare(id, { handle: null, selection: [] }, {}, context().viewer);
      expect(result, `prepare ${id}=${JSON.stringify(result)}`).toMatchObject({ ok: false,
        reason: INTEGRATION_REFUSALS['integration-read-only-document'], details: { code: 'integration-read-only-document' } });
    } finally { restore(); }
  });

  it.each([
    { id: 'reference.integrate', args: { address: '#absent' }, code: 'integration-address-unknown' },
    { id: 'reference.integrate', args: { address: '#p', allowUntrusted: true }, code: 'integration-invalid-args' },
    { id: 'document.integrateReferences', args: { allowUntrusted: true }, code: 'integration-invalid-args' },
  ] as const)('preserves domain codes during macro preparation: $id / $code', async ({ id, args, code }) => {
    const registry = new CommandRegistry(); ensureReferenceIntegrateCommandsRegistered(registry);
    const result = await registry.prepare(id, { handle: null, selection: ['unrelated'] }, args, context().viewer);
    expect(result, `prepare ${id} args=${JSON.stringify(args)} result=${JSON.stringify(result)}`).toMatchObject({
      ok: false, kind: 'disabled', reason: INTEGRATION_REFUSALS[code], details: { code },
    });
  });

  it.each([{ address: '#p', recursive: 'false' }, { address: '#p', allowUntrusted: true }, { recursive: true }])('rejects malformed or trust-relaxing args %j', raw => {
    expect(() => referenceIntegrate.resolveArgs!(context(), raw as never), `args=${JSON.stringify(raw)}`).toThrow(INTEGRATION_REFUSALS['integration-invalid-args']);
  });

  it('uses the central read-only refusal even before loading the body', async () => {
    const registry = new CommandRegistry(); ensureReferenceIntegrateCommandsRegistered(registry);
    const load = vi.spyOn(registry.get('reference.integrate')!, 'impl');
    const restore = setViewLockPolicy({ readOnlyInspector: true });
    try {
      const result = await registry.execute('reference.integrate', { address: '#p' }, { origin: 'mcp', viewer: context().viewer });
      expect(result, `cold read-only=${JSON.stringify(result)}`).toMatchObject({ ok: false,
        reason: INTEGRATION_REFUSALS['integration-read-only-document'], details: { code: 'integration-read-only-document' } });
      expect(load.mock.calls, 'cold read-only gate loads no integration body').toEqual([]);
    } finally { restore(); }
  });

  it('classifies the shared source vectors as edit, including wrapped and batch calls', () => {
    const registry = new CommandRegistry(); ensureReferenceIntegrateCommandsRegistered(registry);
    const selected = vectors.filter(v => v.ids?.some(id => ['reference.integrate', 'document.integrateReferences'].includes(id)));
    expect(selected.length, `integration vectors=${selected.map(v => v.name)}`).toBe(4);
    for (const v of selected) expect(callClassOf(v.tool, v.arguments, id => {
      const d = registry.get(id); return d && commandClassOf(d);
    }, () => undefined, 'edit'), `vector=${v.name}`).toBe('edit');
  });

  it('excludes a placement without a connected AssetReference from the collective command', () => {
    const ctx = context(); const previous = getSceneStore();
    delete ctx.viewer.currentModelRoot!.children[0].userData.realvirtual.AssetReference;
    setSceneStore({ document: { inTransaction: false }, projectionSuspended: false,
      getSnapshot: () => ({ draft: {} }), isTransient: () => false } as unknown as SceneStore);
    try {
      const result = documentIntegrateReferences.enabled(ctx, {});
      expect(result, `non-reference placement admission=${JSON.stringify(result)}`).toEqual({
        reason: INTEGRATION_REFUSALS['integration-nothing-to-integrate'], details: { code: 'integration-nothing-to-integrate' },
      });
    } finally { setSceneStore(previous as SceneStore); }
  });
});

function awaitableBody(loader: unknown): string { return typeof loader; }

describe('integration marker pins', () => {
  it.each([false, true])('keeps scene routing, hierarchy and command undo text, all=%s', async all => {
    const op: RvIntegrateReferenceOp = { id: 'marker', kind: 'integrateReference', ts: 0, schemaV: 1,
      references: [{ address: '#p', sourceSha256: 'source', payloadSha256: 'payload' }], recursive: all, integratedAt: '2026-11-25', ...(all ? { all: true } : {}) };
    expect(RV_OP_ORIGIN[op.kind], 'marker origin').toBe('scene');
    expect(rvOpTouchesHierarchy(op), `hierarchy all=${all}`).toBe(true);
    expect(describeRvOp(op), `undo all=${all}`).toBe(all ? 'Integrate all references' : 'Integrate reference');
    const entries = materialise([op]).integratedReferences;
    expect(entries, `materialised all=${all}: ${JSON.stringify(entries)}`).toEqual([
      { placementId: 'p', state: 'integrate', sourceSha256: 'source', payloadSha256: 'payload', recursive: all, integratedAt: '2026-11-25' },
    ]);
    for (const mode of ['scene', 'asset'] as const) expect(resolveOpTarget(op, mode), `route in ${mode}`).toBe('scene');
    const forward = vi.fn(async () => {});
    const executor = new RvUnifiedExecutor(context().viewer, 'scene');
    executor.sceneBaseSwitch = { applyBaseSwitch: forward };
    await executor.applyForward(op); await executor.applyInverse(op);
    expect(forward.mock.calls, `executor directions all=${all}`).toEqual([[op, 'forward'], [op, 'inverse']]);
    executor.dispose();
  });
});
