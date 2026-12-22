// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** F6 SESSION evidence. Synthetic placement/field commands use the real command
 * registry, MCP execution wrapper, macro recorder/replay and AssetDocument ops.
 * Placement materialisation is a fixture adapter. In the private edition field
 * writes dispatch the production editor.setField command; the community edition
 * uses an adapter to the same real document setter, with no skipped test.
 * No adapter imitates resolution, the writer, export or audit.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVDrive } from '../src/core/engine/rv-drive';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { readGlbJson } from '../src/core/engine/rv-binary-resources';
import { auditReferences } from '../src/core/engine/rv-reference-audit';
import { applySchema, getRegisteredFactories, resolveComponentRefs } from '../src/core/engine/rv-component-registry';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { exportAssetGlb, type ExportIdentityReport } from '../src/core/editor/rv-asset-glb-export';
import { commandRegistry, type CommandImpl } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { getProblems, reportReferenceAudit, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { macroBookOf, macroJobs, macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { makeSpikeViewer, ref, extrasOf, HOLDER } from './helpers/spike-610-ref-fixture';
import { node, sceneToGlb } from './helpers/migrate-769-fixtures';
import { storedPositionsOf, type WrittenGltfJson } from './helpers/stored-ref-walker';

const DRIVE = 'realvirtual.Drive';
const PLACE = 'reference2648.place', SET = 'reference2648.setField';
const cleanup: Array<() => void> = [];

afterEach(() => {
  macroRecorder._resetForTest(); macroJobs._resetForTest();
  setActiveAssetContext(null); commandRegistry.attachViewer(undefined);
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  resetProblemsForTests(); vi.restoreAllMocks();
});

/** Runtime materialisation seam: each source has an Axis with the same file-local
 * id. Only the second source has Rack/UniqueDrive. No source geometry is needed.
 * On reload we materialise the saved reference nodes again, just as an instancer does.
 */
function materialise(registry: NodeRegistry, placement: Object3D, second: boolean) {
  const axis = node('Axis', { Drive: { Direction: 'LinearX' } }); setNodeId(axis, 'shared-axis');
  placement.add(axis);
  if (second) {
    const rack = node('Rack'); setNodeId(rack, 'rack');
    const unique = node('UniqueDrive', { Drive: { Direction: 'LinearX' } }); setNodeId(unique, 'unique-drive');
    rack.add(unique); placement.add(rack);
  }
  placement.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  registry.registerScopeNames(placement, ['Module']);
  // Newly authored placements carry runtime identity until export promotes it.
  const placementId = identityIdOf(placement);
  expect(placementId).toBeTypeOf('string');
  if (!placementId) throw new Error('Synthetic placement has no identity');
  registry.registerOccurrence(placement, placementId, { contentRootId: 'module-root' });
  placement.traverse(n => {
    if (n.userData.realvirtual?.Drive) registry.register('Drive', NodeRegistry.computeNodePath(n), new RVDrive(n));
  });
}

async function session() {
  await __clearDraftStoresForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const scene = new Scene(); scene.name = 'Asset';
  scene.add(node('Holder', { [HOLDER]: { DriveA: ref('', DRIVE), DriveB: ref('', DRIVE), Tools: [] } }));
  const loaded = await loadGLB('session-2648.glb', new Scene(), { data: await sceneToGlb(scene), preserveHierarchy: true });
  const base = makeSpikeViewer();
  const viewer = { ...base.viewer, scene: loaded.root.parent, registry: loaded.registry, currentModelRoot: loaded.root,
    modes: { activeMode: 'editor' }, selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
  } as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer); cleanup.push(() => doc.dispose());
  setActiveAssetContext({ viewer, doc });
  const register = <A, R>(id: string, argsSchema: Record<string, 'string' | 'boolean'>, impl: CommandImpl<A, R>) => {
    cleanup.push(commandRegistry.register({ id, label: id, readOnly: false, macro: true, scope: 'editor',
      available: true, unavailableReason: 'Test fixture unavailable', argsSchema,
      impl: async () => impl, eagerImpl: impl }));
  };
  register(PLACE, { name: 'string', second: 'boolean' }, {
    enabled: () => true, resolveArgs: (_ctx, a: { name: string; second: boolean }) => ({ ...a }),
    async run(_ctx, a) {
      let path = '';
      await doc.withTransaction('Place synthetic module', async () => {
        path = await doc.createEmptyNode('Asset', a.name);
        await doc.setFieldAwaited(path, 'AssetReference', 'assetId', a.second ? 'synthetic-second' : 'synthetic-first', undefined);
      });
      materialise(loaded.registry, loaded.registry.getNode(path)!, a.second);
      return { path };
    },
  });
  register(SET, { field: 'string', valueJson: 'string' }, {
    enabled: () => true, resolveArgs: (_ctx, a: { field: string; valueJson: string }) => ({ ...a }),
    async run(_ctx, a) {
      const holder = loaded.root.getObjectByName('Holder')!;
      await doc.setFieldAwaited('Asset/Holder', HOLDER, a.field, JSON.parse(a.valueJson), extrasOf(holder, HOLDER)[a.field]);
      return { field: a.field };
    },
  });
  const commands = new McpCommandTools(() => viewer), macros = new McpMacroTools(() => viewer);
  ensureEditorCommandsRegistered();
  const execute = async (id: string, args: Record<string, unknown>) => {
    const answer = JSON.parse(await commands.webExecute(id, JSON.stringify(args)));
    expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true, status: 'ok' });
    return answer;
  };
  // Both placements arrive AFTER the initial GLB load, through MCP-bound commands.
  await execute(PLACE, { name: 'First', second: false });
  await execute(PLACE, { name: 'Second', second: true });
  const setField = (field: string, value: unknown) => __RV_HAS_PRIVATE__
    ? execute('editor.setField', { path: 'Asset/Holder', componentType: HOLDER, fieldName: field, valueJson: JSON.stringify(value) })
    : execute(SET, { field, valueJson: JSON.stringify(value) });
  return { ...loaded, viewer, doc, commands, macros, execute, setField, holder: loaded.root.getObjectByName('Holder')! };
}

async function reload(bytes: ArrayBuffer) {
  const loaded = await loadGLB('session-saved-2648.glb', new Scene(), { data: bytes, preserveHierarchy: true });
  for (const name of ['First', 'Second']) materialise(loaded.registry, loaded.root.getObjectByName(name)!, name === 'Second');
  const holder = loaded.root.getObjectByName('Holder')!;
  const instance = loaded.registry.componentOn<Record<string, unknown>>(holder, HOLDER)!;
  // Complete the synthetic placement load barrier before binding main-model refs.
  applySchema(instance, getRegisteredFactories().get(HOLDER)!.schema, extrasOf(holder, HOLDER));
  resolveComponentRefs(instance, loaded.registry, holder);
  return { ...loaded, holder, instance };
}

describe('plan-2648 F6 — synthetic MCP/macro session with two placements', () => {
  it.each(['mcp', 'macro'] as const)('%s: 0 addresses from guesses; ambiguity stays unbound; export/reload retains Problems', async origin => {
    const f = await session();
    const values = { DriveA: ref('UniqueDrive', DRIVE), DriveB: ref('Rack/UniqueDrive', DRIVE), Tools: [ref('Retired/Axis', DRIVE)] };
    if (origin === 'macro') expect(JSON.parse(await f.macros.webMacroRecordStart('integrity'))).toMatchObject({ recording: 'integrity' });
    for (const [field, value] of Object.entries(values)) await f.setField(field, value);
    if (origin === 'macro') {
      expect(JSON.parse(await f.macros.webMacroRecordStop())).toMatchObject({ steps: 3 });
      expect(macroBookOf(f.doc.document).macros.get('integrity')?.steps.map(s => s.kind)).toEqual(['command', 'command', 'command']);
      expect(macroBookOf(f.doc.document).macros.get('integrity')?.steps.map(s => s.kind === 'command' ? s.command : ''))
        .toEqual(Array(3).fill(__RV_HAS_PRIVATE__ ? 'editor.setField' : SET));
      for (let i = 0; i < 3; i++) await f.doc.undo();
      const job = JSON.parse(await f.macros.webMacroReplay('integrity'));
      expect(job.jobId).toBeTypeOf('string');
      await vi.waitFor(async () => {
        expect(JSON.parse(await f.macros.webMacroStatus(job.jobId))).toMatchObject({ state: 'done', counts: { ok: 3 } });
      });
    }
    expect(extrasOf(f.holder, HOLDER)).toMatchObject(values);
    expect(f.registry.findNodeForUser('UniqueDrive')).toMatchObject({ via: 'guess', stage: 'suffix' });
    expect.soft(f.registry.resolve(ref('Retired/Axis', DRIVE), f.holder, f.holder).drive).toBeNull();
    expect.soft(f.registry.componentOn<Record<string, unknown>>(f.holder, HOLDER)?.Tools).toEqual([null]);
    const before = JSON.stringify(f.holder.userData.realvirtual);
    let report: ExportIdentityReport | undefined;
    const bytes = await exportAssetGlb(f.root, 'Asset', undefined, undefined, { registry: f.registry, onIdentityReport: r => { report = r; } });
    expect.soft(JSON.stringify(f.holder.userData.realvirtual)).toBe(before);
    expect.soft(report?.references).toMatchObject({ references: 3, addresses: 0, unresolved: 3, guessed: [] });
    const positions = storedPositionsOf(readGlbJson(bytes) as WrittenGltfJson);
    expect.soft(positions).toHaveLength(3);
    expect.soft(positions.filter(p => p.form === 'address')).toEqual([]);
    expect.soft(positions.map(p => p.path).sort()).toEqual(['UniqueDrive', 'Rack/UniqueDrive', 'Retired/Axis'].sort());
    expect.soft(positions.every(p => p.form === 'unresolved')).toBe(true);
    for (let i = 0; i < 2; i++) {
      reportReferenceAudit(auditReferences(f.registry).findings);
      expect.soft(getProblems().filter(p => p.code.startsWith('reference-')).map(p => p.code))
        .toEqual(['reference-unresolved', 'reference-unresolved', 'reference-unresolved']);
    }
    resetProblemsForTests();
    const again = await reload(bytes);
    const written = extrasOf(again.holder, HOLDER);
    for (const value of [written.DriveA, written.DriveB, ...(written.Tools as unknown[])]) {
      expect.soft(again.registry.resolve(value as never, again.holder, again.holder).drive ?? null).toBeNull();
    }
    expect.soft(again.instance.DriveA).toBeNull();
    expect.soft(again.instance.DriveB).toBeNull();
    // Kept unresolved array elements may retain their stored label for deferred
    // consumers; none may contain a Drive instance from either placement.
    expect.soft((again.instance.Tools as unknown[]).some(v => v instanceof RVDrive)).toBe(false);
    reportReferenceAudit(auditReferences(again.registry).findings);
    expect(getProblems().filter(p => p.code.startsWith('reference-')).map(p => p.code))
      .toEqual(['reference-unresolved', 'reference-unresolved', 'reference-unresolved']);
  });

  it('an exact placement path keeps its independently expected occurrence/address after reload', async () => {
    const f = await session();
    const placement = f.root.getObjectByName('Second')!;
    const placementId = identityIdOf(placement);
    expect(placementId).toBeTypeOf('string');
    const expected = `${placementId}#unique-drive`;
    await f.setField('DriveA', ref('Asset/Second/Rack/UniqueDrive', DRIVE));
    expect(extrasOf(f.holder, HOLDER).DriveA).toEqual({ type: 'ComponentReference', address: expected, componentType: DRIVE });
    const bytes = await exportAssetGlb(f.root, 'Asset', undefined, undefined, { registry: f.registry });
    const positions = storedPositionsOf(readGlbJson(bytes) as WrittenGltfJson).filter(p => p.path !== '');
    expect(positions.map(p => p.value)).toEqual([{ type: 'ComponentReference', address: expected, componentType: DRIVE }]);
    const again = await reload(bytes);
    const drive = again.registry.resolve(extrasOf(again.holder, HOLDER).DriveA as never, again.holder, again.holder).drive;
    expect(drive?.node).toBe(again.root.getObjectByName('UniqueDrive'));
    expect(again.instance.DriveA).toBe(drive);
    expect(again.registry.getAddressForNode(drive!.node)).toBe(expected);
    expect(auditReferences(again.registry).findings).toEqual([]);
  });
});
