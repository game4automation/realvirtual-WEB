// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { createPlannerCommandDescriptors, ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { callClassOf, commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { renderCommandClassAllowlist } from '../src/plugins/mcp-bridge/rv-mcp-command-class-render';
import { inverseOp, materialise, type AddNodeOp, type SetFieldOp } from '../src/core/hmi/scene/rv-scene-edits';
import { registerSwapRebinder, swapRebinders, type SwapRebinder } from '../src/core/engine/rv-swap-rebinder-registry';

afterEach(() => vi.unstubAllGlobals());

describe('socket replacement open command seam', () => {
  it('stays discoverable and answers unavailable/development before loading an implementation', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const registry = new CommandRegistry(); ensurePlannerCommandsRegistered(registry);
    const descriptor = registry.get('layout.socketReplace')!;
    const load = vi.fn(descriptor.impl);
    registry.register({ ...descriptor, impl: load });
    expect(descriptor).toMatchObject({ macro: true, readOnly: false, toolClass: 'edit', unavailableReason: 'development' });
    expect(await registry.execute('layout.socketReplace', { socketAddress: '#socket', catalogId: 'tool' }, { origin: 'mcp' }))
      .toEqual({ ok: false, kind: 'unavailable', reason: 'development' });
    expect(load).not.toHaveBeenCalled();
    vi.stubGlobal('__RV_INTERNAL__', true);
    expect(registry.isAvailable(descriptor)).toBe(false);
    vi.stubGlobal('__RV_RELEASED_GATES__', ['socket.replace']);
    expect(registry.isAvailable(descriptor)).toBe(true);
  });

  it('classifies direct, wrapped and batched calls as edit in the generated CONNECT vocabulary', () => {
    const descriptor = createPlannerCommandDescriptors().find(d => d.id === 'layout.socketReplace')!;
    const table = new Map([[descriptor.id, commandClassOf(descriptor)]]);
    expect(renderCommandClassAllowlist(table, 'edit')).toContain('["layout.socketReplace"] = "edit"');
    const vectors = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/command-class-vectors.json'), 'utf8')) as Array<{
      tool: string; arguments: unknown; ids?: string[];
    }>;
    const swaps = vectors.filter(v => v.ids?.includes(descriptor.id));
    expect(swaps).toHaveLength(3);
    for (const v of swaps) expect(callClassOf(v.tool, v.arguments, id => table.get(id), () => undefined, 'file')).toBe('edit');
    expect(descriptor.mcp).toBeUndefined();
  });

  it('keeps the body lazy and the core service independent of planner imports', () => {
    const root = resolve(__dirname, '../src');
    const descriptor = readFileSync(resolve(root, 'core/hmi/library-selector-command-descriptors.ts'), 'utf8');
    expect(descriptor).toContain("await import('./socket-replace-command')");
    expect(readFileSync(resolve(root, 'plugins/layout-planner/planner-commands.ts'), 'utf8')).toContain('socketReplaceDescriptor()');
    for (const path of ['core/engine/rv-socket-service.ts', 'core/engine/rv-swap-rebinder-registry.ts', 'core/hmi/socket-replace-command.ts']) {
      expect(readFileSync(resolve(root, path), 'utf8')).not.toMatch(/(?:from|import\()\s*['"][^'"]*plugins\//);
    }
  });
});

describe('atomic socket reference history payload', () => {
  const added: AddNodeOp = { kind: 'addNode', id: 'add', ts: 0, schemaV: 1, nodePath: 'Cell/Mount',
    spec: { name: 'Mount', parentPath: 'Cell', position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1],
      components: { AssetSocket: {}, IKPath: { StartNextPath: { address: 'p#target' } }, MechanismPath: {} } } };

  it('preserves ordinary added-node nulls and empty components through socket history', () => {
    const fill: SetFieldOp = { kind: 'setField', id: 'fill', ts: 0, schemaV: 1, nodePath: added.nodePath,
      componentType: 'AssetReference', fieldName: 'assetId', value: 'tool', prev: undefined,
      socketReference: { value: { assetId: 'tool', providerId: 'project', sourceId: 'tools' } } };
    const clear: SetFieldOp = { kind: 'setField', id: 'clear', ts: 0, schemaV: 1, nodePath: added.nodePath,
      componentType: 'IKPath', fieldName: 'StartNextPath', prev: { address: 'p#target' }, value: null };
    for (const history of [[], [fill], [fill, inverseOp(fill)]]) {
      const edits = materialise([added, clear, ...history]);
      const components = edits.addedNodes[0].spec.components;
      expect(components.IKPath).toEqual({ StartNextPath: null });
      expect(components.MechanismPath).toEqual({});
      expect(components.AssetSocket).toEqual({});
      if (history.length === 1) expect(components.AssetReference).toEqual(fill.socketReference!.value);
      else expect(components.AssetReference).toBeUndefined();
      expect(added.spec.components.IKPath).toEqual({ StartNextPath: { address: 'p#target' } });
    }
  });

  it('removes old qualifiers when folding an atomic replacement into an added node', () => {
    const prev = { assetId: 'old', providerId: 'library-projects', sourceId: 'old-source', path: 'legacy.glb' };
    const value = { assetId: 'next' };
    const op: SetFieldOp = { kind: 'setField', id: 'replace', ts: 0, schemaV: 1, nodePath: added.nodePath,
      componentType: 'AssetReference', fieldName: 'assetId', prev: prev.assetId, value: value.assetId,
      socketReference: { prev, value } };
    const node = { ...added, spec: { ...added.spec, components: { ...added.spec.components, AssetReference: prev } } };
    expect(materialise([node, op]).addedNodes[0].spec.components.AssetReference).toEqual(value);
    expect(materialise([node, op, inverseOp(op)]).addedNodes[0].spec.components.AssetReference).toEqual(prev);
  });

  it('folds one reference op with qualifier removal and preserves unrelated components', () => {
    const prev = { assetId: 'old', providerId: 'library-projects', sourceId: 'old-source', path: 'legacy.glb' };
    const value = { assetId: 'next' };
    const op: SetFieldOp = { kind: 'setField', id: 'swap', ts: 0, schemaV: 1, nodePath: 'Cell/Mount',
      componentType: 'AssetReference', fieldName: 'assetId', value: value.assetId, prev: prev.assetId,
      socketReference: { prev, value } };
    const edits = materialise([op]);
    expect(edits.overlay.nodes['Cell/Mount']).toEqual({ AssetReference: {
      assetId: 'next', providerId: null, sourceId: null, path: null,
    } });
    const inverse = inverseOp(op) as SetFieldOp;
    expect(inverse.socketReference).toEqual({ value: prev, prev: value });
    expect(materialise([inverse]).overlay.nodes['Cell/Mount'].AssetReference).toEqual(prev);
    expect(JSON.parse(JSON.stringify(op)).socketReference).toEqual(op.socketReference);
  });
});

describe('swap rebinder registry', () => {
  it('has no production rebinder and returns an owned unregister with stable snapshots', () => {
    expect(swapRebinders()).toEqual([]);
    const rebinder: SwapRebinder = { preflight: () => {}, prepare: () => {}, apply: () => {} };
    const off = registerSwapRebinder('Test', rebinder);
    try {
      const snapshot = swapRebinders();
      expect(snapshot).toEqual([rebinder]);
      expect(() => registerSwapRebinder('Test', rebinder)).toThrow('already registered');
      off();
      expect(swapRebinders()).toEqual([]);
      expect(snapshot).toEqual([rebinder]);
    } finally { off(); }
  });
});
