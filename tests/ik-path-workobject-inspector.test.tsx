// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Profiler, type ProfilerOnRenderCallback } from 'react';
import { Matrix4, Object3D, Quaternion, Vector3 } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { WorkObjectHomeEditor } from '../src/core/hmi/rv-robot-field-editors';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { getViewLockPolicy, setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { componentFieldRefusal } from '../src/core/engine/rv-component-registry';
import { registerWorkObjectHomeWriteRule, WORKOBJECT_HOME_PLACED_REFUSAL } from '../src/core/hmi/rv-workobject-home-rule';
import { installWorkObjectRigWithSolver, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { workobjectDocument } from './helpers/workobject-document';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { acquireRunLease } from '../src/core/hmi/rv-run-lease';
import { robotPathCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { currentWorkObjectHome, WORKOBJECT_INPUTS } from '../src/core/engine/rv-ik-path-workobject';
import { slotCommand } from '../src/core/engine/rv-slot-io';
import { unityEulerDegToGltfQuaternion } from '../src/core/engine/rv-coordinate-utils';
import * as documentGate from '../src/core/hmi/robot-point-document-gate';
import { solveRobotToWorldPose } from '../src/core/engine/rv-ik-authoring';

vi.mock('../src/core/engine/rv-ik-path-workobject', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-ik-path-workobject')>();
  return { ...actual, currentWorkObjectHome: vi.fn(actual.currentWorkObjectHome) };
});
vi.mock('../src/core/engine/rv-ik-authoring', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-ik-authoring')>();
  return { ...actual, solveRobotToWorldPose: vi.fn<typeof actual.solveRobotToWorldPose>() };
});
vi.mock('../src/core/hmi/robot-point-document-gate', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/robot-point-document-gate')>();
  return { ...actual, robotPointDocumentRefusal: vi.fn(actual.robotPointDocumentRefusal) };
});

let target: ReturnType<typeof getActiveEditTarget>;
let policy: ReturnType<typeof getViewLockPolicy>;
beforeEach(() => {
  vi.mocked(documentGate.robotPointDocumentRefusal).mockReset();
  installWorkObjectRigWithSolver(vi.mocked(solveRobotToWorldPose).mockReset());
  target = getActiveEditTarget(); policy = getViewLockPolicy();
  setActiveEditTarget({ available: true, setField() {}, unsetField() {}, async withTransaction(_label, fn) { await fn(); } });
  setViewLockPolicy({}); registerWorkObjectHomeWriteRule();
});
const homeCleanups: Array<() => void> = [];
afterEach(() => { cleanup(); homeCleanups.splice(0).reverse().forEach(fn => fn());
  setActiveEditTarget(target); setViewLockPolicy(policy); disposeWorkObjectRigs(); vi.restoreAllMocks(); });

function row(field: 'WorkObjectHomePos' | 'WorkObjectHomeRot', edit = vi.fn()) {
  const registry = new NodeRegistry(), node = new Object3D(); registry.registerNode('Cell/Path', node);
  const props = { fieldName: field, componentType: 'IKPath', nodePath: 'Cell/Path',
    viewer: { registry } as RVViewer, signalStore: null, value: { x: 0, y: 0, z: 0 }, onEdit: edit };
  return { registry, node, props, edit };
}

it.each(['WorkObjectHomePos', 'WorkObjectHomeRot'] as const)('blocks placed home edits for %s in the row and command admission', field => {
  const h = row(field); vi.spyOn(h.registry, 'docOccurrenceOf').mockReturnValue('outer/inner');
  render(<WorkObjectHomeEditor {...h.props} />);
  for (const input of screen.getAllByRole('textbox')) expect((input as HTMLInputElement).disabled).toBe(true);
  expect(screen.getByRole('alert').textContent).toContain('ikpath-workobject-home-placed-unsupported');
  expect(componentFieldRefusal('IKPath', {}, { [field]: { x: 1, y: 2, z: 3 } }, 'Cell/Path', h))
    .toBe(WORKOBJECT_HOME_PLACED_REFUSAL);
  expect(h.edit).not.toHaveBeenCalled();
});

it.each(['WorkObjectHomePos', 'WorkObjectHomeRot'] as const)('obeys the inspector read-only gate for %s', field => {
  setViewLockPolicy({ readOnlyInspector: true }); const h = row(field);
  render(<WorkObjectHomeEditor {...h.props} />);
  const x = screen.getByRole('textbox', { name: `${field} x` }) as HTMLInputElement;
  expect(x.disabled).toBe(true); fireEvent.keyDown(x, { key: 'Enter' }); expect(h.edit).not.toHaveBeenCalled();
});

it('shows the command refusal returned by the supplied commit callback', async () => {
  const edit = vi.fn().mockResolvedValue({ ok: false, reason: 'The document is read-only' });
  const h = row('WorkObjectHomePos', edit); render(<WorkObjectHomeEditor {...h.props} />);
  const x = screen.getByRole('textbox', { name: 'WorkObjectHomePos x' });
  fireEvent.change(x, { target: { value: '12.125' } }); fireEvent.keyDown(x, { key: 'Enter' });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The document is read-only'));
  expect(edit).toHaveBeenCalledExactlyOnceWith({ x: 12.125, y: 0, z: 0 }, true);
});

it('blocks nested AssetOverrides containing home values without blocking unrelated patches', () => {
  const home = { byAddress: { '#outer': { AssetOverrides: { byAddress: {
    '#path': { IKPath: { WorkObjectHomePos: { x: 1, y: 2, z: 3 } } },
  } } } } };
  expect(componentFieldRefusal('AssetOverrides', {}, home)).toBe(WORKOBJECT_HOME_PLACED_REFUSAL);
  expect(componentFieldRefusal('AssetOverrides', {}, { byAddress: { '#path': { IKPath: { TrackJumpLimit: 60 } } } }))
    .toBeUndefined();
});

function poseRow(onRender: ProfilerOnRenderCallback = () => {}) {
  const h = workobjectRig(), { doc, viewer } = workobjectDocument(h);
  homeCleanups.push(() => doc.dispose());
  setNodeId(h.path.node, 'home-path'); h.registry.registerDocument(h.placement);
  setActiveEditTarget({ available: true, assetDocument: doc, setField() {}, unsetField() {},
    withTransaction: doc.withTransaction.bind(doc), setFieldAsync: doc.setFieldAwaited.bind(doc) });
  vi.mocked(documentGate.robotPointDocumentRefusal).mockReturnValue(undefined);
  const descriptor = robotPathCommandDescriptors().find(d => d.id === 'ikPath.setWorkObjectHome')!;
  const previous = commandRegistry.get(descriptor.id);
  const off = commandRegistry.register(descriptor);
  homeCleanups.push(() => { off(); if (previous) commandRegistry.register(previous); });
  const edit = vi.fn();
  render(<Profiler id="workobject-home" onRender={onRender}>
    <WorkObjectHomeEditor fieldName="WorkObjectHomePos" componentType="IKPath" nodePath={h.prefix}
      viewer={viewer} signalStore={h.store} value={{ x: 0, y: 0, z: 0 }} onEdit={edit} />
  </Profiler>);
  return { ...h, doc, viewer, edit, button: () => screen.getByRole('button', { name: 'Use current pose' }) as HTMLButtonElement };
}

it('enables pose capture only while all seven inputs are bound and Valid is TRUE', async () => {
  const h = poseRow();
  await act(async () => { await commandRegistry.preload(['ikPath.setWorkObjectHome']); });
  await waitFor(() => expect(h.button().disabled).toBe(false));
  act(() => h.set('WorkObjectValid', false));
  expect(h.button().disabled).toBe(true); expect(screen.getByText(/WorkObjectValid must be TRUE/)).toBeTruthy();
  act(() => h.set('WorkObjectValid', true)); await waitFor(() => expect(h.button().disabled).toBe(false));
  act(() => {
    h.path.WorkObjectC = null; delete h.path.node.userData.realvirtual.IKPath.WorkObjectC;
    h.events.emit('component-config-reapplied', { nodePath: h.prefix, componentType: 'IKPath' });
  });
  expect(h.button().disabled).toBe(true); expect(screen.getByText(/Bind all seven/)).toBeTruthy();
  fireEvent.click(h.button()); expect(h.doc.document.opCount).toBe(0);
});

it.each(['signals', 'direct slots'] as const)('does not render, resubscribe or check commands on moving %s', async mode => {
  const renders = vi.fn<ProfilerOnRenderCallback>(), h = poseRow(renders);
  if (mode === 'direct slots') act(() => {
    for (const field of WORKOBJECT_INPUTS) {
      h.path[field] = null; delete h.path.node.userData.realvirtual.IKPath[field];
      slotCommand(h.path, field, field === 'WorkObjectValid' ? true : 0);
    }
    h.events.emit('component-config-reapplied', { nodePath: h.prefix, componentType: 'IKPath' });
  });
  await act(async () => { await commandRegistry.preload(['ikPath.setWorkObjectHome']); });
  await waitFor(() => expect(h.button().disabled).toBe(false));
  const subscriptions = vi.spyOn(h.store, 'subscribeByPath'), events = vi.spyOn(h.events, 'on');
  const enabled = vi.spyOn(commandRegistry, 'enabled'), sample = vi.mocked(currentWorkObjectHome).mockClear();
  const resolve = vi.spyOn(h.registry, 'componentOn');
  renders.mockClear();
  for (let tick = 1; tick <= 5; tick++) act(() => {
    for (const field of WORKOBJECT_INPUTS.slice(0, 6)) {
      if (mode === 'signals') h.set(field, tick);
      else slotCommand(h.path, field, tick);
    }
    h.tick();
  });
  expect(renders).not.toHaveBeenCalled(); expect(subscriptions).not.toHaveBeenCalled();
  expect(events).not.toHaveBeenCalled(); expect(enabled).not.toHaveBeenCalled(); expect(sample).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled(); expect(h.button().disabled).toBe(false);
});

it('follows a rebound Valid signal and stops observing its previous address', async () => {
  const h = poseRow(); await waitFor(() => expect(h.button().disabled).toBe(false));
  const address = `${h.prefix}/NewValid`;
  act(() => {
    h.store.register(address, address, true, 'PLCOutputBool');
    delete h.path.node.userData.realvirtual.IKPath.WorkObjectValid;
    h.path.WorkObjectValid = address;
    h.events.emit('component-config-reapplied', { nodePath: h.prefix, componentType: 'IKPath' });
  });
  act(() => h.set('WorkObjectValid', false)); expect(h.button().disabled).toBe(false);
  act(() => { h.writer.setByPath(address, false); }); expect(h.button().disabled).toBe(true);
  expect(screen.getByText(/WorkObjectValid must be TRUE/)).toBeTruthy();
  act(() => { h.writer.setByPath(address, true); }); expect(h.button().disabled).toBe(false);
});

it('keeps the command refusal as its tooltip and refreshes it when the run gate changes', async () => {
  const h = poseRow(); await waitFor(() => expect(h.button().disabled).toBe(false));
  let lease: ReturnType<typeof acquireRunLease> = null;
  try {
    act(() => { lease = acquireRunLease('home-document', 'home-test'); });
    expect(lease).not.toBeNull(); expect(h.button().disabled).toBe(true);
    expect(h.button().parentElement?.title).toBe('experiment-running');
  } finally { act(() => { lease?.release(); }); }
  expect(h.button().disabled).toBe(false);
});

it('shows a command refusal returned on click without sampling the pose during render', async () => {
  const sample = vi.mocked(currentWorkObjectHome).mockClear(), h = poseRow();
  await waitFor(() => expect(h.button().disabled).toBe(false));
  expect(sample).not.toHaveBeenCalled();
  vi.spyOn(commandRegistry, 'execute').mockResolvedValueOnce({ ok: false, kind: 'disabled', reason: 'The document is locked' });
  fireEvent.click(h.button());
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The document is locked'));
  expect(sample).toHaveBeenCalledTimes(1); expect(h.doc.document.opCount).toBe(0);
});

it('reacts to the read-only Inspector gate and blocks both capture and the number fields', async () => {
  const h = poseRow(); await waitFor(() => expect(h.button().disabled).toBe(false));
  act(() => { setViewLockPolicy({ readOnlyInspector: true }); });
  expect(h.button().disabled).toBe(true);
  for (const field of screen.getAllByRole('textbox')) expect((field as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(h.button()); expect(h.doc.document.opCount).toBe(0); expect(h.edit).not.toHaveBeenCalled();
});

it('dispatches an explicit F^-1 * W capture through the command, using the shared Euler boundary', async () => {
  const h = poseRow();
  h.path.node.position.set(.4, -.2, .3); h.path.node.rotation.set(.2, -.3, .4);
  h.scene.updateMatrixWorld(true);
  const expectedPos = { x: 120, y: -230, z: 345 }, expectedRot = { x: 35, y: -42, z: 61 };
  const home = new Matrix4().compose(new Vector3(-.12, -.23, .345), unityEulerDegToGltfQuaternion(expectedRot), new Vector3(1, 1, 1));
  act(() => h.pose(h.path.node.matrixWorld.clone().multiply(home)));
  await waitFor(() => expect(h.button().disabled).toBe(false));
  const execute = vi.spyOn(commandRegistry, 'execute'); fireEvent.click(h.button());
  await waitFor(() => expect(h.doc.document.opCount).toBe(1));
  expect(execute).toHaveBeenCalledWith('ikPath.setWorkObjectHome', expect.objectContaining({ path: '#home-path',
    pos: expect.any(Array), rot: expect.any(Array) }), expect.objectContaining({ origin: 'ui', viewer: h.viewer }));
  const data = h.path.node.userData.realvirtual.IKPath;
  for (const key of ['x', 'y', 'z'] as const) {
    expect(data.WorkObjectHomePos[key]).toBeCloseTo(expectedPos[key], 8);
    expect(data.WorkObjectHomeRot[key]).toBeCloseTo(expectedRot[key], 8);
  }
  expect(h.path.WorkObjectHomeRot.angleTo(unityEulerDegToGltfQuaternion(expectedRot))).toBeLessThan(1e-7);
  expect(h.edit).not.toHaveBeenCalled();
});

it.each([{ x: 20, y: -35, z: 75 }, { x: -68, y: 123, z: -41 }, { x: 90, y: 32, z: 71 }])(
  'round-trips the shared unityEuler boundary, including gimbal poses: %j', rotation => {
    const h = workobjectRig();
    const q = unityEulerDegToGltfQuaternion(rotation);
    h.pose(new Matrix4().compose(new Vector3(.1, -.2, .3), q, new Vector3(1, 1, 1)));
    const capture = currentWorkObjectHome(h.path); expect(capture.ok).toBe(true);
    if (!capture.ok) return;
    const restored = unityEulerDegToGltfQuaternion({ x: capture.rot[0], y: capture.rot[1], z: capture.rot[2] });
    expect(new Quaternion().copy(restored).angleTo(q)).toBeLessThan(1e-7);
  });
