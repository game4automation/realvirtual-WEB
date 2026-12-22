// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2852 P1b B — WHAT `session.saveGlb` puts into the file (D27, D30/D33).
 *
 * The command runs for real (registry, session-file, the editor's `downloadAssetGlb` and the real authored
 * exporter) over a fixture cell; the downloaded bytes are read back with the GLTF loader:
 *  - the robot is a QUALIFIED library reference (assetId + providerId) with its overrides — not geometry;
 *  - IKPath and IKTarget carry addresses, never a path and never a name;
 *  - the cell's own CAD is embedded;
 *  - the library geometry (the composed robot) is NOT embedded (D33, the online library is never copied).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSessionCommandsRegistered } from '../src/core/hmi/session-command-descriptors';
import { getAssetOverrides, getAssetReference, setAssetOverrides, setAssetReference } from '../src/core/engine/rv-asset-reference';
import { _resetSessionPolicyForTest, setManifestSessionOnly } from '../src/core/rv-session-policy';
import type { RVViewer } from '../src/core/rv-viewer';

const h = vi.hoisted(() => ({ active: { ctx: null as unknown } }));
// Every double keeps the module's other exports: the browser links named imports strictly.
vi.mock('../src/core/editor/active-asset-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/editor/active-asset-store')>(), getActiveAssetContext: () => h.active.ctx,
}));
vi.mock('../src/core/editor/active-document-view', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/editor/active-document-view')>(), resolveActiveDocumentView: () => ({ name: 'Cell' }),
}));
vi.mock('../src/core/hmi/usage-gate', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/usage-gate')>(),
  needsTermsForAction: () => false, requireTermsForAction: async () => true,
}));
vi.mock('../src/core/share/rv-share-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/share/rv-share-store')>(), requireSharedModelExportAllowed: () => undefined,
}));

const mesh = (name: string): Mesh => Object.assign(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()), { name });
const ROBOT = { assetId: 'fanuc-lr-mate-200id', providerId: 'realvirtual-library', sourceId: 'public' };

/** A cell as the editor holds it: own CAD, a robot reference with its composed library content, a path with targets. */
function buildCell(): Group {
  const root = new Group();
  root.name = 'Cell';
  root.add(mesh('CustomerCad'));

  const robot = new Object3D();
  robot.name = 'Robot';
  setAssetReference(robot, { ...ROBOT });
  setAssetOverrides(robot, { byAddress: { '#joint-1': { Drive: { UpperLimit: 150 } } } });
  const composed = new Group();
  composed.name = 'RobotContent';
  composed.add(mesh('RobotLink1'), mesh('RobotLink2'));
  robot.add(composed);
  root.add(robot);

  const target = new Object3D();
  target.name = 'Target1';
  target.userData.realvirtual = { NodeId: 'ik-target-1', IKTarget: { Speed: 100 } };
  root.add(target);

  const path = new Object3D();
  path.name = 'Path1';
  path.userData.realvirtual = {
    NodeId: 'ik-path-1',
    IKPath: { Path: [{ type: 'ComponentReference', address: '#ik-target-1', componentType: 'IKTarget' }] },
  };
  root.add(path);
  return root;
}

let saved: Blob[];
beforeEach(() => {
  saved = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => { saved.push(blob as Blob); return 'blob:cell/1'; });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  _resetSessionPolicyForTest();
  setManifestSessionOnly({ app: { sessionOnly: true } });
});
afterEach(() => { vi.restoreAllMocks(); h.active.ctx = null; _resetSessionPolicyForTest(); });

async function exportCell(): Promise<Object3D> {
  const root = buildCell();
  const viewer = { documentOpenId: 1, currentModelRoot: root, modes: { activeMode: 'editor' }, emit: vi.fn(), registry: null } as unknown as RVViewer;
  h.active.ctx = {
    viewer,
    doc: {
      base: { kind: 'document', id: 'doc_cell', path: 'cell.glb', name: 'Cell' }, isDisposed: false, lockOwner: null,
      document: { isDisposed: false, whenIdle: async () => undefined, runExclusive: async <T>(fn: () => Promise<T>) => fn() },
    },
  };
  const registry = new CommandRegistry();
  ensureSessionCommandsRegistered(registry);
  const result = await registry.execute('session.saveGlb', {}, { origin: 'ui', viewer });
  expect(result).toMatchObject({ ok: true, value: { downloaded: true, fileName: 'Cell.glb' } });
  expect(saved).toHaveLength(1);
  const gltf = await new GLTFLoader().parseAsync(await saved[0].arrayBuffer(), '');
  return gltf.scene;
}

const find = (root: Object3D, name: string): Object3D | null => {
  let found: Object3D | null = null;
  root.traverse(node => { if (!found && node.name === name) found = node; });
  return found;
};
const rv = (node: Object3D): Record<string, any> => (node.userData.realvirtual ?? {}) as Record<string, any>;

describe('the file session.saveGlb hands out', () => {
  it('holds the robot as a qualified library reference with its overrides, not as geometry (D30/D33)', async () => {
    const scene = await exportCell();
    const robot = find(scene, 'Robot')!;
    expect(robot).not.toBeNull();
    expect(getAssetReference(robot)).toMatchObject(ROBOT);
    expect(getAssetReference(robot)!.embedded).toBeUndefined(); // nothing was inlined
    expect(getAssetOverrides(robot)!.byAddress['#joint-1']).toEqual({ Drive: { UpperLimit: 150 } });
    expect(robot.children).toHaveLength(0);
  });

  it('does NOT embed the library geometry', async () => {
    const scene = await exportCell();
    for (const name of ['RobotContent', 'RobotLink1', 'RobotLink2']) expect(find(scene, name), name).toBeNull();
    let meshes = 0;
    scene.traverse(node => { if ((node as Mesh).isMesh) meshes++; });
    expect(meshes).toBe(1); // only the customer's own CAD
  });

  it('embeds the cell\'s own CAD geometry', async () => {
    const scene = await exportCell();
    const cad = find(scene, 'CustomerCad') as Mesh;
    expect(cad?.isMesh).toBe(true);
    expect(cad.geometry.getAttribute('position').count).toBeGreaterThan(0);
  });

  it('writes IKPath and IKTarget with addresses, never a path and never a name', async () => {
    const scene = await exportCell();
    const target = find(scene, 'Target1')!;
    const path = find(scene, 'Path1')!;
    expect(rv(target).IKTarget).toBeDefined();
    const entries = rv(path).IKPath.Path as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(Object.keys(entries[0]).sort()).toEqual(['address', 'componentType', 'type']);
    const address = entries[0].address as string;
    expect(address).toMatch(/^#/);
    expect(address).not.toMatch(/Target1|\//); // neither the node's name nor a path
    expect(rv(target).NodeId).toBe(address.slice(1)); // the address names exactly the target's identity
  });
});
