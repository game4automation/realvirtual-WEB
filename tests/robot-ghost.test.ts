// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BatchedMesh, BoxGeometry, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, PerspectiveCamera, Quaternion, Scene, ShaderLib, SkinnedMesh, Vector3 } from 'three';
import type { WebGLRenderer } from 'three';
import { RVRobotGhost, ROBOT_GHOST_REACHABLE_COLOR, ROBOT_GHOST_REPLAY_COLOR, ROBOT_GHOST_OPACITY, ROBOT_GHOST_RIM_STRENGTH } from '../src/core/engine/rv-robot-ghost';
import { RVDrive } from '../src/core/engine/rv-drive';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { chainFromAxisDrives } from '../src/core/engine/rv-robot-chain';
import { chainFk } from '../src/core/engine/rv-robot-fk';
import { externalAxisHooks, setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import type { ExternalAxisHooks } from '../src/core/engine/rv-external-axis-types';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { disableOverlayLayers, setOverlayLayersOnly } from '../src/core/engine/rv-group-registry';
import { NO_AO_LAYER } from '../src/core/engine/rv-constants';
import { isPickableMesh } from '../src/core/engine/rv-pick-utils';
import { RaycastManager } from '../src/core/engine/rv-raycast-manager';
import type { RVHighlightManager } from '../src/core/engine/rv-highlight-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { classifyRoles } from '../src/core/engine/rv-bake-pipeline';
import { bakeTree } from './fixtures/bake-fixture';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { registerRobotToolChangePort, readToolWorldMatrix } from '../src/core/engine/rv-robot-tool-change-port';
import { setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { uberBakeGeometry } from './fixtures/bake-fixture';

const disposers: Array<() => void> = [];
afterEach(() => { disposers.splice(0).reverse().forEach(fn => fn()); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const ANGLES = [35, -20, 50, 10, -15, 25];
function fixture(scara = false, bake?: { readonly revision: number }) {
  const scene = new Scene(), carrier = new Group(), root = new Group(), railNode = new Group();
  scene.add(carrier); carrier.add(railNode); railNode.add(root); root.name = 'Robot';
  carrier.position.set(.3, .4, -.2); carrier.rotation.y = .3;
  carrier.scale.set(2, 1.5, .75);
  railNode.rotation.z = .4;
  const rail = new RVDrive(railNode); rail.Direction = DriveDirection.LinearX; rail.Offset = 70;
  scene.updateMatrixWorld(true); rail.initDrive(); rail.currentPosition = 120; rail.applyToNode();
  const drives: RVDrive[] = [];
  let parent = root;
  for (let i = 0; i < (scara ? 4 : 6); i++) {
    const intermediate = new Group(); intermediate.position.x = .02; parent.add(intermediate);
    const node = new Group(); node.name = `A${i + 1}`; node.position.y = .18; intermediate.add(node);
    node.userData = { realvirtual: { NodeId: `joint-${i}`, Drive: {} }, _rvBakeChunk: true };
    const mesh = new Mesh(new BoxGeometry(.08, .12, .08), new MeshBasicMaterial()); mesh.name = `Link${i}`;
    node.add(mesh); disposers.push(() => { mesh.geometry.dispose(); (mesh.material as MeshBasicMaterial).dispose(); });
    const drive = new RVDrive(node);
    drive.Direction = scara ? (i === 2 ? DriveDirection.LinearY : DriveDirection.RotationY)
      : i % 2 ? DriveDirection.RotationZ : DriveDirection.RotationY;
    drive.Offset = i * 2; drive.initDrive(); drives.push(drive); parent = node;
  }
  const tcp = new Group(); tcp.name = 'TCP'; tcp.position.set(.04, .1, -.02); parent.add(tcp);
  scene.updateMatrixWorld(true);
  const chain = chainFromAxisDrives(root, drives, tcp)!;
  const robot = { node: root, getAxisDrives: () => drives, getJointChain: () => chain,
    getTcpNode: () => tcp, getKinematicParentOf: () => (node: Group) => node.parent } as unknown as RVRobotIK;
  const previous = externalAxisHooks();
  setExternalAxisHooks({ linkOf: (r: RVRobotIK) => r === robot ? { robot, drive: rail, unusable: null } : null } as ExternalAxisHooks);
  disposers.push(() => setExternalAxisHooks(previous));
  const ghost = new RVRobotGhost(scene, bake, new NodeRegistry()); disposers.push(() => ghost.dispose());
  const angles = scara ? [25, -15, 80, 30] : ANGLES;
  return { scene, carrier, root, rail, drives, tcp, chain, robot, ghost, angles };
}
function closeMatrix(a: Matrix4, b: Matrix4) {
  for (let i = 0; i < 16; i++) expect(a.elements[i], `matrix element ${i}`).toBeCloseTo(b.elements[i], 7);
}
function state(drives: RVDrive[]) {
  return drives.map(d => ({ currentPosition: d.currentPosition, targetPosition: d.targetPosition,
    positionOverwrite: d.positionOverwrite, isRunning: d.isRunning }));
}

describe('whole-arm FK ghost', () => {
  it.each([false, true])('reads hidden merged segments from the live placement (identity=%s)', async identity => {
    const f = fixture(), bake = new BakeRegistry(), last = f.drives.at(-1)!.node;
    const first = f.root.getObjectByName('Link5') as Mesh;
    uberBakeGeometry(first.geometry);
    for (const name of ['HiddenPart', 'VisiblePart']) {
      const mesh = new Mesh(uberBakeGeometry(new BoxGeometry(.1, .1, .1)), first.material);
      mesh.name = name; last.add(mesh);
      disposers.push(() => mesh.geometry.dispose());
    }
    f.drives.forEach(d => { delete d.node.userData._rvBakeChunk; });
    const baked = await bakeTree(f.root, { destructive: true, survives: () => true });
    f.root.removeFromParent();
    const instance = identity ? bake.instantiateTemplate(baked) : bake.instantiate(baked, new Group());
    f.rail.node.add(instance.root);
    const drives = f.drives.map(d => {
      const drive = new RVDrive(instance.root.getObjectByName(d.node.name)!);
      drive.Direction = d.Direction; drive.Offset = d.Offset; drive.initDrive(); return drive;
    });
    const tcp = instance.root.getObjectByName('TCP')!;
    const robot = { node: instance.root, getAxisDrives: () => drives,
      getJointChain: () => chain } as unknown as RVRobotIK;
    const chain = chainFromAxisDrives(instance.root, drives, tcp)!;
    const ghost = new RVRobotGhost(f.scene, bake);
    disposers.push(() => { ghost.dispose(); bake.release(instance); baked.dispose(); });
    const hidden = instance.root.getObjectByName('HiddenPart')!;
    const visible = instance.root.getObjectByName('VisiblePart')!;
    const chunk = baked.chunks.find(c => c.owner.name === 'A6')!;
    expect(chunk.pick.segmentCount).toBe(3);
    const mesh = instance.chunks.find(m => instance.chunkOf.get(m) === chunk)!;
    const immutable = () => ({ index: Array.from(chunk.geometry.index!.array),
      attributes: Object.fromEntries(Object.entries(chunk.geometry.attributes).map(([k, a]) => [k, Array.from(a.array)])),
      pick: Object.fromEntries(Object.entries(chunk.pick).filter(([, v]) => ArrayBuffer.isView(v))
        .map(([k, v]) => [k, Array.from(v as Uint32Array)])),
      rows: Array.from(baked.nodeTable.rowStart), drawRange: { ...chunk.geometry.drawRange },
      revision: bake.revision, layer: mesh.layers.mask });
    const before = immutable();
    const ranges = () => {
      const out: { start: number; count: number }[] = [];
      ghost.root.traverseVisible(n => {
        if (!(n instanceof Mesh) || n.geometry.index !== chunk.geometry.index) return;
        expect(n.geometry).not.toBe(chunk.geometry);
        for (const [name, attr] of Object.entries(chunk.geometry.attributes)) expect(n.geometry.getAttribute(name)).toBe(attr);
        expect(isPickableMesh(n)).toBe(false);
        out.push({ ...n.geometry.drawRange });
      });
      return out;
    };
    hidden.visible = false;
    expect(ghost.show(robot, f.angles)).toBe(true);
    const start = chunk.pick.segIndexStart, count = chunk.pick.segIndexCount;
    expect(ranges()).toEqual([{ start: start[0], count: count[0] }, { start: start[2], count: count[2] }]);
    const wrappers: Mesh[] = [];
    ghost.root.traverse(n => { if (n instanceof Mesh && n.geometry.index === chunk.geometry.index) wrappers.push(n); });
    const writes = wrappers.map(n => vi.spyOn(n.geometry, 'setDrawRange'));
    const spheres = wrappers.map(n => n.geometry.boundingSphere);
    ghost.update(); ghost.update();
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    expect(wrappers.map(n => n.geometry.boundingSphere)).toEqual(spheres);
    hidden.visible = true; visible.visible = false; ghost.update();
    expect(ranges()).toEqual([{ start: start[0], count: count[0] + count[1] }]);
    expect(writes[0]).toHaveBeenCalledTimes(1); expect(writes[1]).not.toHaveBeenCalled();
    ghost.update(); expect(writes[0]).toHaveBeenCalledTimes(1);
    mesh.visible = false; ghost.update(); expect(ranges()).toEqual([]);
    mesh.visible = true; visible.visible = true; ghost.update();
    expect(ranges()).toEqual([{ start: start[0], count: count[0] + count[1] + count[2] }]);
    const disposeGeometry = vi.spyOn(chunk.geometry, 'dispose');
    ghost.dispose(); expect(disposeGeometry).not.toHaveBeenCalled();
    expect(immutable()).toEqual(before);
  });

  it.each([false, true])('poses an external tool from the ghost flange (runtime coupling=%s)', async runtime => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
    const f = fixture(), flange = f.tcp;
    flange.name = 'tool0';
    const socket = new Group(), tool = new Mesh(new BoxGeometry(.1, .2, .3), new MeshBasicMaterial());
    socket.name = 'ExternalSocket'; tool.name = 'ExternalGripper'; socket.add(tool); f.scene.add(socket);
    const offset = new Matrix4().makeTranslation(.2, -.1, .3);
    socket.matrixAutoUpdate = false;
    socket.matrix.copy(flange.matrixWorld).multiply(offset);
    const provider = Object.assign(() => ({ node: tool, changed: false }), {
      toolState: () => ({ revision: 0, tool: socket as Group | null }),
    });
    setRobotToolTcpProvider(provider);
    disposers.push(() => { setRobotToolTcpProvider(null); tool.geometry.dispose(); (tool.material as MeshBasicMaterial).dispose(); });
    if (runtime) disposers.push(registerRobotToolChangePort({
      change: () => null, transformOf: node => node === socket ? { parent: flange, local: offset } : null,
      authoredPoseOf: () => null, refresh() {}, reset() {},
    }));
    const before = state(f.drives), authored = socket.matrix.clone();
    f.ghost.show(f.robot, f.angles, 520);
    const clone = f.ghost.root.getObjectByName('ExternalGripper') as Mesh;
    expect(clone).toBeInstanceOf(Mesh);
    expect(clone.geometry).toBe(tool.geometry); expect(clone.material).not.toBe(tool.material);
    closeMatrix(clone.matrixWorld, f.ghost.root.getObjectByName('tool0')!.matrixWorld.clone().multiply(offset));
    expect(isPickableMesh(clone)).toBe(false);
    expect(classifyRoles(f.scene).staged.some(n => n === clone)).toBe(false);
    expect(state(f.drives)).toEqual(before); expect(socket.matrix.equals(authored)).toBe(true);
    const bytes = await exportAssetGlb(f.scene, 'Cell');
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, new DataView(bytes).getUint32(12, true))));
    expect(json.nodes.filter((n: { name?: string }) => n.name === 'ExternalGripper')).toHaveLength(1);
    expect(json.nodes.some((n: { name?: string }) => n.name === '__rvRobotGhost')).toBe(false);
    if (runtime) {
      f.drives[0].currentPosition = 15; f.drives[0].applyToNode();
      f.carrier.position.x += .5; f.ghost.update();
      closeMatrix(clone.matrixWorld, f.ghost.root.getObjectByName('tool0')!.matrixWorld.clone().multiply(offset));
      expect(readToolWorldMatrix(socket, new Matrix4()).equals(clone.matrixWorld)).toBe(false);
    }
    const disposeGeometry = vi.spyOn(tool.geometry, 'dispose');
    const disposeMaterial = vi.spyOn(clone.material as MeshBasicMaterial, 'dispose');
    provider.toolState = () => ({ revision: 1, tool: null });
    f.ghost.update();
    expect(f.ghost.root.getObjectByName('ExternalGripper')).toBeUndefined();
    expect(disposeMaterial).toHaveBeenCalledTimes(1); expect(disposeGeometry).not.toHaveBeenCalled();
    f.ghost.dispose(); expect(disposeGeometry).not.toHaveBeenCalled();
  });

  it('does not clone a tool twice when its socket already lives under the robot', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']);
    const f = fixture(), socket = f.drives.at(-1)!.node;
    setRobotToolTcpProvider(Object.assign(() => ({ node: f.tcp, changed: false }), {
      toolState: () => ({ revision: 0, tool: socket }),
    }));
    disposers.push(() => setRobotToolTcpProvider(null));
    f.ghost.show(f.robot, f.angles);
    let count = 0;
    f.ghost.root.traverse(n => { if (n.name === 'Link5') count++; });
    expect(count).toBe(1);
  });

  it('adds its rim to the installed Three basic shader for both colour states', () => {
    const f = fixture();
    for (const state of ['reachable', 'replay'] as const) {
      f.ghost.show(f.robot, f.angles, undefined, state);
      const material = (f.ghost.root.getObjectByName('Link0') as Mesh).material as MeshBasicMaterial;
      const shader = { vertexShader: ShaderLib.basic.vertexShader,
        fragmentShader: ShaderLib.basic.fragmentShader, uniforms: {} } as Parameters<MeshBasicMaterial['onBeforeCompile']>[0];
      material.onBeforeCompile(shader, {} as WebGLRenderer);
      expect(shader.uniforms.robotGhostRimStrength.value).toBe(ROBOT_GHOST_RIM_STRENGTH);
      expect(shader.vertexShader).toContain('vGhostNormal = normalMatrix * normal');
      expect(shader.vertexShader).toContain('vGhostView = -mvPosition.xyz');
      expect(shader.fragmentShader).toContain('diffuseColor.a = min(1.0, diffuseColor.a + ghostRim)');
      expect(shader.fragmentShader).toContain('outgoingLight *= 1.0 + ghostRim');
      expect(shader.fragmentShader).toContain('#include <opaque_fragment>');
      expect(material.color.getHex()).toBe(state === 'reachable' ? ROBOT_GHOST_REACHABLE_COLOR : ROBOT_GHOST_REPLAY_COLOR);
    }
  });

  it('builds lazily once, shares geometry, owns material and never copies node identity or chunks', () => {
    const f = fixture(); expect(f.ghost.root.children).toHaveLength(0); expect(f.ghost.root.parent).toBeNull();
    f.ghost.show(f.robot, f.angles);
    const mesh = f.ghost.root.getObjectByName('Link0') as Mesh;
    expect(mesh.geometry).toBe((f.root.getObjectByName('Link0') as Mesh).geometry);
    expect(mesh.material).not.toBe((f.root.getObjectByName('Link0') as Mesh).material);
    expect(mesh.material).toMatchObject({ transparent: true, opacity: ROBOT_GHOST_OPACITY, depthTest: true, depthWrite: false });
    f.ghost.root.traverse(n => {
      expect(n.userData).toEqual({ _highlightOverlay: true });
      expect(n.layers.mask).toBe(1 << NO_AO_LAYER);
      expect(n.renderOrder).toBe(9996);
      if (n instanceof Mesh) expect(isPickableMesh(n)).toBe(false);
    });
    f.ghost.hide(); f.ghost.show(f.robot, f.angles);
    expect(f.ghost.root.getObjectByName('Link0')).toBe(mesh);
  });

  it('draws only in the depth-tested main pass, outside AO and the depth-cleared overlay pass', () => {
    const f = fixture(); f.ghost.show(f.robot, f.angles);
    const main = new PerspectiveCamera(); main.layers.enable(NO_AO_LAYER); disableOverlayLayers(main);
    const overlay = main.clone(); setOverlayLayersOnly(overlay);
    const ao = main.clone(); ao.layers.disable(NO_AO_LAYER);
    f.ghost.root.traverse(node => {
      expect(main.layers.test(node.layers)).toBe(true);
      expect(overlay.layers.test(node.layers)).toBe(false);
      expect(ao.layers.test(node.layers)).toBe(false);
      expect(node.userData._highlightOverlay).toBe(true);
      if (node instanceof Mesh) {
        expect(node.material).toMatchObject({ depthTest: true, depthWrite: false });
        expect(isPickableMesh(node)).toBe(false);
      }
    });
  });

  it('rebuilds after a mesh is added or removed under the flange, with the same chain', () => {
    const f = fixture(), flange = f.drives.at(-1)!.node;
    f.ghost.show(f.robot, f.angles);
    const first = f.ghost.root.getObjectByName('Link0') as Mesh;
    const materialDispose = vi.spyOn(first.material as MeshBasicMaterial, 'dispose');
    const added = new Mesh(new BoxGeometry(.03, .04, .05), new MeshBasicMaterial()); added.name = 'FlangeMesh';
    disposers.push(() => { added.geometry.dispose(); (added.material as MeshBasicMaterial).dispose(); });
    flange.add(added);
    expect(f.robot.getJointChain()).toBe(f.chain);
    f.ghost.show(f.robot, f.angles);
    expect(f.ghost.root.getObjectByName('Link0')).not.toBe(first);
    expect((f.ghost.root.getObjectByName('FlangeMesh') as Mesh).geometry).toBe(added.geometry);
    expect(materialDispose).toHaveBeenCalledTimes(1);
    const second = f.ghost.root.getObjectByName('Link0');
    added.removeFromParent(); f.ghost.show(f.robot, f.angles);
    expect(f.ghost.root.getObjectByName('FlangeMesh')).toBeUndefined();
    expect(f.ghost.root.getObjectByName('Link0')).not.toBe(second);
  });

  it('rebuilds on the existing bake revision signal even when the chain and subtree identities stay the same', () => {
    const bake = { revision: 0 }, f = fixture(false, bake);
    f.ghost.show(f.robot, f.angles);
    const first = f.ghost.root.getObjectByName('Link0');
    bake.revision++;
    f.ghost.show(f.robot, f.angles);
    expect(f.ghost.root.getObjectByName('Link0')).not.toBe(first);
    const rebuilt = f.ghost.root.getObjectByName('Link0');
    f.ghost.show(f.robot, f.angles);
    expect(f.ghost.root.getObjectByName('Link0')).toBe(rebuilt);
  });

  it('rebuilds for geometry replacement and immediately drops clones of disposed geometry', () => {
    const f = fixture(), source = f.root.getObjectByName('Link5') as Mesh;
    f.ghost.show(f.robot, f.angles);
    const old = f.ghost.root.getObjectByName('Link5') as Mesh;
    const original = source.geometry, replacement = new BoxGeometry(.1, .1, .1);
    disposers.push(() => original.dispose());
    source.geometry = replacement;
    f.ghost.show(f.robot, f.angles);
    const rebuilt = f.ghost.root.getObjectByName('Link5') as Mesh;
    expect(rebuilt).not.toBe(old); expect(rebuilt.geometry).toBe(replacement);
    const materialDispose = vi.spyOn(rebuilt.material as MeshBasicMaterial, 'dispose');
    const geometryDispose = vi.spyOn(replacement, 'dispose');
    replacement.dispose();
    expect(geometryDispose).toHaveBeenCalledTimes(1);
    expect(f.ghost.state).toBe('hidden'); expect(f.ghost.root.children).toHaveLength(0);
    expect(materialDispose).toHaveBeenCalledTimes(1);
    // A bake may free several geometries in succession after the first one
    // invalidated the clones; keep observing the remaining source geometries.
    (f.root.getObjectByName('Link4') as Mesh).geometry.dispose();
    // Disposed geometry still attached to the robot must not re-enter a ghost.
    f.ghost.show(f.robot, f.angles);
    expect(f.ghost.root.getObjectByName('Link5')).toBeUndefined();
    expect(f.ghost.root.getObjectByName('Link4')).toBeUndefined();
    source.geometry = new BoxGeometry(.06, .07, .08);
    f.ghost.show(f.robot, f.angles);
    expect((f.ghost.root.getObjectByName('Link5') as Mesh).geometry).toBe(source.geometry);
  });

  it('skips InstancedMesh, SkinnedMesh and BatchedMesh instead of drawing them as rigid links', () => {
    const f = fixture(), geometry = new BoxGeometry(), material = new MeshBasicMaterial();
    const instanced = new InstancedMesh(geometry, material, 2), skinned = new SkinnedMesh(geometry, material);
    const batched = new BatchedMesh(2, 64, 128, material);
    batched.addInstance(batched.addGeometry(geometry));
    const special = [instanced, skinned, batched];
    special.forEach((mesh, i) => { mesh.name = `SpecialMesh${i}`; f.drives.at(-1)!.node.add(mesh); });
    disposers.push(() => { instanced.dispose(); batched.dispose(); geometry.dispose(); material.dispose(); });
    f.ghost.show(f.robot, f.angles);
    for (const mesh of special) expect(f.ghost.root.getObjectByName(mesh.name)).toBeUndefined();
    expect(f.ghost.root.getObjectByName('Link5')).toBeInstanceOf(Mesh);
  });

  it('show / pose / update / hide leave all real arm and rail drives untouched', () => {
    const f = fixture(), drives = [...f.drives, f.rail];
    drives.forEach((d, i) => { d.targetPosition = i + 8; d.positionOverwrite = i % 2 === 0; });
    const before = state(drives), writers = drives.map(d => vi.spyOn(d, 'applyToNode'));
    f.ghost.show(f.robot, f.angles, 500, 'reachable'); f.ghost.update();
    expect(state(drives)).toEqual(before);
    f.ghost.show(f.robot, f.angles.map(v => v + 5), -300, 'replay'); f.ghost.hide();
    expect(state(drives)).toEqual(before);
    writers.forEach(write => expect(write).not.toHaveBeenCalled());
  });

  for (const scara of [false, true]) it(`matches every physical link and TCP, including offsets (${scara ? 'SCARA' : '6R'})`, () => {
    const f = fixture(scara);
    // Build for the first time while the live arm is away from both home and
    // the requested pose. Cloned current transforms must not bias the FK pose.
    f.drives.forEach((d, i) => { d.currentPosition = -f.angles[i] / 2 - 7; d.applyToNode(); });
    f.scene.updateMatrixWorld(true);
    const liveTcp = f.tcp.matrixWorld.clone(), before = state(f.drives);
    f.ghost.show(f.robot, f.angles);
    expect(state(f.drives)).toEqual(before);
    expect(f.ghost.root.getObjectByName('TCP')!.matrixWorld.equals(liveTcp)).toBe(false);
    // Independent oracle: pose the REAL drives only in the test, after showing
    // the ghost. The preview must already have this same FK pose.
    f.drives.forEach((d, i) => { d.currentPosition = f.angles[i]; d.applyToNode(); });
    f.scene.updateMatrixWorld(true);
    for (const node of [...f.drives.map(d => d.node), f.tcp]) closeMatrix(f.ghost.root.getObjectByName(node.name)!.matrixWorld, node.matrixWorld);
    for (let i = 0; i < f.drives.length; i++) closeMatrix(f.ghost.root.getObjectByName(`Link${i}`)!.matrixWorld, f.root.getObjectByName(`Link${i}`)!.matrixWorld);
    const fk = chainFk(f.chain, f.angles);
    const expectedTcp = new Matrix4().compose(new Vector3(...fk.tcp.pos), new Quaternion(...fk.tcp.quat), new Vector3(1, 1, 1)).premultiply(f.root.matrixWorld);
    closeMatrix(f.ghost.root.getObjectByName('TCP')!.matrixWorld, expectedTcp);
  });

  it('follows a moving, rotated, scaled carrier and a hypothetical rail without moving the drive', () => {
    const f = fixture(), before = state([f.rail]);
    f.ghost.show(f.robot, f.angles, 520);
    const check = () => {
      f.ghost.update();
      const position = new Vector3(), quaternion = new Quaternion();
      f.rail.computePoseTransform(520, position, quaternion);
      const expected = new Matrix4().compose(position, quaternion, f.rail.node.scale)
        .premultiply(f.rail.node.parent!.matrixWorld).multiply(f.root.matrix);
      closeMatrix(f.ghost.root.matrixWorld, expected);
    };
    check(); f.carrier.position.set(-1, .5, .8); f.carrier.rotation.set(.1, -.7, .4); check();
    expect(state([f.rail])).toEqual(before);
    f.rail.currentPosition = 200; f.rail.applyToNode(); check();
    f.ghost.show(f.robot, f.angles); closeMatrix(f.ghost.root.matrixWorld, f.root.matrixWorld);
  });

  it('uses cyan reachable / grey replay and hides missing or invalid poses', () => {
    const f = fixture(); f.ghost.show(f.robot, f.angles);
    const mat = (f.ghost.root.getObjectByName('Link0') as Mesh).material as MeshBasicMaterial;
    expect(mat.color.getHex()).toBe(ROBOT_GHOST_REACHABLE_COLOR);
    expect(mat.opacity).toBe(ROBOT_GHOST_OPACITY);
    expect(ROBOT_GHOST_REPLAY_COLOR).not.toBe(ROBOT_GHOST_REACHABLE_COLOR);
    f.ghost.show(f.robot, f.angles, undefined, 'replay'); expect(f.ghost.state).toBe('replay');
    expect(mat.color.getHex()).toBe(ROBOT_GHOST_REPLAY_COLOR);
    expect(f.ghost.show(f.robot, [], undefined, 'reachable')).toBe(false); expect(f.ghost.state).toBe('hidden');
    f.ghost.show(f.robot, f.angles, undefined, 'hidden'); expect(f.ghost.root.visible).toBe(false);
  });

  it('frees its material and clones on disposal/removal, leaving shared robot geometry intact', () => {
    const f = fixture(); f.ghost.show(f.robot, f.angles);
    const mesh = f.ghost.root.getObjectByName('Link0') as Mesh;
    const geometryDispose = vi.spyOn(mesh.geometry, 'dispose'), materialDispose = vi.spyOn(mesh.material as MeshBasicMaterial, 'dispose');
    const removeListener = vi.spyOn(mesh.geometry, 'removeEventListener');
    f.carrier.removeFromParent(); f.ghost.update(); f.ghost.dispose();
    expect(f.ghost.disposed).toBe(true); expect(f.ghost.root.parent).toBeNull(); expect(f.ghost.root.children).toHaveLength(0);
    expect(materialDispose).toHaveBeenCalledTimes(1); expect(geometryDispose).not.toHaveBeenCalled();
    expect(removeListener).toHaveBeenCalledWith('dispose', expect.any(Function));
    expect(mesh.geometry.getAttribute('position').count).toBeGreaterThan(0);
  });

  it('is excluded by the raycast manager even if a backend returns an overlay hit', () => {
    const f = fixture(); f.ghost.show(f.robot, f.angles);
    const canvas = document.createElement('canvas');
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400);
    const manager = new RaycastManager({ domElement: canvas }, () => new PerspectiveCamera(), f.scene,
      new NodeRegistry(), {} as RVHighlightManager, { emit: () => {} });
    disposers.push(() => manager.dispose());
    const mesh = f.ghost.root.getObjectByName('Link0') as Mesh;
    manager.setBackend({ resolvePath: () => null, raycast: (_ray, out) => { out.push({ distance: 1, point: new Vector3(), object: mesh,
      faceIndex: 0, face: { a: 0, b: 1, c: 2, normal: new Vector3(0, 0, 1), materialIndex: 0 } }); } });
    expect(manager.pickDetailed({ clientX: 200, clientY: 200 })).toBeNull();
  });

  it('never contributes triangles to chunks and stays outside the model bake', async () => {
    const f = fixture(); f.ghost.show(f.robot, f.angles);
    expect(classifyRoles(f.scene).staged.some(n => n.userData._highlightOverlay)).toBe(false);
    const baked = await bakeTree(f.root);
    expect(baked.template.getObjectByName('__rvRobotGhost')).toBeUndefined();
    expect(baked.keep.some(k => k.mesh.userData._highlightOverlay)).toBe(false);
    baked.dispose();
  });

  it('is pruned from a saved GLB even when exporting the scene containing the overlay', async () => {
    const f = fixture();
    // The shared fixture stamps joints as chunks to test clone metadata isolation.
    // Asset export takes an authored tree: chunk markers prune the whole subtree
    // (bake-picking 13), so they must not mark the robot we expect to survive.
    for (const drive of f.drives) delete drive.node.userData._rvBakeChunk;
    f.ghost.show(f.robot, f.angles);
    const bytes = await exportAssetGlb(f.scene, 'Cell');
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, new DataView(bytes).getUint32(12, true))));
    expect(json.nodes.some((n: { name?: string }) => n.name === '__rvRobotGhost')).toBe(false);
    expect(json.nodes.filter((n: { name?: string }) => n.name === 'A1')).toHaveLength(1);
    for (let i = 0; i < f.drives.length; i++) {
      expect(json.nodes.filter((n: { name?: string }) => n.name === `A${i + 1}`)).toHaveLength(1);
      const links = json.nodes.filter((n: { name?: string }) => n.name === `Link${i}`);
      expect(links).toHaveLength(1);
      expect(links[0].mesh).toEqual(expect.any(Number));
      expect(json.meshes[links[0].mesh].primitives[0].attributes.POSITION).toEqual(expect.any(Number));
    }
    expect(f.ghost.root.parent).toBe(f.scene);
  });
});

it('point and configuration preview owners share one visible ghost per scene', () => {
  const f = fixture(), configuration = new RVRobotGhost(f.scene);
  disposers.push(() => configuration.dispose());
  expect(f.ghost.show(f.robot, f.angles)).toBe(true);
  expect(configuration.show(f.robot, f.angles)).toBe(true);
  expect(f.ghost.root.visible).toBe(false);
  expect(configuration.root.visible).toBe(true);
  f.ghost.hide(); // A stale owner cannot clear the current preview owner.
  expect(f.ghost.show(f.robot, f.angles)).toBe(true);
  expect(configuration.root.visible).toBe(false);
  const other = fixture();
  expect(other.ghost.show(other.robot, other.angles)).toBe(true);
  expect(f.ghost.root.visible).toBe(true);
});
