// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Real-loader/socket-save fixtures with three projects sharing document ids.
 * Only the planner lookup is a facade; bakes, ops, runtime and writer are real. */
import { vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { SnapPointRegistry } from '../../src/core/engine/rv-snap-point-registry';
import { scanAndRegisterSnaps } from '../../src/core/connect/snap-scanner';
import { parseGlbChunks } from '../../src/core/persistence/rv-glb-chunks';
import { RvDocument, type RvApplyOptions } from '../../src/core/ops/rv-document';
import type { RvOp, RvSceneOp } from '../../src/core/ops/rv-unified-ops';
import { applyForward, applyInverse } from '../../src/core/hmi/scene/rv-scene-executors';
import { materialise } from '../../src/core/hmi/scene/rv-scene-edits';
import { bakeIntoGlb, makeRegistryBakeResolver } from '../../src/core/hmi/scene/rv-scene-glb-bake';
import { CommandRegistry } from '../../src/core/hmi/rv-command-registry';
import { ensurePlannerCommandsRegistered } from '../../src/plugins/layout-planner/planner-commands';
import { registerLibrarySourceProvider, type LibrarySource } from '../../src/core/library/library-source-registry';
import type { LibraryCatalogEntry } from '../../src/core/library/library-types';
import { LIBRARY_PROJECTS_PROVIDER_ID, OPEN_PROJECT_PROVIDER_ID } from '../../src/core/library/library-origin';
import { bootRealLoaderViewer, dataUrlOf, toArrayBuffer, type Booted } from './nested-placement-fixture';
import { twoSocketRobots, TOOL_TCP_ID } from './socket-save-fixture';
import { assembleGlb } from './glb-fixture';

export const SOCKET = 'plc-robot-a#nid-socket';
export const LIB_A = { providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: 'socket-A' };
export const LIB_C = { providerId: LIBRARY_PROJECTS_PROVIDER_ID, sourceId: 'socket-C' };

async function toolBytes(marker: string, offset = 0, angle = 0, secondOffset?: number) {
  const tool = new Group(); tool.name = `Tool${marker}`;
  tool.add(new Mesh(new BoxGeometry(.1, .1, .1), new MeshStandardMaterial()));
  const mate = new Object3D(); mate.name = 'Snap-ZP-robotflange';
  setNodeId(mate, 'nid-mate'); mate.position.x = offset; mate.rotation.y = angle;
  tool.add(mate);
  const tcp = new Object3D(); tcp.name = `Snap-ZP-robottcp-${marker}`; setNodeId(tcp, TOOL_TCP_ID); tool.add(tcp);
  if (secondOffset !== undefined) {
    const second = new Object3D(); second.name = 'Snap-ZN-robotflange';
    setNodeId(second, 'nid-second-mate'); second.position.x = secondOffset; tool.add(second);
  }
  return objectToGlb(tool);
}

export async function socketCommandFixture(installStore: (store: unknown) => void, extraEntries: LibraryCatalogEntry[] = []) {
  // Socket-edit suites opt into the development feature explicitly (plan-2527).
  // Preserve an enclosing suite's selector/online gates and restore its exact global on disposal.
  const releasedBefore = Object.getOwnPropertyDescriptor(globalThis, '__RV_RELEASED_GATES__');
  const released = (globalThis as typeof globalThis & { __RV_RELEASED_GATES__?: readonly string[] }).__RV_RELEASED_GATES__ ?? [];
  vi.stubGlobal('__RV_RELEASED_GATES__', [...new Set([...released, 'socket.replace'])]);
  const original = await twoSocketRobots();
  const parsed = parseGlbChunks(original.base);
  const nodes = parsed.json.nodes as Array<{ extras: { realvirtual: { AssetReference: Record<string, string> } } }>;
  const robotUrl = nodes[0].extras.realvirtual.AssetReference.path;
  const robot = await (await fetch(robotUrl)).arrayBuffer();
  for (const node of nodes) node.extras.realvirtual.AssetReference = { assetId: 'robot', ...LIB_A };
  const base = assembleGlb(parsed.json, null);
  const b = await toolBytes('B'), c = await toolBytes('C'), a = await toolBytes('A');
  const translated = await toolBytes('translated', .0002);
  const rotated = await toolBytes('rotated', 0, .02);
  const near = await toolBytes('near', .00005, .005);
  const firstOffset = await toolBytes('first-offset', .0002, 0, 0);
  const firstOrigin = await toolBytes('first-origin', 0, 0, .0002);
  const calls: string[] = [];
  const entry = (id: string, bytes: ArrayBuffer, origin?: typeof LIB_A): LibraryCatalogEntry => ({
    id, documentId: id, name: id, category: 'custom', glbUrl: dataUrlOf(bytes),
    ...(origin ? { libraryOrigin: origin } : {}),
  });
  const toolB = entry('tool', b), toolC = entry('tool', c, LIB_C);
  const projectPart = { ...toolB, id: 'project:Parts/Tool.glb', documentId: 'project-part-tool', localPath: 'Parts/Tool.glb' };
  const entries = [...extraEntries, toolB, projectPart, entry('translated', translated), entry('rotated', rotated), entry('near', near), entry('carrier', robot),
    entry('first-offset', firstOffset), entry('first-origin', firstOrigin)];
  const source = (id: string, rows: LibraryCatalogEntry[]): LibrarySource => ({
    id, label: id, kind: 'project', loaded: true, writable: false, error: null,
    listEntries: () => rows,
    getEntry: assetId => rows.find(row => row.id === assetId || row.documentId === assetId) ?? null,
    async resolveAsset(assetId) {
      calls.push(`${id}:${assetId}`);
      const row = rows.find(row => row.id === assetId || row.documentId === assetId);
      if (!row?.glbUrl) throw new Error(`Missing ${id}:${assetId}`);
      return { url: row.glbUrl };
    },
  });
  const projectSources = [source('socket-B', [...entries, entry('robot', b)])];
  const librarySources = [source(LIB_A.sourceId, [entry('robot', robot, LIB_A), entry('tool', a, LIB_A)]),
    source(LIB_C.sourceId, [toolC, entry('robot', c, LIB_C)])];
  const offProject = registerLibrarySourceProvider({ id: OPEN_PROJECT_PROVIDER_ID,
    listSources: () => projectSources, subscribe: () => () => {} });
  const offLibraries = registerLibrarySourceProvider({ id: LIBRARY_PROJECTS_PROVIDER_ID,
    listSources: () => librarySources, subscribe: () => () => {} });
  let booted: Booted | null = null;
  const viewer = () => booted!.h.viewer;
  const registry = () => viewer().registry!;
  const root = (id = 'plc-robot-a') => registry().getNodeByAddress(id)!;
  // The command takes a combined address; the registry takes (nodeId, occurrence).
  const socket = () => registry().getNodeByAddress('nid-socket', 'plc-robot-a')!;
  const reg = new CommandRegistry(); ensurePlannerCommandsRegistered(reg);
  let doc: RvDocument | null = null;

  async function load(bytes: ArrayBuffer | Uint8Array = base, planner = true) {
    booted?.h.dispose(); booted = await bootRealLoaderViewer();
    await viewer().loadModel('socket-commands.glb', { data: toArrayBuffer(bytes).slice(0) });
    await viewer().whenSceneReady();
    if (planner) {
      const real = viewer().getPlugin.bind(viewer());
      const snaps = new SnapPointRegistry();
      for (const id of ['plc-robot-a', 'plc-robot-b']) scanAndRegisterSnaps(root(id), snaps);
      const facade = {
        getPlacedRootById: (id: string) => registry().getNodeByAddress(id),
        store: { getSnapshot: () => ({ catalogs: new Map([['socket-test', { entries }]]) }) },
        loadEntryBaked: (candidate: LibraryCatalogEntry) => viewer().placements.resolveBaked({
          catalogId: candidate.id, glbUrl: candidate.glbUrl, ...candidate.libraryOrigin,
        }),
      };
      vi.spyOn(viewer(), 'getPlugin').mockImplementation(((id: string) => id === 'layout-planner' ? facade
        : id === 'snap-point' ? { getRegistry: () => snaps } : real(id)) as never);
    }
    expectIndex();
  }
  function expectIndex() {
    const audit = registry().auditIdIndex();
    if (audit.unindexed.length || audit.stale.length || audit.wrong.length) throw new Error(JSON.stringify(audit));
  }
  function history() {
    doc?.dispose();
    doc = new RvDocument({ id: 'socket-commands', name: 'Socket commands', mode: 'scene', executor: {
      applyForward: op => applyForward(op as RvSceneOp, { viewer: viewer() }),
      applyInverse: op => applyInverse(op as RvSceneOp, { viewer: viewer() }),
    } });
    const current = doc;
    // Options pass through like `SceneStore.applyOp` (plan-2596: `onRecorded` proves a socket write was recorded).
    installStore({ document: current, acceptsOps: true, isTransient: () => false,
      applyOp: (op: RvOp, options?: RvApplyOptions) => current.applyOp(op, options),
      withTransaction: <T>(label: string, fn: () => T | Promise<T>) => current.withTransaction(label, fn),
      canUndo: () => current.canUndo(), canRedo: () => current.canRedo(),
      undo: () => current.undo(), redo: () => current.redo(),
    });
    return current;
  }
  async function save(bytes: ArrayBuffer | Uint8Array) {
    const edits = materialise([...doc!.ops]);
    const result = await bakeIntoGlb(toArrayBuffer(bytes).slice(0), edits, makeRegistryBakeResolver(registry(), []), {
      expectedNames: registry().getGltfNodeNames(),
    });
    return result.glb;
  }
  const run = (id: string, args: unknown, origin: 'ui' | 'mcp' = 'ui') => reg.execute(id, args, { origin, viewer: viewer() });
  return { base, toolB, toolC, entries, calls, load, history, save, viewer, registry, root, socket, reg, run, expectIndex,
    dispose() {
      doc?.dispose(); booted?.h.dispose(); offLibraries(); offProject(); installStore(null);
      if (releasedBefore) Object.defineProperty(globalThis, '__RV_RELEASED_GATES__', releasedBefore);
      else Reflect.deleteProperty(globalThis, '__RV_RELEASED_GATES__');
    } };
}

export type SocketCommandFixture = Awaited<ReturnType<typeof socketCommandFixture>>;
