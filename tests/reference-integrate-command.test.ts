// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Plan 9.4: real byte loader, project provider, planner and document history. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
const io = vi.hoisted(() => ({ bodies: new Map<string, Uint8Array>() }));
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: vi.fn(async (slot: string) => { const glb = io.bodies.get(slot); return glb ? { glb, revision: 'rev', target: 'opfs' } : null; }),
  writeSceneGlbBody: vi.fn(async (write: { sceneId: string; glb: Uint8Array }) => { io.bodies.set(write.sceneId, write.glb); return { revision: 'rev', target: 'opfs' }; }),
  dropSceneGlbBody: vi.fn(async (slot: string) => { io.bodies.delete(slot); }), sceneGlbBodyRevision: vi.fn(async () => null),
}));
vi.mock('../src/core/hmi/scene/rv-integrate-payload', async original => {
  const actual = await original<typeof import('../src/core/hmi/scene/rv-integrate-payload')>();
  return { ...actual, storePayload: vi.fn(actual.storePayload) };
});
vi.mock('../src/core/engine/rv-reference-integrate', async original => {
  const actual = await original<typeof import('../src/core/engine/rv-reference-integrate')>();
  return { ...actual, integrateReferenceNode: vi.fn(actual.integrateReferenceNode) };
});
import { CommandRegistry, type ExecuteResult } from '../src/core/hmi/rv-command-registry';
import { ensureReferenceIntegrateCommandsRegistered } from '../src/core/hmi/reference-integrate-commands';
import { IntegrationRefusal, type IntegrationRefusalCode } from '../src/core/engine/rv-reference-integrate-refusals';
import { LIBRARY_PART_CHANGED } from '../src/core/engine/rv-reference-integrate-capture';
import { carryByteOrigin, byteOriginOf } from '../src/core/engine/rv-script-trust';
import { getAssetReference } from '../src/core/engine/rv-asset-reference';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { integratedNodeId } from '../src/core/engine/rv-reference-integrate-ids';
import { SLIDE_NODE_ID } from './helpers/nested-placement-fixture';
import { getProblems, reportProblem } from '../src/core/hmi/problems-store';
import { setVariantInScene } from '../src/core/hmi/rv-run-lease';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { listBlobs } from '../src/core/storage/rv-opfs-blobs';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import * as payloads from '../src/core/hmi/scene/rv-integrate-payload';
import * as core from '../src/core/engine/rv-reference-integrate';
import { integrationTrustWorld, resetIntegrationTrustWorld } from './helpers/reference-integrate-trust-world';

type World = Awaited<ReturnType<typeof integrationTrustWorld>>;
const CLEAN = { unindexed: [], stale: [], wrong: [] };
const diag = (stage: string, actual: unknown) => `${stage}: ${JSON.stringify(actual)}`;
function registry() { const r = new CommandRegistry(); ensureReferenceIntegrateCommandsRegistered(r); return r; }
function dispatch(w: World, r: CommandRegistry, args: unknown = { address: '#p' }, all = false) {
  return r.execute(all ? 'document.integrateReferences' : 'reference.integrate', args, { viewer: w.viewer, origin: 'mcp' });
}
function refused(result: ExecuteResult, code: IntegrationRefusalCode, part?: string) {
  expect(result, diag(`central refusal ${code}`, result)).toMatchObject({ ok: false,
    reason: new IntegrationRefusal(code, part).message, details: { code } });
}
function audit(w: World, stage: string) {
  const actual = w.viewer.registry!.auditIdIndex(); expect(actual, diag(stage, actual)).toEqual(CLEAN);
}

describe.sequential('reference.integrate lifecycle (one shared loaded document)', () => {
  let w: World; let r: CommandRegistry; let oldPlacement: NonNullable<ReturnType<World['find']>>;
  let oldInstance: NonNullable<ReturnType<World['viewer']['placements']['instanceOf']>>;
  let recorded: unknown; let original: number[];
  beforeAll(async () => { await resetIntegrationTrustWorld(); io.bodies.clear(); w = await integrationTrustWorld(); r = registry(); });
  afterAll(async () => { await w?.dispose(); vi.restoreAllMocks(); });

  it('registers edit descriptors and records one resolved macro line for a typed path', async () => {
    for (const id of ['reference.integrate', 'document.integrateReferences']) expect(r.get(id), diag('descriptor', r.get(id)))
      .toMatchObject({ macro: true, readOnly: false, toolClass: 'edit', available: true });
    oldPlacement = w.find('p')!;
    oldInstance = w.viewer.placements.instanceOf(oldPlacement)!;
    const release = vi.spyOn(oldInstance.baked, 'release');
    const path = w.viewer.registry!.getPathForNode(oldPlacement)!;
    const resolve = vi.spyOn(w.viewer.registry!, 'findNodeForUser');
    const book = macroBookOf(w.store.document); const recorder = new MacroRecorder();
    recorder.start(w.store.document, book, 'Integrate', { id: 'trust-doc', name: 'Trust' });
    try {
      const result = await runCommandStep({ registry: r, recorder, viewer: w.viewer, doc: w.store.document,
        command: 'reference.integrate', args: { address: path } });
      expect(result.result, diag('recording dispatch', result)).toMatchObject({ ok: true });
      expect(result.recorded, diag('recorded line', result)).toBe(true);
    } finally { recorder.stop(); }
    recorded = book.macros.get('Integrate')!.steps;
    expect(recorded, diag('macro lines', recorded)).toMatchObject([
      { kind: 'command', command: 'reference.integrate', args: { address: '#p', recursive: false } },
    ]);
    expect(book.macros.get('Integrate')!.steps.length, diag('macro line count', recorded)).toBe(1);
    expect(resolve.mock.calls, diag('one typed-input resolution', resolve.mock.calls)).toEqual([[path]]);
    expect(w.store.document.ops.map(op => op.kind), diag('one undo step', w.store.document.ops)).toEqual(['integrateReference']);
    expect(w.store.describeUndo(), diag('undo label', w.store.describeUndo())).toBe('Undo: Integrate reference');
    expect(w.viewer.placements.instanceOf(oldPlacement), 'old placement instance after successful command').toBeNull();
    expect(oldInstance.released, diag('instance was actually released', { released: oldInstance.released })).toBe(true);
    expect(release.mock.calls.length, diag('part bake release count', release.mock.calls)).toBe(1);
    expect(getAssetReference(w.find('p')!), diag('owned content', w.find('p')?.userData.realvirtual)).toBeNull();
    audit(w, 'index after integrate');
  });

  it('undo restores the placement instance and keeps the ID index consistent', async () => {
    expect(w.store.document.ops.length, diag('integration prerequisite', w.store.document.ops)).toBe(1);
    original = [...await w.bake()];
    const integrations = vi.mocked(core.integrateReferenceNode).mock.calls.length;
    await w.store.undo(); await w.viewer.whenSceneReady();
    expect(w.viewer.placements.instanceOf(w.find('p')!), diag('instance after undo', w.viewer.placements.progress)).toBeTruthy();
    const restored = w.viewer.placements.instanceOf(w.find('p')!)!;
    expect(restored.released, diag('restored instance is live', { released: restored.released })).toBe(false);
    expect(restored === oldInstance, diag('undo rebuilt the released instance', { sameInstance: restored === oldInstance })).toBe(false);
    audit(w, 'index after undo');
    expect(vi.mocked(core.integrateReferenceNode).mock.calls.length, diag('undo does not integrate payloads again', { integrations }))
      .toBe(integrations);
  });

  it('redo uses the captured bytes and performs no new source capture or integration', async () => {
    expect(w.store.document.canRedo(), diag('redo prerequisite', w.store.document.redoBranch())).toBe(true);
    const integrations = vi.mocked(core.integrateReferenceNode).mock.calls.length;
    const read = vi.spyOn(w.viewer.placements, 'decodeFreshModel').mockRejectedValue(new Error('Changed library must never be read on redo'));
    await w.store.redo(); await w.viewer.whenSceneReady();
    expect(read.mock.calls, 'redo reads no current library payload').toEqual([]);
    expect([...await w.bake()], 'redo reproduces the captured document bytes').toEqual(original);
    expect(vi.mocked(core.integrateReferenceNode).mock.calls.length, diag('redo does not integrate payloads again', { integrations }))
      .toBe(integrations);
    expect(getAssetReference(w.find('p')!), 'redo removes the placement reference').toBeNull();
    audit(w, 'index after redo'); read.mockRestore();
  });

  it('saves with the normal project CAS path and reopens owned content', async () => {
    const result = await w.store.save(); expect(result, diag('planner save', result)).toBe('saved');
    const documentWrites = w.project.writes.filter(write => write.relPath === 'scenes/Trust.glb');
    expect(documentWrites, diag('document writes with expectation', w.project.writes)).toHaveLength(1);
    expect(documentWrites[0].expected, diag('save CAS', documentWrites[0])).toEqual(expect.any(String));
    await w.store.openDocument('trust-doc', { updateUrl: false, modeDecidedByCaller: true }); await w.viewer.whenSceneReady();
    expect(getAssetReference(w.find('p')!), diag('reference after reopening', w.find('p')?.userData.realvirtual)).toBeNull();
    expect(w.find('p')?.userData.realvirtual?.IntegratedReference, 'archive after save and reopening').toBeDefined();
    const child = w.find(integratedNodeId('p', SLIDE_NODE_ID));
    expect(child?.userData.realvirtual?.Drive, diag('owned child content after reopening', child?.userData.realvirtual))
      .toMatchObject({ TargetSpeed: 200 });
    expect(w.viewer.placements.placementEntries(), diag('placements after reopening', w.viewer.placements.progress)).toHaveLength(0);
    audit(w, 'index after save and reopening');
  });
});

describe('integration command admission and atomicity', () => {
  let w: World | undefined; let r: CommandRegistry;
  beforeEach(async () => { await resetIntegrationTrustWorld(); io.bodies.clear(); r = registry(); vi.clearAllMocks(); });
  afterEach(async () => { await w?.dispose(); w = undefined; setVariantInScene(false); vi.restoreAllMocks(); });

  async function unchanged(action: () => Promise<ExecuteResult>) {
    const world = w!; await world.sw.bases.settled();
    const before = { bytes: [...await world.bake()], tree: JSON.stringify(world.viewer.currentModelRoot!.toJSON()),
      addresses: world.viewer.registry!.getRegisteredAddresses().sort(), ops: [...world.store.document.ops], redo: [...world.store.document.redoBranch()],
      undo: world.store.describeUndo(), redoText: world.store.describeRedo(), stats: world.sw.stats(), payload: [...world.sw.payloadBytes],
      blobs: await listBlobs(), bodies: [...io.bodies].map(([slot, bytes]) => [slot, [...bytes]]),
      files: [...world.project.files].map(([path, bytes]) => [path, [...bytes]]), writes: [...world.project.writes], problems: [...getProblems()] };
    const result = await action();
    await world.sw.bases.settled();
    expect([...await world.bake()], 'refusal leaves the document byte-identical').toEqual(before.bytes);
    expect(JSON.stringify(world.viewer.currentModelRoot!.toJSON()), 'refusal leaves the live tree identical').toBe(before.tree);
    expect(world.viewer.registry!.getRegisteredAddresses().sort(), 'refusal leaves all addresses identical').toEqual(before.addresses);
    expect(world.store.document.ops, 'refusal leaves the op log identical').toEqual(before.ops);
    expect(world.store.document.redoBranch(), 'refusal leaves redo history identical').toEqual(before.redo);
    expect([world.store.describeUndo(), world.store.describeRedo()], 'refusal leaves history labels identical').toEqual([before.undo, before.redoText]);
    expect(world.sw.stats(), 'refusal leaves all marker bases identical').toEqual(before.stats);
    expect([...world.sw.payloadBytes], 'refusal leaves held payloads identical').toEqual(before.payload);
    expect(await listBlobs(), 'refusal leaves persistent payload keys identical').toEqual(before.blobs);
    expect([...io.bodies].map(([slot, bytes]) => [slot, [...bytes]]), 'refusal leaves stored base/draft bytes identical').toEqual(before.bodies);
    expect([...world.project.files].map(([path, bytes]) => [path, [...bytes]]), 'refusal leaves project bytes identical').toEqual(before.files);
    expect(world.project.writes, 'refusal writes no document').toEqual(before.writes);
    expect(getProblems().filter(p => before.problems.some(old => old.id === p.id)), 'refusal retains existing Problems').toEqual(before.problems);
    audit(world, 'index after refusal'); return result;
  }

  it('integrates all top-level placements recursively in one marker', async () => {
    w = await integrationTrustWorld({ placements: 2 });
    const result = await dispatch(w, r, {}, true); expect(result, diag('all dispatch', result)).toMatchObject({ ok: true });
    expect(w.store.document.ops, diag('single collective marker', w.store.document.ops)).toMatchObject([
      { kind: 'integrateReference', all: true, recursive: true, references: [{ address: '#p' }, { address: '#q' }] },
    ]);
    expect(w.store.document.ops.length, diag('one collective history step', w.store.document.ops)).toBe(1);
    expect(w.store.describeUndo(), 'collective undo label').toBe('Undo: Integrate all references');
    for (const id of ['p', 'q']) expect(w.find(id)?.userData.realvirtual?.IntegratedReference, `archive for ${id}`).toBeDefined();
    audit(w, 'collective index');
  });

  it('keeps tree, index, history, Problems and storage when the second integration fails its trial', async () => {
    w = await integrationTrustWorld({ placements: 2, rejectSecond: true });
    // Settle the world's deferred override report before snapshotting command diagnostics.
    await import('../src/core/engine/rv-override-refused-report');
    await new Promise(resolve => setTimeout(resolve, 0));
    reportProblem({ id: 'existing-problem', code: 'keep', severity: 'info', title: 'Keep me', detail: 'Existing document diagnostic' });
    vi.mocked(core.integrateReferenceNode).mockClear(); vi.mocked(payloads.storePayload).mockClear();
    const beforeProblemIds = new Set(getProblems().map(p => p.id));
    const result = await unchanged(() => dispatch(w!, r, {}, true));
    expect(result, diag('second trial refusal', result)).toMatchObject({ ok: false, details: { code: 'parametric-reference' } });
    const calls = vi.mocked(core.integrateReferenceNode);
    expect(calls.mock.calls.map(([input]) => identityIdOf(input.placement)), 'trial really reached p then q').toEqual(['p', 'q']);
    expect(calls.mock.results.map(result => result.type), 'first integration succeeds on the private trial tree, second throws').toEqual(['return', 'throw']);
    expect(payloads.storePayload, 'failed collective command stores no payload').not.toHaveBeenCalled();
    const added = getProblems().filter(p => !beforeProblemIds.has(p.id));
    expect(added, diag('one refusal Problem', added)).toHaveLength(1);
    expect(added[0], diag('refusal text preserved', result)).toMatchObject({ code: 'parametric-reference', detail: result.ok ? '' : result.reason });
  });

  it('refuses source drift via the existing capture hash check before any marker/cache write', async () => {
    w = await integrationTrustWorld(); const decode = w.viewer.placements.decodeFreshModel.bind(w.viewer.placements);
    vi.spyOn(w.viewer.placements, 'decodeFreshModel').mockImplementation(async (ref, opts) => {
      const tree = await decode(ref, opts); carryByteOrigin(tree, { ...byteOriginOf(tree), digest: 'e'.repeat(64) }); return tree;
    });
    const result = await unchanged(() => dispatch(w!, r));
    expect(result, diag('source changed', result)).toMatchObject({ ok: false, reason: LIBRARY_PART_CHANGED, details: { code: 'integration-source-changed' } });
  });

  it.each(['integration-transient-document', 'integration-foreign-document', 'integration-read-only-document',
    'integration-editor-open', 'integration-variant-active', 'integration-reference-loading', 'integration-reference-missing',
    'integration-disabled-reference', 'integration-logic-gated'] as const)('returns the central A2 code and exact text for %s', async code => {
    w = await integrationTrustWorld({ disabled: code === 'integration-disabled-reference', partBroken: code === 'integration-logic-gated' });
    const node = w.find('p')!; let part: string | undefined;
    if (code === 'integration-transient-document') vi.spyOn(w.store, 'isTransient').mockReturnValue(true);
    if (code === 'integration-foreign-document') vi.spyOn(w.viewer, 'currentModelScope', 'get').mockReturnValue({ providerId: 'library-projects', sourceId: 'other' });
    if (code === 'integration-read-only-document') Object.defineProperty(w.project.backend, 'writable', { configurable: true, value: false });
    if (code === 'integration-editor-open') vi.spyOn(w.store, 'projectionSuspended', 'get').mockReturnValue(true);
    if (code === 'integration-variant-active') setVariantInScene(true);
    if (code === 'integration-reference-loading') { vi.spyOn(w.viewer.placements, 'state', 'get').mockReturnValue('materializing'); part = node.name; }
    if (code === 'integration-reference-missing') { vi.spyOn(w.viewer.placements, 'instanceOf').mockReturnValue(null); part = node.name; }
    if (code === 'integration-disabled-reference') part = node.name;
    if (code === 'integration-logic-gated') part = `${node.name} (${getAssetReference(node)!.assetId})`;
    const result = await dispatch(w, r); refused(result, code, part);
    expect(w.store.document.ops, diag(`no marker for ${code}`, w.store.document.ops)).toEqual([]);
    expect(w.sw.payloadBytes.size, `${code}: no held payload`).toBe(0);
  });

  it('uses the central restricted-view gate for a read-only document', async () => {
    w = await integrationTrustWorld(); const restore = setViewLockPolicy({ readOnlyInspector: true });
    try { refused(await dispatch(w, r), 'integration-read-only-document'); }
    finally { restore(); }
  });

  it('keeps lower-trust parts refused after explicit logic release in version 1', async () => {
    w = await integrationTrustWorld();
    vi.spyOn(w.viewer, 'getSignatureState').mockReturnValue('valid');
    vi.spyOn(w.viewer, 'allowUntrustedLogic', 'get').mockReturnValue(true);
    const node = w.find('p')!;
    refused(await unchanged(() => dispatch(w!, r)), 'integration-trust-lower', `${node.name} (${getAssetReference(node)!.assetId})`);
  });

  it('refuses a replay address absent in this document without guessing from the selection', async () => {
    w = await integrationTrustWorld(); const find = vi.spyOn(w.viewer.registry!, 'findNodeForUser');
    const result = await unchanged(() => dispatch(w!, r, { address: '#other-document-placement', recursive: false }));
    refused(result, 'integration-address-unknown'); expect(find.mock.calls, 'missing macro address never uses paths').toEqual([]);
  });

  it('keeps the refusal code through the recording wrapper when macro preparation fails', async () => {
    w = await integrationTrustWorld();
    const book = macroBookOf(w.store.document); const recorder = new MacroRecorder();
    recorder.start(w.store.document, book, 'Missing target', { id: 'trust-doc', name: 'Trust' });
    try {
      const result = await runCommandStep({ registry: r, recorder, viewer: w.viewer, doc: w.store.document,
        command: 'reference.integrate', args: { address: '#other-document-placement' } });
      expect(result.result, diag('recording refusal', result)).toMatchObject({ ok: false,
        reason: new IntegrationRefusal('integration-address-unknown').message, details: { code: 'integration-address-unknown' } });
      expect(w.store.document.ops, diag('no edit during failed preparation', w.store.document.ops)).toEqual([]);
    } finally { recorder.stop(); }
  });

  it('resolves a path once on a direct UI dispatch with no macro preparation', async () => {
    w = await integrationTrustWorld();
    const path = w.viewer.registry!.getPathForNode(w.find('p')!)!;
    const resolve = vi.spyOn(w.viewer.registry!, 'findNodeForUser');
    const result = await r.execute('reference.integrate', { address: path }, { viewer: w.viewer, origin: 'ui' });
    expect(result, diag('direct UI dispatch', result)).toMatchObject({ ok: true });
    expect(resolve.mock.calls, diag('one direct typed-input resolution', resolve.mock.calls)).toEqual([[path]]);
    audit(w, 'index after direct UI dispatch');
  });

  it('refuses a node that is not a placement', async () => {
    w = await integrationTrustWorld(); const root = w.viewer.currentModelRoot!;
    const address = w.viewer.registry!.getAddressForNode(root)!;
    refused(await dispatch(w, r, { address }), 'integration-not-placement');
  });

  it('refuses an already integrated placement and an empty collective command with distinct codes', async () => {
    w = await integrationTrustWorld(); const integrated = await dispatch(w, r);
    expect(integrated, diag('integration prerequisite', integrated)).toMatchObject({ ok: true });
    refused(await dispatch(w, r), 'integration-already-integrated');
    refused(await dispatch(w, r, {}, true), 'integration-nothing-to-integrate');
  });
});
