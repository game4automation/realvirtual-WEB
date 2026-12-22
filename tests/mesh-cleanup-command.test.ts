// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * `editor.cleanupMeshes` (Quick Edit ▸ Mesh ▸ Clean Up): the GLB round trip of a
 * multi-material geometry (groups + materialIndex survive objectToGlb →
 * geometryFromGlb), the op (a `replaceNodeGeometry` per geometry, ONE undo
 * step), undo, the skip reasons, the fallbacks (selection → whole asset) and the
 * command descriptor with resolved args for macro replay.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BufferAttribute, BufferGeometry, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, Object3D, Scene } from 'three';
import type { Material } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { geometryFromGlb } from '../src/core/editor/rv-asset-executors';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { McpEditorTools, editorCleanupMeshesImpl } from '../src/plugins/mcp-bridge/rv-mcp-editor-tools';
import { EDITOR_CLEANUP_MESHES_COMMAND } from '../src/core/hmi/mesh-cleanup-command-descriptors';
import { MESH_CLEANUP_GROUP_ORDER } from '../src/core/editor/rv-mesh-cleanup-apply';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { clearCadGlbCache } from '../src/core/import/rv-cad-glb-cache';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';

type V3 = [number, number, number];
const A: V3 = [0, 0, 0], B: V3 = [1, 0, 0], C: V3 = [0, 1, 0], D: V3 = [1, 1, 0], E: V3 = [2, 0, 0], F: V3 = [2, 1, 0];

/** Soup geometry (one vertex per corner, normals + uvs), groups as [triangleCount, materialIndex]. */
function soup(tris: V3[][], groups?: Array<[number, number]>): BufferGeometry {
  const pos: number[] = [], nrm: number[] = [], uv: number[] = [];
  let k = 0;
  for (const t of tris) for (const p of t) { pos.push(...p); nrm.push(0, 0, 1); uv.push(k * 0.01, k * 0.02); k++; }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(nrm), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array(uv), 2));
  g.setIndex(Array.from({ length: k }, (_, i) => i));
  if (groups) { let s = 0; for (const [n, m] of groups) { g.addGroup(s * 3, n * 3, m); s += n; } }
  return g;
}

const tris = (g: BufferGeometry): number => (g.index ? g.index.count : g.getAttribute('position').count) / 3;

/** Corner positions of the triangles of one group, as strings. */
function groupTriangles(g: BufferGeometry, gi: number): string[] {
  const p = g.getAttribute('position'), idx = g.index!;
  const { start, count } = g.groups[gi];
  const out: string[] = [];
  for (let k = start; k < start + count; k += 3) {
    out.push([0, 1, 2].map((j) => { const i = idx.getX(k + j); return `${p.getX(i)},${p.getY(i)},${p.getZ(i)}`; }).join('|'));
  }
  return out;
}

describe('multi-material GLB round trip (objectToGlb → geometryFromGlb)', () => {
  it('groups and their materialIndex survive when the temp mesh carries a material array', async () => {
    const g = soup([[A, B, C], [B, D, C], [B, E, D], [E, F, D], [A, B, C]], [[2, 0], [2, 1], [1, 2]]);
    const mats: Material[] = [new MeshBasicMaterial(), new MeshBasicMaterial(), new MeshBasicMaterial()];
    const bytes = await objectToGlb(new Mesh(g, mats));
    const back = await geometryFromGlb(bytes);
    expect(back.groups.map((x) => [x.count, x.materialIndex])).toEqual([[6, 0], [6, 1], [3, 2]]);
    for (let gi = 0; gi < 3; gi++) expect(groupTriangles(back, gi)).toEqual(groupTriangles(g, gi));
    for (const m of mats) m.dispose();
  });

  it('a single material drops the groups (why single-material users are cleaned without groups)', async () => {
    const g = soup([[A, B, C], [B, D, C]], [[1, 0], [1, 1]]);
    const back = await geometryFromGlb(await objectToGlb(new Mesh(g, new MeshBasicMaterial())));
    expect(back.groups.length).toBe(0);
    expect(tris(back)).toBe(2);
  });

  it('groups out of materialIndex order come back renumbered by position (why the apply skips them)', async () => {
    const g = soup([[A, B, C], [B, D, C]], [[1, 1], [1, 0]]);
    const back = await geometryFromGlb(await objectToGlb(new Mesh(g, [new MeshBasicMaterial(), new MeshBasicMaterial()])));
    expect(back.groups.map((x) => x.materialIndex)).toEqual([0, 1]); // the authored [1, 0] is lost
  });
});

interface Env {
  viewer: RVViewer; doc: AssetDocument; tools: McpEditorTools; root: Group;
  body: Mesh; plate: Mesh; twinA: Mesh; twinB: Mesh; clean: Mesh; swapped: Mesh; selection: string[];
}

function makeEnv(): Env {
  const scene = new Scene();
  const root = new Group(); root.name = 'Asset';
  scene.add(root);
  const grey = new MeshStandardMaterial({ color: 0x888888 });
  const green = new MeshStandardMaterial({ color: 0x00ff00 });
  // Body: grey body (3 tris incl. the hole wall A,B,C) + green highlight (A,B,C again).
  const body = new Mesh(soup([[A, B, C], [B, D, C], [B, E, D], [A, B, C]], [[3, 0], [1, 1]]), [grey, green]);
  body.name = 'Body'; root.add(body);
  const plate = new Mesh(soup([[A, B, C], [B, D, C], [C, A, B]]), grey); plate.name = 'Plate'; root.add(plate);
  const shared = soup([[A, B, C], [A, B, C], [E, F, D]]);
  const twinA = new Mesh(shared, grey); twinA.name = 'TwinA'; root.add(twinA);
  const twinB = new Mesh(shared, grey); twinB.name = 'TwinB'; root.add(twinB);
  const clean = new Mesh(soup([[A, B, C], [B, D, C]]), grey); clean.name = 'Clean'; root.add(clean);
  const swapped = new Mesh(soup([[A, B, C], [B, D, C], [A, B, C]], [[1, 1], [2, 0]]), [grey, green]);
  swapped.name = 'Swapped'; root.add(swapped);
  const registry = new NodeRegistry();
  root.traverse((n: Object3D) => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  root.updateMatrixWorld(true);
  const selection: string[] = [];
  const viewer = {
    scene, registry, signalStore: null, transportManager: null,
    get currentModelRoot() { return root; },
    modes: { activeMode: 'editor', has: () => true, setMode() {}, list: () => [{ id: 'editor' }], subscribe: () => () => {} },
    selectionManager: { select() {}, selectPaths() {}, clear() {}, getSnapshot: () => ({ selectedPaths: selection }) },
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on() { return () => {}; },
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {},
    // A running mesh-BVH worker build detaches the geometry buffers; the command waits for it.
    whenBvhIdle: async () => { bvhIdleCalls++; },
  } as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer);
  setActiveAssetContext({ viewer, doc });
  return { viewer, doc, tools: new McpEditorTools(() => viewer), root, body, plate, twinA, twinB, clean, swapped, selection };
}

let env: Env;
let bvhIdleCalls = 0;
beforeEach(async () => { await __clearDraftStoresForTests(); await clearCadGlbCache(); bvhIdleCalls = 0; env = makeEnv(); });
afterEach(() => { setActiveAssetContext(null); env.doc.dispose(); });

const run = async (paths: string): Promise<Record<string, unknown>> =>
  JSON.parse(await env.tools.cleanupMeshesForPaths(paths)) as Record<string, unknown>;

describe('editor.cleanupMeshes — the op', () => {
  it('cleans every mesh under the asset in ONE undo step; materials and groups stay mapped; undo restores', async () => {
    const bodyMaterial = env.body.material;
    const before = { body: env.body.geometry, plate: env.plate.geometry, twin: env.twinA.geometry, clean: env.clean.geometry };
    const r = await run('Asset');
    expect(r['error']).toBeUndefined();
    expect(r['ok']).toBe(true);
    expect(bvhIdleCalls).toBe(1); // waited for running BVH builds before reading the buffers
    expect(r['meshesChanged']).toBe(4); // Body, Plate, TwinA, TwinB
    expect(r['trianglesRemoved']).toBe(3); // Body 1 (cross), Plate 1, shared twin geometry 1
    expect(r['crossMaterial']).toBe(1);
    expect(r['sameMaterial']).toBe(2);
    expect(r['meshesUnchanged']).toBe(1); // Clean
    expect((r['skipped'] as Array<{ path: string; reason: string }>)).toEqual([{ path: 'Asset/Swapped', reason: MESH_CLEANUP_GROUP_ORDER }]);
    expect(env.doc.ops.length).toBe(1);

    // Body: the node keeps its own material array, the groups keep their materialIndex,
    // the green highlight keeps A,B,C and the grey body lost its copy.
    expect(env.body.material).toBe(bodyMaterial);
    const g = env.body.geometry as BufferGeometry;
    expect(g).not.toBe(before.body);
    expect(g.groups.map((x) => [x.count / 3, x.materialIndex])).toEqual([[2, 0], [1, 1]]);
    expect(groupTriangles(g, 1)).toEqual(['0,0,0|1,0,0|0,1,0']);
    expect(groupTriangles(g, 0)).not.toContain('0,0,0|1,0,0|0,1,0');
    expect(tris(env.plate.geometry)).toBe(2);
    // shared geometry stays shared
    expect(env.twinA.geometry).toBe(env.twinB.geometry);
    expect(tris(env.twinA.geometry)).toBe(2);
    expect(env.clean.geometry).toBe(before.clean);
    expect(tris(env.swapped.geometry)).toBe(3);

    await env.doc.undo();
    await env.doc.whenIdle();
    expect(tris(env.body.geometry)).toBe(4);
    expect(tris(env.plate.geometry)).toBe(3);
    expect(tris(env.twinA.geometry)).toBe(3);
    expect(env.twinA.geometry).toBe(env.twinB.geometry);
  });

  it('a second run finds nothing: ok, no op, no next hint', async () => {
    await run('Asset/Plate');
    const ops = env.doc.ops.length;
    const second = await run('Asset/Plate');
    expect(second['ok']).toBe(true);
    expect(second['trianglesRemoved']).toBe(0);
    expect(second['meshesUnchanged']).toBe(1);
    expect(second['next']).toBeUndefined();
    expect(env.doc.ops.length).toBe(ops);
  });

  it('falls back to the selection, then to the whole asset', async () => {
    env.selection.push('Asset/Plate');
    const sel = await run('');
    expect(sel['paths']).toEqual(['Asset/Plate']);
    expect(sel['meshesChanged']).toBe(1);
    env.selection.length = 0;
    const all = await run('');
    expect(all['paths']).toEqual(['Asset']);
    expect(all['meshesChanged']).toBe(3); // Body + the twins (Plate is clean now)
  });

  it('reports a missing node; ok:false when no mesh could be examined', async () => {
    const r = await run('Asset/Nope\nAsset/Swapped');
    expect(r['ok']).toBe(false);
    expect((r['skipped'] as Array<{ path: string }>).map((s) => s.path)).toEqual(['Asset/Nope', 'Asset/Swapped']);
  });
});

describe('editor.cleanupMeshes — the command', () => {
  it('is registered eagerly as a macro command without an MCP tool of its own', () => {
    const d = commandRegistry.get(EDITOR_CLEANUP_MESHES_COMMAND);
    expect(d).toBeDefined();
    expect(d!.macro).toBe(true);
    expect(d!.readOnly).toBe(false);
    expect(d!.mcp).toBeUndefined();
    expect(d!.argsSchema).toEqual({ paths: 'string' });
  });

  it('the lazy implementation is the bridge body', async () => {
    const d = commandRegistry.get(EDITOR_CLEANUP_MESHES_COMMAND)!;
    expect(await d.impl()).toBe(editorCleanupMeshesImpl);
  });

  it('resolveArgs spells out the fallbacks: paths → selection → asset root (macro replay)', () => {
    const impl = editorCleanupMeshesImpl as unknown as { resolveArgs: (ctx: unknown, a: unknown) => Record<string, unknown> };
    expect(impl.resolveArgs({ viewer: env.viewer, selection: ['A/B', 'A/C'] }, {})).toEqual({ paths: 'A/B\nA/C' });
    expect(impl.resolveArgs({ viewer: env.viewer, selection: ['A/B'] }, { paths: 'X' })).toEqual({ paths: 'X' });
    expect(impl.resolveArgs({ viewer: env.viewer, selection: [] }, { paths: '' })).toEqual({ paths: 'Asset' });
    expect(impl.resolveArgs({ viewer: env.viewer, selection: [] }, { paths: '["A/LINK,PLATE"]' }).paths).toBe('["A/LINK,PLATE"]');
  });

  it('enabled needs an open editor document', () => {
    const impl = editorCleanupMeshesImpl as unknown as { enabled: (ctx: unknown, a: unknown) => unknown };
    expect(impl.enabled({ viewer: env.viewer, selection: [] }, {})).toBe(true);
    setActiveAssetContext(null);
    expect(impl.enabled({ viewer: env.viewer, selection: [] }, {})).not.toBe(true);
  });

  it('runs through the registry (with the call-context selection)', async () => {
    env.selection.push('Asset/Plate');
    const res = await commandRegistry.execute<Record<string, unknown>>(EDITOR_CLEANUP_MESHES_COMMAND, { paths: '' }, { origin: 'ui', viewer: env.viewer });
    expect(res.ok).toBe(true);
    expect(res.ok && res.value['meshesChanged']).toBe(1);
    expect(tris(env.plate.geometry)).toBe(2);
  });
});
