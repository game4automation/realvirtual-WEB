// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** node-identity 9/14: socket relation only; compare actual GLB save outputs. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { Group } from 'three';
import { activeTcpRefusal, toolSocketOverrideRefusal } from '../src/core/hmi/rv-robot-tool-socket-rule';
import { socketLeafBytes, socketLeafFixture } from './helpers/socket-leaf-fixture';
import { setAssetOverrides, applyOverrideLayers, OVERRIDE_STRENGTH } from '../src/core/engine/rv-asset-reference';
import { socketToolOwnership } from '../src/core/engine/rv-placement-sockets';
import { toolTcpProvider } from '@rv-private/robotics/rv-robot-tool-tcp-provider';
import { setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { robotToolsViewer } from './helpers/robot-fk-oracle';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { bakeIntoGlb, makeRegistryBakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { writeSettingsIntoModel } from '../src/core/hmi/scene/rv-scene-settings-into-model';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { installGlbFileReader, robotDerivedTcpFixture } from './helpers/robot-derived-tcp-fixture';

const state = vi.hoisted(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
  return { store: null as SceneStore | null };
});
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => state.store }));
// Only the draft storage surface is replaced; explicit saves use the real
// SceneStore + GLB bake + CAS backend from installFakeDocumentProject.
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: async () => null, dropSceneGlbBody: async () => {},
  sceneGlbBodyRevision: async () => null,
  writeSceneGlbBody: async () => ({ revision: 'draft', target: 'opfs' }),
}));
beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
  installGlbFileReader(); setRobotToolTcpProvider(toolTcpProvider);
});
afterEach(() => {
  setActiveEditTarget(null); state.store?.dispose(); state.store = null;
  setRobotToolTcpProvider(null); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetProblemsForTests();
});

type JsonRecord = Record<string, unknown>;
function record(value: unknown): value is JsonRecord { return !!value && typeof value === 'object' && !Array.isArray(value); }

/** Includes nested AssetOverrides bags and variants, not just the first robot. */
function storedTcp(json: unknown): Map<string, unknown> {
  const result = new Map<string, unknown>();
  const walk = (value: unknown, overrides = false): void => {
    if (Array.isArray(value)) { value.forEach(v => walk(v, overrides)); return; }
    if (!record(value)) return;
    if (record(value.RobotIK) && !overrides) result.set(String(value.NodeId), value.RobotIK.TCP ?? null);
    for (const [key, child] of Object.entries(value)) {
      if (overrides && key === 'TCP') throw new Error('Derived TCP stored in AssetOverrides');
      walk(child, overrides || key === 'AssetOverrides');
    }
  };
  walk(json); return result;
}

const jsonOf = (bytes: ArrayBuffer | Uint8Array) => parseGlbChunks(bytes).json;

describe('plan-2439 guard 9.3: active TCP never reaches a stored field', () => {
  it('registered layout.snapAttach -> SceneStore.save/saveAs (planner uses the same bakeIntoGlb entry), plus editor, fast/full and settings serializers', async () => {
    // Socket commands author an override on a placement.
    const f = await robotDerivedTcpFixture(true);
    const project = installFakeDocumentProject();
    try {
      const source = f.files.get('world')!;
      const planner = {
        getPlacedRootById: (id: string) => f.registry.getNodeByAddress(id),
        loadEntryBaked: () => f.placements.resolveBaked(f.toolEntry.ref),
      };
      const viewer = Object.assign(robotToolsViewer(f.loaded, f.host.scene), f.host, {
        currentModelRoot: f.loaded.root, currentModelScope: null,
        getPlugin: (id: string) => id === 'layout-planner' ? planner : undefined,
      });
      const store = state.store = new SceneStore(viewer);
      store.markGlbActive('ownership.glb', 'TCP guard');
      store.adoptProjectedBaseBytes(source);
      setActiveEditTarget(null); // production SceneStore edit adapter
      const commands = new CommandRegistry(); ensurePlannerCommandsRegistered(commands);
      const originalFiles = new Map([...f.files].map(([name, bytes]) => [name, Buffer.from(bytes).toString('base64')]));
      const authored = structuredClone(f.robot.node.userData.realvirtual.RobotIK.TCP);
      // Compare editor output against its own pre-attach output, since it also
      // restores authored names/poses and canonicalises identity on explicit save.
      const editorBaseline = await exportAssetGlb(f.loaded.root, undefined, undefined, undefined, { registry: f.registry });
      expect(f.robot.hasToolTcp()).toBe(false);
      expect(await commands.execute('layout.snapAttach', {
        targetId: 'robot', socketAddress: 'robot#socket', catalogId: 'tool',
        providerId: 'library-projects', sourceId: 'socket-leaf',
      }, { viewer, origin: 'mcp' })).toMatchObject({ ok: true });
      await f.placements.whenMaterialized();
      expect(f.robot.hasToolTcp()).toBe(true);
      expect(f.robot.getTcpNode()).toBe(f.registry.getNodeByAddress('tool-tcp', f.toolOccurrence));

      const ops = [...store.document.ops];
      expect(ops).toHaveLength(1);
      const flatten = (op: RvOp): RvOp[] => op.kind === 'composite' ? op.ops.flatMap(flatten) : [op];
      expect(ops.flatMap(flatten)).toEqual([expect.objectContaining({
        kind: 'setField', componentType: 'AssetOverrides', fieldName: 'byAddress',
        // The tool and robot belong to the same library project; the command
        // correctly leaves the nested reference unqualified in that scope.
        value: { '#socket': { AssetReference: { assetId: 'tool' } } },
      })]);
      const resolver = makeRegistryBakeResolver(f.registry);
      const fast = await bakeIntoGlb(source, materialise(ops), resolver);
      expect(fast.path).toBe('fast');
      const parentPath = f.registry.getPathForNode(f.loaded.root)!;
      const full = await bakeIntoGlb(source, materialise([...ops, {
        id: 'structural-save', ts: 2, schemaV: 1, kind: 'addNode', nodePath: `${parentPath}/Added`, idMap: { node: 'added' },
        spec: { parentPath, name: 'Added', position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: {} },
      }]), resolver);
      expect(full.path).toBe('full');
      const settings = writeSettingsIntoModel(source, materialise(ops).overlay, path => f.registry.getGltfNodeIndex(path));
      const editor = await exportAssetGlb(f.loaded.root, undefined, undefined, undefined, { registry: f.registry });
      // Planner Save uses SceneStore._bakeCurrent -> bakeIntoGlb as well.
      // Inspect backend bytes after both public save entry points.
      expect(await store.save()).toBe('saved');
      const saved = project.files.get('TCP guard.glb')!.slice();
      const copyId = await store.saveAs('TCP guard copy');
      expect(project.documents().find(row => row.id === copyId)?.path).toBe('TCP guard copy.glb');
      const copy = project.files.get('TCP guard copy.glb')!;
      expect(project.files.get('TCP guard.glb')).toEqual(saved);
      expect(project.writes.map(write => write.relPath)).toEqual(['TCP guard.glb', 'TCP guard copy.glb']);
      for (const [name, output, baseline] of [
        ['editor', editor, editorBaseline], ['scene fast', fast.glb, source],
        ['scene full', full.glb, source], ['settings', settings.glb, source],
        ['SceneStore.save', saved, source], ['SceneStore.saveAs', copy, source],
      ] as const) {
        expect(storedTcp(jsonOf(output)), name).toEqual(storedTcp(jsonOf(baseline)));
        // A no-op serializer is not a proof: every output must carry the tool relation.
        expect(JSON.stringify(jsonOf(output)), name).toContain('"assetId":"tool"');
      }
      expect(f.robot.node.userData.realvirtual.RobotIK.TCP).toEqual(authored);
      for (const [name, bytes] of f.files) expect(Buffer.from(bytes).toString('base64'), name).toBe(originalFiles.get(name));
    } finally { state.store?.dispose(); state.store = null; project.restore(); f.dispose(); }
  });

  it('detects both a new authored TCP and TCP keys inside nested override bags', () => {
    const baseline = { realvirtual: { NodeId: 'robot', RobotIK: { TCP: { address: '#own' } } } };
    expect(storedTcp({ realvirtual: { NodeId: 'robot', RobotIK: { TCP: { address: 'socket#tool-tcp' } } } }))
      .not.toEqual(storedTcp(baseline));
    expect(() => storedTcp({ AssetOverrides: { byAddress: { '#socket': {
      AssetOverrides: { byAddress: { '#robot': { RobotIK: { TCP: { address: '#tool' } } } } },
    } } } })).toThrow('Derived TCP stored');
  });
});

/** Guard explicit RobotIK/TCP patches and assignments in every source file.
 * Generic field serializers remain generic; authoring has an exact allowlist. */
function tcpWrites(source: string): string[] {
  const file = ts.createSourceFile('writer.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: string[] = [];
  const name = (node: ts.Node): string | null => ts.isComputedPropertyName(node) ? name(node.expression)
    : ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : null;
  const access = (node: ts.Node): string[] => {
    if (ts.isPropertyAccessExpression(node)) return [...access(node.expression), node.name.text];
    if (ts.isElementAccessExpression(node) && node.argumentExpression) return [...access(node.expression), name(node.argumentExpression) ?? ''];
    return [name(node) ?? ''];
  };
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && name(node.name) === 'RobotIK' && ts.isObjectLiteralExpression(node.initializer)
      && node.initializer.properties.some(p => p.name && name(p.name) === 'TCP')) hits.push(node.getText(file));
    // Include incremental field-bag construction (fields.TCP in rigging),
    // as well as fully qualified userData.realvirtual.RobotIK.TCP writes.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && access(node.left).at(-1) === 'TCP') hits.push(node.getText(file));
    if (ts.isCallExpression(node) && /(?:^|\.)(?:set|write|patch|override)\w*$/i.test(node.expression.getText(file))
      && node.arguments.some(a => name(a) === 'RobotIK')
      && node.arguments.some(a => name(a) === 'TCP')) hits.push(node.getText(file));
    ts.forEachChild(node, visit);
  };
  visit(file); return hits;
}

describe('node-identity 14 source guard: override writers never create a RobotIK/TCP patch', () => {
  it('scans every WEB and Private source, allowing only explicit authoring writers', () => {
    const roots = [resolve(__dirname, '../src'), resolve(__dirname, '../../realvirtual-WebViewer-Private~/src')];
    // Authoring writes the robot's own rig. Exact snippets ensure a new write
    // in an allowed file still fails; runtime/attachment writers have no entry.
    const authoringWriters: Record<string, readonly string[]> = {
      'realvirtual-WebViewer~/src/core/engine/rv-robot-rig.ts': [
        'fields.TCP = { address: `#${tcpId}` }',
        'fields.TCP = tcpPath',
      ],
      // editor.setField is a generic, validated field writer; it currently
      // contains no explicit TCP assignment. Do not exempt the whole file.
      'realvirtual-WebViewer-Private~/src/plugins/asset-editor/editor-commands.ts': [],
    };
    const scanned: string[] = [];
    const walk = (folder: string): void => {
      if (!existsSync(folder)) return;
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const path = resolve(folder, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
          const source = readFileSync(path, 'utf8');
          scanned.push(path);
          const key = relative(resolve(__dirname, '../..'), path).replace(/\\/g, '/');
          expect(tcpWrites(source), path).toEqual(authoringWriters[key] ?? []);
        }
      }
    };
    roots.forEach(walk);
    expect(scanned).toContain(resolve(roots[0], 'plugins/layout-planner/planner-sockets.ts'));
    expect(scanned).toContain(resolve(roots[0], 'core/editor/rv-asset-glb-export.ts'));
    expect(scanned).toContain(resolve(roots[0], 'core/hmi/scene/rv-scene-glb-bake.ts'));
  }, 60_000);

  it.each([
    'const patch = { RobotIK: { TCP: ref } }; setAssetOverrides(root, patch);',
    "const patch = { ['RobotIK']: { TCP } }; setAssetOverrides(root, patch);",
    "const patch = { ['RobotIK']: { ['TCP']: ref } };",
    'node.userData.realvirtual.RobotIK.TCP = ref;',
    'overrides.byAddress[key].RobotIK.TCP = ref;',
    'overrides.byAddress[key]["RobotIK"]["TCP"] = ref;',
    'writeOverride(node, "RobotIK", "TCP", ref);',
  ])('detects a forbidden writer: %s', source => { expect(tcpWrites(source).length).toBeGreaterThan(0); });
});

describe('socket choice provenance (node-identity 14)', () => {
  const inner = { strength: OVERRIDE_STRENGTH.INNER_REFERENCE, depth: 1, context: { occurrence: 'assembly' },
    patch: { AssetReference: { assetId: 'inner' }, AssetSocket: { ActiveTcp: {
      type: 'ComponentReference', componentType: 'ToolTcp', address: 'robot/socket#tip',
    } } } };
  const outer = { strength: OVERRIDE_STRENGTH.OUTER_REFERENCE, depth: 0, context: { occurrence: '' } };
  function load(patch?: typeof inner.patch | Pick<typeof inner.patch, 'AssetReference'>) {
    const node = new Group();
    node.userData.realvirtual = { AssetSocket: {} };
    applyOverrideLayers(node, patch ? [{ ...outer, patch }, inner] : [inner]);
    return socketToolOwnership(node, 'assembly/robot');
  }
  it('the station supplies both fields', () => {
    expect(load({ AssetReference: { assetId: 'outer' }, AssetSocket: { ActiveTcp: {
      ...inner.patch.AssetSocket.ActiveTcp, address: 'assembly/robot/socket#tip',
    } } })).toEqual({ owner: '', selectionOwner: '', foreign: false });
  });
  it.each(['outer', 'inner'])('the outer tool %s does not inherit the inner selection, even with identical ids', assetId => {
    expect(load({ AssetReference: { assetId } })).toEqual({ owner: '', selectionOwner: 'assembly', foreign: true });
    expect(load()).toEqual({ owner: 'assembly', selectionOwner: 'assembly', foreign: false });
  });
});

it('refuses foreign socket clears on the node and in direct and nested patches', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
  const f = await socketLeafFixture({ placed: true, filled: true });
  try {
    const placement = f.registry.getNodeByAddress('robot', '')!;
    const context = { registry: f.registry, node: placement };
    const patch = { byAddress: { '#socket': { AssetSocket: { ActiveTcp: null } } } };
    expect(activeTcpRefusal(null, { registry: f.registry, node: f.socket })).toContain('tool-tcp-selection-foreign');
    expect(toolSocketOverrideRefusal(patch, context)).toContain('tool-tcp-selection-foreign');
    // fix-2 #1 (node-identity 4/14): a null clear is never refused for a missing context;
    // a new choice there still is, and a foreign clear with context stays refused above.
    expect(toolSocketOverrideRefusal({ byAddress: { '#absent': { AssetOverrides: patch } } }, context)).toBeUndefined();
    const choice = { type: 'ComponentReference', componentType: 'ToolTcp', address: 'robot/socket#tool-tcp' };
    expect(toolSocketOverrideRefusal({ byAddress: { '#absent': { AssetOverrides: { byAddress: { '#socket': {
      AssetSocket: { ActiveTcp: choice } } } } } } }, context)).toContain('tool-tcp-context-unavailable');
    // An unchanged stored value is not re-validated, a changed one is.
    expect(toolSocketOverrideRefusal(patch, context, patch)).toBeUndefined();
    expect(toolSocketOverrideRefusal(patch, context, { byAddress: { '#socket': { AssetSocket: { ActiveTcp: choice } } } }))
      .toContain('tool-tcp-selection-foreign');
  } finally { f.dispose(); }
});

it('reverts the tool, choice and both origins on a surviving placed socket', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
  const f = await socketLeafFixture({ placed: true, filled: true });
  try {
    const placement = f.registry.getNodeByAddress('robot', '')!;
    const choice = { type: 'ComponentReference', componentType: 'ToolTcp', address: 'robot/socket#tool-tcp' };
    setAssetOverrides(placement, { byAddress: { '#socket': {
      AssetReference: f.ref('replacement'), AssetSocket: { ActiveTcp: choice },
    } } });
    await f.placements.reconcile(placement);
    expect(f.socket.userData.realvirtual.AssetSocket.ActiveTcp).toEqual(choice);
    expect(socketToolOwnership(f.socket, f.occurrence)).toEqual({ owner: '', selectionOwner: '', foreign: false });
    setAssetOverrides(placement, null);
    await f.placements.reconcile(placement);
    expect(f.socket.userData.realvirtual.AssetReference.assetId).toBe('tool');
    expect(f.socket.userData.realvirtual.AssetSocket.ActiveTcp).toBeUndefined();
    expect(socketToolOwnership(f.socket, f.occurrence)).toEqual({ owner: 'robot', selectionOwner: 'robot', foreign: false });
  } finally { f.dispose(); }
});

it('reloads a reverted assembly selection with identical tip ids in both tools', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
  const { NodeIO } = await import('@gltf-transform/core');
  const io = new NodeIO();
  const choice = (address: string) => ({ type: 'ComponentReference', componentType: 'ToolTcp', address });
  async function bytes(kind: 'robot' | 'tool' | 'replacement') {
    const doc = await io.readBinary(new Uint8Array(await socketLeafBytes(kind, true)));
    const scene = doc.getRoot().listScenes()[0];
    const target = scene.listChildren().find(n => n.getName() !== 'Body')!;
    const rv = target.getExtras().realvirtual as Record<string, unknown>;
    if (kind === 'robot') {
      rv.AssetSocket = { ActiveTcp: choice('socket#tool-tcp') };
      scene.addChild(doc.createNode('Rig').setExtras({ realvirtual: { NodeId: 'rig',
        PLCInputBool: { Name: 'rig', Status: { Value: false } } } }));
    } else {
      target.setName('Snap-ZP-robottcp');
      rv.ToolTcp = { Name: kind + '-tip', Default: false };
      scene.addChild(doc.createNode('Snap-ZP-robottcp').setExtras({ realvirtual: {
        NodeId: 'default-tip', ToolTcp: { Name: kind + '-default', Default: true },
      } }));
    }
    target.setExtras({ realvirtual: rv });
    return (await io.writeBinary(doc)).slice().buffer as ArrayBuffer;
  }
  const files = { robot: await bytes('robot'), tool: await bytes('tool'), replacement: await bytes('replacement') };
  const load = async (data?: ArrayBuffer) => {
    const f = await socketLeafFixture({ placed: true, files, data });
    const rig = f.registry.getNodeByAddress('rig', f.occurrence)!;
    rig.userData.realvirtual.RobotIK = { ToolSocket: { type: 'ComponentReference', componentType: 'AssetSocket', address: '#socket' } };
    const placement = f.registry.getNodeByAddress('robot', '')!;
    const read = () => toolTcpProvider.active(rig, f.registry);
    const save = async (byAddress: Record<string, unknown>) => {
      const op = { id: 'tool-choice', ts: 1, schemaV: 1, kind: 'setField',
        nodePath: f.registry.getPathForNode(placement)!, componentType: 'AssetOverrides',
        fieldName: 'byAddress', value: byAddress, prev: {} } as RvOp;
      const out = await bakeIntoGlb(data ?? f.files.get('world')!, materialise([op]), makeRegistryBakeResolver(f.registry));
      return new Uint8Array(out.glb).slice().buffer as ArrayBuffer;
    };
    return { ...f, placement, read, save };
  };
  const first = await load();
  let station: ArrayBuffer;
  try {
    expect(first.read()).toMatchObject({ name: 'tool-tip', selection: 'socket' });
    const byAddress = { '#socket': { AssetReference: first.ref('replacement'),
      AssetSocket: { ActiveTcp: choice('robot/socket#tool-tcp') } } };
    station = await first.save(byAddress);
    expect(JSON.stringify(jsonOf(station))).toContain('robot/socket#tool-tcp');
    expect(storedTcp(jsonOf(station))).toEqual(storedTcp(jsonOf(first.files.get('world')!)));
  } finally { first.dispose(); }
  const second = await load(station);
  let reverted: ArrayBuffer;
  try {
    expect(second.read()).toMatchObject({ name: 'replacement-tip', selection: 'socket' });
    expect(socketToolOwnership(second.socket, second.occurrence)).toEqual({ owner: '', selectionOwner: '', foreign: false });
    setAssetOverrides(second.placement, { byAddress: { '#socket': { AssetReference: second.ref('replacement') } } });
    await second.placements.reconcile(second.placement);
    expect(second.read()).toMatchObject({ name: 'replacement-default', selectionState: 'foreign' });
    expect(second.read().findings).toContain('tool-tcp-selection-foreign');
    setAssetOverrides(second.placement, null);
    await second.placements.reconcile(second.placement);
    await second.placements.whenMaterialized();
    expect(second.read()).toMatchObject({ name: 'tool-tip', selection: 'socket' });
    reverted = await second.save({});
    expect(JSON.stringify(jsonOf(reverted))).not.toContain('ActiveTcp');
  } finally { second.dispose(); }
  const third = await load(reverted);
  try {
    expect(third.read()).toMatchObject({ name: 'tool-tip', selectionState: 'resolved' });
    expect(third.read().node).toBe(third.registry.getNodeByAddress('tool-tcp', third.toolOccurrence));
    expect(socketToolOwnership(third.socket, third.occurrence)).toEqual({ owner: 'robot', selectionOwner: 'robot', foreign: false });
  } finally { third.dispose(); }
});

it('refuses a nested ActiveTcp patch at the resolved inner socket', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
  const { NodeRegistry } = await import('../src/core/engine/rv-node-registry');
  const { setNodeId } = await import('../src/core/engine/rv-node-id');
  const root = new Group(), assembly = new Group(), rig = new Group(), socket = new Group();
  root.add(assembly); assembly.add(rig); rig.add(socket);
  assembly.userData.realvirtual = { AssetReference: { assetId: 'assembly' } };
  rig.userData.realvirtual = { AssetReference: { assetId: 'rig' } };
  socket.userData.realvirtual = { AssetReference: { assetId: 'tool' }, AssetSocket: {} };
  setNodeId(assembly, 'assembly'); setNodeId(rig, 'rig'); setNodeId(socket, 'socket');
  const registry = new NodeRegistry();
  registry.registerDocument(root);
  registry.registerOccurrence(assembly, 'assembly');
  registry.registerOccurrence(rig, 'assembly/rig');
  try {
    expect(registry.getNodeByAddress('socket', 'assembly/rig')).toBe(socket);
    const patch = { byAddress: { '#socket': { AssetSocket: { ActiveTcp: null } } } };
    expect(toolSocketOverrideRefusal({ byAddress: { '#rig': { AssetOverrides: patch } } },
      { node: assembly, registry })).toContain('tool-tcp-selection-foreign');
  } finally { registry.clear(); }
});
