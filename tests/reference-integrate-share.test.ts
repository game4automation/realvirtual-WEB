// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2492 Phase 1 step 2a, F11 — geometry stays shared across SINGLE integrations of
 * the same part. Phase 2 step 2 measured: the second single integration doubled the
 * file (96.7 -> 193.5 MB) because the base already holds the content of the first and the
 * payload is decoded anew. The core therefore hands a new occurrence the BufferGeometry
 * (and, when equal, the material) of an earlier occurrence of the SAME source in the
 * same tree, when the content is equal; the real exporter then writes it once.
 *
 * Runs against the real exporter and loader (browser): the size is what the file says.
 * Contract rules touched: bake-picking 10/13 (nothing reorders a chunk; the tree edited
 * here is the one about to be exported as bytes, never the live scene), node-identity 3/5.
 */
import { describe, it, expect } from 'vitest';
import { Group, Mesh, MeshStandardMaterial, Object3D, SphereGeometry } from 'three';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { identityIdOf, stripSeededNodeIds } from '../src/core/engine/rv-decode-identity';
import { gltfLoader } from '../src/core/engine/rv-glb-parse';
import { setAssetReference, setPlacementMeta } from '../src/core/engine/rv-asset-reference';
import { integratedNodeId as d } from '../src/core/engine/rv-reference-integrate-ids';
import { objectToGlb, sceneMirroringLoad } from '../src/core/import/rv-import-object';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { integrateReferenceNode } from '../src/core/engine/rv-reference-integrate';

const SHA = 'sha-big-part';

/** The authored part. */
function buildBigPart(): Group {
  const root = new Group();
  root.name = 'Big';
  setNodeId(root, 'r');
  const body = new Mesh(new SphereGeometry(1, 128, 96), new MeshStandardMaterial({ color: 0x336699, roughness: 0.4 }));
  body.name = 'Body';
  setNodeId(body, 'n1');
  const lid = new Mesh(new SphereGeometry(0.5, 64, 48), new MeshStandardMaterial({ color: 0x336699, roughness: 0.4 }));
  lid.name = 'Lid';
  lid.position.set(0, 1, 0);
  setNodeId(lid, 'n2');
  root.add(body, lid);
  return root;
}

function placementNode(name: string, id: string, x: number): Object3D {
  const p = new Object3D();
  p.name = name;
  p.position.set(x, 0, 0);
  setNodeId(p, id);
  setAssetReference(p, { assetId: 'cat:big', path: 'big.glb' });
  setPlacementMeta(p, {});
  return p;
}

/** A part whose geometry dominates the file, DECODED from bytes like the cache does: a new decode every call (equal content, other objects). */
let partBytes: ArrayBuffer | null = null;
async function bigPart(): Promise<Object3D> {
  partBytes ??= await objectToGlb(sceneMirroringLoad(buildBigPart()));
  const scene = await parse(partBytes);
  setNodeId(scene, 'r');
  return scene;
}

async function exportLikeBake(tree: Object3D): Promise<ArrayBuffer> {
  stripSeededNodeIds(tree);
  return objectToGlb(sceneMirroringLoad(tree));
}

async function parse(bytes: ArrayBuffer): Promise<Object3D> {
  const gltf = await gltfLoader.parseAsync(bytes.slice(0), '');
  return gltf.scene as unknown as Object3D;
}

function counts(bytes: ArrayBuffer): { meshes: number; accessors: number; materials: number; nodes: number } {
  const json = parseGlbChunks(bytes).json as Record<string, unknown[] | undefined>;
  return {
    meshes: json.meshes?.length ?? 0, accessors: json.accessors?.length ?? 0,
    materials: json.materials?.length ?? 0, nodes: json.nodes?.length ?? 0,
  };
}

function find(root: Object3D, id: string): Object3D {
  let hit: Object3D | null = null;
  root.traverse((n) => { if (!hit && identityIdOf(n) === id) hit = n; });
  if (!hit) throw new Error(`no node ${id}`);
  return hit;
}

/** The layout with two placements, integrated one after the other, each time through real bytes. */
async function firstIntegration(): Promise<{ bytes: ArrayBuffer }> {
  const doc = new Group();
  doc.name = 'Layout';
  doc.add(placementNode('Cell_A', 'plc-a', 10), placementNode('Cell_B', 'plc-b', 20));
  const tree = await parse(await exportLikeBake(doc));
  integrateReferenceNode({
    root: tree, placement: find(tree, 'plc-a'), payload: await bigPart(), sourceSha256: SHA, payloadSha256: '',
    integratedAt: '2026-11-19T10:00:00.000Z', recursive: false,
  });
  return { bytes: await exportLikeBake(tree) };
}

describe('F11: a second single integration of the same part shares its geometry', () => {
  it('file stays below 1.2 x the first, no geometry entry is added', async () => {
    const { bytes: first } = await firstIntegration();
    const tree = await parse(first);
    const result = integrateReferenceNode({
      root: tree, placement: find(tree, 'plc-b'), payload: await bigPart(), sourceSha256: SHA, payloadSha256: '',
      integratedAt: '2026-11-19T10:05:00.000Z', recursive: false,
    });
    expect(result.sharedGeometries).toBe(2);
    const second = await exportLikeBake(tree);
    const a = counts(first);
    const b = counts(second);
    console.info(`[F11] first=${first.byteLength} B, second=${second.byteLength} B, ratio=${(second.byteLength / first.byteLength).toFixed(3)}`);
    expect(first.byteLength).toBeGreaterThan(200_000); // the part dominates, the check means something
    expect(second.byteLength).toBeLessThan(first.byteLength * 1.2);
    expect(b.meshes).toBe(a.meshes);
    expect(b.accessors).toBe(a.accessors);
    expect(b.materials).toBe(a.materials);
    expect(b.nodes).toBeGreaterThan(a.nodes); // the second occurrence is there
  });

  it('control: when the geometry of the first occurrence was changed since, nothing is shared', async () => {
    const { bytes: first } = await firstIntegration();
    const tree = await parse(first);
    const edited = find(tree, d('plc-a', 'n1')) as Mesh;
    const position = edited.geometry.getAttribute('position');
    position.setX(0, position.getX(0) + 0.1);
    position.needsUpdate = true;
    const result = integrateReferenceNode({
      root: tree, placement: find(tree, 'plc-b'), payload: await bigPart(), sourceSha256: SHA, payloadSha256: '',
      integratedAt: '2026-11-19T10:05:00.000Z', recursive: false,
    });
    // the lid is unchanged and is shared, the changed body is not
    expect(result.sharedGeometries).toBe(1);
    const second = await exportLikeBake(tree);
    const a = counts(first);
    const b = counts(second);
    expect(b.meshes).toBe(a.meshes + 1);
    expect(b.accessors).toBeGreaterThan(a.accessors);
    expect(second.byteLength).toBeGreaterThan(first.byteLength * 1.5);
  });

  it('a different source is never shared with', async () => {
    const { bytes: first } = await firstIntegration();
    const tree = await parse(first);
    const result = integrateReferenceNode({
      root: tree, placement: find(tree, 'plc-b'), payload: await bigPart(), sourceSha256: 'another-source', payloadSha256: '',
      integratedAt: '2026-11-19T10:05:00.000Z', recursive: false,
    });
    expect(result.sharedGeometries).toBe(0);
  });
});

describe('a hidden placement stays hidden through export and re-parse', () => {
  it('rv.Hidden is in the file on the integrated root', async () => {
    const doc = new Group();
    doc.name = 'Layout';
    const p = placementNode('Cell_A', 'plc-a', 10);
    setPlacementMeta(p, { visible: false });
    doc.add(p);
    const tree = await parse(await exportLikeBake(doc));
    integrateReferenceNode({
      root: tree, placement: find(tree, 'plc-a'), payload: await bigPart(), sourceSha256: SHA, payloadSha256: '',
      integratedAt: '2026-11-19T10:00:00.000Z', recursive: false,
    });
    const again = await parse(await exportLikeBake(tree));
    const rv = find(again, 'plc-a').userData.realvirtual as Record<string, unknown>;
    expect(rv.Hidden).toBe(true);
    expect(rv.AssetReference).toBeUndefined();
  });
});

describe('the scene-save bake writes the archive (the real insert step)', () => {
  const op = (placements: string[], at: string) => ({
    id: `op_${at}`, ts: 1, schemaV: 1 as const, kind: 'integrateReference' as const,
    references: placements.map((id) => ({ address: `#${id}`, payloadSha256: '', sourceSha256: SHA })),
    recursive: false, integratedAt: at,
  });
  const stubResolver = { locate: () => null };

  async function bake(bytes: ArrayBuffer, placements: string[], at: string): Promise<ArrayBuffer> {
    const [{ bakeIntoGlb }, { materialise }] = await Promise.all([
      import('../src/core/hmi/scene/rv-scene-glb-bake'), import('../src/core/hmi/scene/rv-scene-edits'),
    ]);
    const result = await bakeIntoGlb(bytes, materialise([op(placements, at)]), stubResolver, {
      integratePayload: async () => bigPart(),
    });
    expect(result.path).toBe('full');
    return result.glb.buffer.slice(result.glb.byteOffset, result.glb.byteOffset + result.glb.byteLength) as ArrayBuffer;
  }

  const sourcesOf = (bytes: ArrayBuffer): Record<string, string> | undefined => {
    const json = parseGlbChunks(bytes).json as { scenes?: Array<{ extras?: { realvirtual?: { IntegratedSources?: Record<string, string> } } }> };
    return json.scenes?.[0]?.extras?.realvirtual?.IntegratedSources;
  };

  it('one marker for two placements: IntegratedSources has the source once; a later bake keeps it', async () => {
    const doc = new Group();
    doc.name = 'Layout';
    doc.add(placementNode('Cell_A', 'plc-a', 10), placementNode('Cell_B', 'plc-b', 20), placementNode('Cell_C', 'plc-c', 30));
    const base = await objectToGlb(sceneMirroringLoad(doc));
    const one = await bake(base, ['plc-a', 'plc-b'], '2026-11-19T10:00:00.000Z');
    expect(Object.keys(sourcesOf(one) ?? {})).toEqual([SHA]);
    const archived = parseGlbChunks(one).json as { nodes: Array<{ extras?: { realvirtual?: Record<string, unknown> } }> };
    const withArchive = archived.nodes.filter((n) => n.extras?.realvirtual?.IntegratedReference);
    expect(withArchive.length).toBe(2);
    expect(archived.nodes.filter((n) => n.extras?.realvirtual?.AssetReference).length).toBe(1); // Cell_C stays a reference

    // the single integration of the third on the result: the list is still there, still once
    const two = await bake(one, ['plc-c'], '2026-11-19T10:05:00.000Z');
    expect(sourcesOf(two)).toEqual(sourcesOf(one));
    expect(two.byteLength).toBeLessThan(one.byteLength * 1.2);
  });
});
