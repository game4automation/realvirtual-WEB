// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * plan-2379 Phase 2, tests 9.6: Inspector rows of the Robot motion fields — deploy
 * lifecycle note, pending mark during a running move, edit/undo/redo, visibility by
 * Kind, schema validation before commit, read-only gates, and the read-only pose row.
 */
import { fieldDisplayLabel } from '../src/core/hmi/rv-field-label';
import { useSyncExternalStore } from 'react';
import { Object3D, Scene } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { visibleWhen } from '../src/core/hmi/rv-field-visibility';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MotionAxesRenderer, registerMotionVariableFieldRenderers } from '@rv-private/plugins/plc/rv-motion-variable-field-renderer';
import { RVMotionAxis, RVMotionGroup, registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { RVPlcProgram, registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { applySchema, getFieldDescriptor, resolveComponentRefs, type ComponentContext, type RVComponent } from '../src/core/engine/rv-component-registry';
import { bareStringReferenceRefusal, referenceTargetOf } from '../src/core/hmi/rv-reference-field';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { smoothMotionRegistry } from '../src/core/engine/rv-smooth-motion-port';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { ComponentSection, withSeededDefaults } from '../src/core/hmi/rv-component-section';
import { registerMotionTargetComponent } from '@rv-private/plc/rv-motion-target';
import { registerMotionTargetInspector } from '@rv-private/plugins/plc/rv-motion-target-field-renderer';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { MotionDeployFieldRenderer } from '../src/core/hmi/rv-motion-deploy-field-renderer';
import { buildRobotPoseVirtualComponent, poseStLiteral } from '../src/core/hmi/rv-robot-pose-section';
import { REFERENCE_BAKE_TARGETS } from '../src/core/engine/rv-bake-survival';
import type { RVViewer } from '../src/core/rv-viewer';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { FakeSmoothMotionProvider } from './_smooth-motion-fakes';
import { lazy, Suspense } from 'react';
import { RVDrive } from '../src/core/engine/rv-drive';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { DriveDirection } from '../src/core/engine/rv-coordinate-utils';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { fkOracleProvider } from './helpers/robot-fk-oracle';

const disposers: (() => void)[] = [];
afterEach(() => {
  cleanup(); setActiveEditTarget(null);
  disposers.splice(0).reverse().forEach(dispose => dispose());
  smoothMotionRegistry.reset(); resetSlotAuthority(); resetProblemsForTests(); vi.restoreAllMocks();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
});

const source = `PROGRAM Main
VAR motion : AXES_GROUP_REF; en : MC_GroupEnable; move : MC_MoveLinearAbsolute; END_VAR
VAR_EXTERNAL go : BOOL; END_VAR
en(AxesGroup := motion, Execute := TRUE);
move(AxesGroup := motion, Execute := go, PositionX := 300.0);
END_PROGRAM`;
const robotSource = `PROGRAM Main
VAR motion : AXES_GROUP_REF; en : MC_GroupEnable; ptp : MC_MoveDirectAbsolute; target : ARRAY[0..5] OF LREAL; END_VAR
VAR_EXTERNAL go : BOOL; END_VAR
target[0] := 40.0; target[1] := -30.0; target[5] := 60.0;
en(AxesGroup := motion, Execute := TRUE);
ptp(AxesGroup := motion, Execute := go, Position := target, CoordSystem := 0);
END_PROGRAM`;

/** A running Cartesian group (real compiler and runtime) edited through the real document path. */
function fixture(robot = false) {
  const code = robot ? robotSource : source;
  localStorage.clear(); registerMotionComponents(); registerPlcProgramComponent(); registerMotionVariableFieldRenderers();
  const provider = new FakeSmoothMotionProvider(); smoothMotionRegistry.register(provider);
  const scene = new Scene(); scene.name = 'Cell';
  const registry = new NodeRegistry(), store = new SignalStore();
  const context = { registry, signalStore: store, root: scene, scene,
    expectSceneReady: true, reapply: new SignalReapplyRegistry() } as unknown as ComponentContext;
  const components: RVComponent[] = [];
  function node(parent: Object3D, name: string) {
    const n = new Object3D(); n.name = name; parent.add(n); setNodeId(n, name.toLowerCase());
    registry.registerNode(NodeRegistry.computeNodePath(n), n); registry.registerNodeId(n, ''); return n;
  }
  function attach<T extends RVComponent>(n: Object3D, type: string, component: T) {
    registry.register(type, NodeRegistry.computeNodePath(n), component); components.push(component);
    applySchema(component as unknown as Record<string, unknown>, type === 'MotionAxis' ? RVMotionAxis.schema
      : type === 'MotionGroup' ? RVMotionGroup.schema : RVPlcProgram.schema, n.userData.realvirtual[type]);
    return component;
  }
  const p = node(scene, 'Program'); p.userData.realvirtual.PLCProgram = { Code: code, Active: true };
  attach(p, 'PLCProgram', new RVPlcProgram(p));
  // Robot rig without a GLB (as in ik-diagnostics-problems), solved by the FK oracle double.
  let robotIk: RVRobotIK | null = null; const drives: RVDrive[] = [];
  if (robot) {
    const robotNode = node(scene, 'Robot'); let tip = robotNode;
    for (let i = 0; i < 6; i++) {
      const axisNode = node(tip, `A${i + 1}`); axisNode.position.set(0, 0.15, 0);
      const drive = new RVDrive(axisNode); drive.Direction = i % 2 ? DriveDirection.RotationZ : DriveDirection.RotationY;
      drive.TargetSpeed = 20; drive.Acceleration = 400; drive.Jerk = 4000;
      axisNode.userData.realvirtual.Drive = { TargetSpeed: 20, Acceleration: 400, Jerk: 4000 };
      drive.UseLimits = false; drive.initDrive(); registry.register('Drive', NodeRegistry.computeNodePath(axisNode), drive);
      drives.push(drive); tip = axisNode;
    }
    const tcp = node(tip, 'TCP'); tcp.position.set(0, 0.1, 0);
    // Stored robot references by address (contract-node-identity; plan-2727 P3 D16 resolves them only by address).
    robotNode.userData.realvirtual.RobotIK = { WristType: 'NonSpherical', TCP: { address: registry.getAddressForNode(tcp)! },
      Axis: drives.map(d => ({ type: 'ComponentReference', address: registry.getAddressForNode(d.node)!, componentType: 'Drive' })),
      a1: 0.1, a2: 0, b: 0, c1: 0.3, c2: 0.5, c3: 0.4, c4: 0.1, ToolOffset: { x: 0, y: 0, z: 0 } };
    scene.updateMatrixWorld(true);
    robotIk = new RVRobotIK(robotNode); robotIk.WristType = 'NonSpherical';
    registry.register('RobotIK', NodeRegistry.computeNodePath(robotNode), robotIk); robotIk.init(context); robotIk.onSceneReady();
    ikSolverRegistry.register(fkOracleProvider(robotIk.getJointChain()!));
  }
  const g = node(scene, 'Motion'); g.userData.realvirtual.MotionGroup = {
    Program: { type: 'ComponentReference', address: '#program', componentType: 'PLCProgram' }, Variable: 'motion',
    Kind: robot ? 'Robot' : 'Cartesian', Velocity: 40, Acceleration: 200, Deceleration: 80, Jerk: 800,
    // plan-2727 P2 dropped the Joint* compatibility (hidden JointVelocity rows); joint limits come from the drives.
    ...(robot ? { Kinematics: { type: 'ComponentReference', address: '#robot', componentType: 'RobotIK' } } : {}),
  };
  const group = attach(g, 'MotionGroup', new RVMotionGroup(g));
  // plan-2727 P2: a Robot group derives its joints from RobotIK; MotionAxis children are the refused legacy form.
  let axis: RVMotionAxis | null = null;
  if (!robot) {
    const a = node(g, 'AxisX'), signal = node(scene, 'SetpointX');
    a.userData.realvirtual.MotionAxis = { Name: 'X', Min: -1000, Max: 1000, Offset: 0,
      Setpoint: { type: 'ComponentReference', address: '#setpointx', componentType: 'PLCOutputFloat' } };
    store.register('SetpointX', NodeRegistry.computeNodePath(signal), 0, 'PLCOutputFloat');
    axis = attach(a, 'MotionAxis', new RVMotionAxis(a));
  }
  store.register('go', 'Cell/go', false, 'PLCInputBool');
  for (const component of components) {
    resolveComponentRefs(component as unknown as Record<string, unknown>, registry); component.init(context);
  }
  group.onSceneReady(context);
  const runtime = new RVPlcRuntime(store); runtime.setMotionScene(scene, registry);
  const path = NodeRegistry.computeNodePath(p), runner = runtime.ensure(path, 'Main');
  const viewer = { scene, registry, signalStore: store, currentModelRoot: scene, simTime: 0,
    drives, transportManager: null, markRenderDirty() {}, markShadowsDirty() {}, emit() {},
    on: () => () => {}, getPlugin: () => undefined, selectionManager: { select() {} },
  } as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer);
  disposers.push(doc.subscribe(() => group.reapplyConfig()));
  disposers.push(() => { doc.dispose(); runtime.dispose(); components.reverse().forEach(component => component.dispose?.()); });
  setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc,
    setField: (...args) => doc.setField(...args), unsetField: (...args) => doc.unsetField(...args),
    withTransaction: (label, fn) => doc.withTransaction(label, fn) });
  function Inspector({ component, readOnlyLive = false }: { component: RVMotionAxis | RVMotionGroup | RVDrive; readOnlyLive?: boolean }) {
    useSyncExternalStore(doc.subscribe, doc.getSnapshot);
    const type = component instanceof RVDrive ? 'Drive' : component instanceof RVMotionAxis ? 'MotionAxis' : 'MotionGroup';
    const nodePath = NodeRegistry.computeNodePath(component.node);
    const data = { ...component.node.userData.realvirtual[type] };
    return <ComponentSection nodePath={nodePath} componentType={type} data={data}
      overriddenFields={new Set()} consumedOnly={false} readOnlyLive={readOnlyLive} viewer={viewer} signalStore={store}
      onFieldEdit={(field, value) => { void doc.setField(nodePath, type, field, value, component.node.userData.realvirtual[type][field]); }}
      onFieldReset={field => doc.unsetField(nodePath, type, field, component.node.userData.realvirtual[type][field])}
      onResetComponent={() => {}} />;
  }
  const scan = (count = 1) => {
    for (let i = 0; i < count; i++) { runner.step(); runtime.stepMotion(1 / 60); expect(runner.lastError).toBeNull(); }
  };
  const deploy = async () => {
    expect((await runner.deploy(code)).filter(d => d.severity === 'error')).toEqual([]);
  };
  /** Commanded set-point of a derived robot joint (the kernel's internal set-point channel). */
  const jointSetpoint = (index: number) => {
    const kernel = runtime.motionKernel(path, 'motion')!; return kernel.setpointChannel.get(kernel.axes[index].setpoint)!;
  };
  return { scene, group, axis: axis!, g, registry, store, viewer, doc, runtime, path, runner, provider, Inspector, scan, deploy, robotIk, drives, jointSetpoint };
}

const ROBOT_FIELDS = ['IgnoreJointDynamicsOnLin', 'AngularVelocity'];
const rowLabels = () => screen.queryAllByText(/^(Joint|Angular|Min$|Max$|Offset$)/).map(e => e.textContent);

describe('Robot motion fields in the inspector (9.6)', () => {
  it('uses the shared Axes list and shows Min/Max/Offset only for Cartesian', () => {
    registerMotionComponents(); registerMotionVariableFieldRenderers();
    const onEdit = vi.fn(), value = [{ Name: 'X', Drive: null, Setpoint: null, Feedback: null,
      Unit: 'mm', Sign: 1, Min: -100, Max: 100, Offset: 0 }];
    const props = { value, fieldName: 'Axes', componentType: 'MotionGroup', nodePath: 'Cell/Group',
      viewer: null, signalStore: null, onEdit };
    const view = render(<MotionAxesRenderer {...props} data={{ Kind: 'Cartesian' }} />);
    for (const field of ['Min', 'Max', 'Offset']) expect(screen.getByLabelText(`Axes[0].${field}`)).toBeTruthy();
    expect(screen.getByText('Takes effect on the next PLC deploy.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connect follower' })).toBeTruthy();
    view.rerender(<MotionAxesRenderer {...props} data={{ Kind: 'Robot' }} />);
    for (const field of ['Min', 'Max', 'Offset']) expect(screen.queryByLabelText(`Axes[0].${field}`)).toBeNull();
    expect(onEdit).not.toHaveBeenCalled();
  });
  it('declares the Kinematics reference to RobotIK or AssetSocket, its bake row and positive dynamics in degrees', async () => {
    registerMotionComponents();
    await ensureUiMeta(); // visibleWhen reads the loaded UI meta; without it every field reads as visible.
    // plan-2410 P3: retain the exact target contract, including both accepted types.
    expect(referenceTargetOf('MotionGroup', 'Kinematics')).toEqual({ kind: 'component', componentType: ['RobotIK', 'AssetSocket'] });
    expect(RVMotionGroup.schema.WorkObject).toEqual({ type: 'componentRef', refTarget: 'node', default: null });
    expect(bareStringReferenceRefusal('MotionGroup', 'Kinematics', 'Cell/Robot')).toMatch(/bare string/);
    expect(REFERENCE_BAKE_TARGETS).toContainEqual({ component: 'MotionGroup', field: 'Kinematics', kind: 'ref', bakeTarget: 'merge' });
    expect(RVMotionGroup.schema.Kind).toMatchObject({ type: 'enum', default: 'Cartesian', enumMap: { Cartesian: 'Cartesian', Robot: 'Robot' } });
    for (const field of ['JointVelocity', 'JointAcceleration', 'JointJerk']) expect(RVMotionGroup.schema[field]).toBeUndefined();
    expect(RVMotionGroup.schema.IgnoreJointDynamicsOnLin).toMatchObject({ type: 'boolean', default: false });
    expect(visibleWhen('MotionGroup', 'IgnoreJointDynamicsOnLin', { Kind: 'Cartesian' })).toBe(false);
    expect(visibleWhen('MotionGroup', 'IgnoreJointDynamicsOnLin', { Kind: 'Robot' })).toBe(true);
    expect(RVMotionGroup.schema.AngularVelocity).toMatchObject({ unit: 'deg/s', default: 180 });
    for (const field of ROBOT_FIELDS.filter(field => field !== 'IgnoreJointDynamicsOnLin')) expect(RVMotionGroup.schema[field].min).toBeGreaterThan(0);
    for (const descriptor of Object.values(RVMotionGroup.schema)) expect(descriptor.type).not.toBe('object');
  });

  it('shows the robot fields only for Kind = Robot, each with the deploy note', async () => {
    const f = fixture();
    const view = render(<f.Inspector component={f.group} />);
    await waitFor(() => { for (const field of ROBOT_FIELDS) expect(screen.queryByText(fieldDisplayLabel(field))).toBeNull(); });
    expect(screen.getAllByText('Takes effect on the next PLC deploy.')).toHaveLength(2); // Kind, Axes
    await act(async () => { await f.doc.setField(NodeRegistry.computeNodePath(f.g), 'MotionGroup', 'Kind', 'Robot', 'Cartesian'); });
    expect(f.group.Kind).toBe('Robot'); expect(f.g.userData.realvirtual.MotionGroup.Kind).toBe('Robot');
    view.rerender(<f.Inspector component={f.group} />);
    for (const field of ROBOT_FIELDS) expect(screen.getByText(fieldDisplayLabel(field))).toBeTruthy();
    expect(screen.getAllByText('Takes effect on the next PLC deploy.')).toHaveLength(3 + ROBOT_FIELDS.length); // Kind, Kinematics, Axes
  });

  it('shows the default boolean row in old GLBs and tracks edit, undo and redo until deploy', async () => {
    const f = fixture(true); await f.deploy();
    expect(f.g.userData.realvirtual.MotionGroup.IgnoreJointDynamicsOnLin).toBeUndefined();
    render(<f.Inspector component={f.group} />);
    const checkbox = () => screen.getByRole('checkbox', { name: 'IgnoreJointDynamicsOnLin' }) as HTMLInputElement;
    expect(checkbox().checked).toBe(false);
    expect(screen.getAllByText('Takes effect on the next PLC deploy.').length).toBeGreaterThan(0);
    await act(async () => { fireEvent.click(checkbox()); });
    await waitFor(() => expect(f.group.IgnoreJointDynamicsOnLin).toBe(true));
    expect(f.g.userData.realvirtual.MotionGroup.IgnoreJointDynamicsOnLin).toBe(true);
    await waitFor(() => expect(screen.getAllByTestId('motion-deploy-pending').length).toBeGreaterThan(0));
    await act(async () => { await f.doc.undo(); });
    expect(checkbox().checked).toBe(false); expect(f.group.IgnoreJointDynamicsOnLin).toBe(false);
    expect(f.group.pendingRedeploy).toBe(false);
    await act(async () => { await f.doc.redo(); });
    expect(checkbox().checked).toBe(true); expect(f.group.IgnoreJointDynamicsOnLin).toBe(true);
    expect(f.group.pendingRedeploy).toBe(true);
    await f.deploy(); expect(f.group.pendingRedeploy).toBe(false);
  });

  it('uses the shared boolean editor for an absent value and respects read-only policy', async () => {
    registerMotionComponents();
    const onEdit = vi.fn();
    const view = render(<MotionDeployFieldRenderer value={undefined} fieldName="IgnoreJointDynamicsOnLin" componentType="MotionGroup"
      nodePath="Cell/Motion" viewer={null} signalStore={null} onEdit={onEdit} pendingRedeploy={false} />);
    const checkbox = screen.getByRole('checkbox', { name: 'IgnoreJointDynamicsOnLin' }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(screen.getByText('Takes effect on the next PLC deploy.')).toBeTruthy();
    fireEvent.click(checkbox); expect(onEdit).toHaveBeenCalledWith(true);
    await act(async () => { disposers.push(setViewLockPolicy({ readOnlyInspector: true })); });
    expect(checkbox.disabled).toBe(true); onEdit.mockClear();
    fireEvent.click(checkbox); expect(onEdit).not.toHaveBeenCalled();
    view.unmount();
  });

  it('hides Min, Max and Offset of an axis whose group is a Robot group', () => {
    const f = fixture();
    const view = render(<f.Inspector component={f.axis} />);
    expect(rowLabels()).toEqual(expect.arrayContaining(['Min', 'Max', 'Offset']));
    f.g.userData.realvirtual.MotionGroup.Kind = 'Robot'; f.group.Kind = 'Robot';
    view.unmount(); render(<f.Inspector component={f.axis} />);
    expect(rowLabels()).not.toContain('Min'); expect(rowLabels()).not.toContain('Offset');
  });

  it('drive edits disclose N3 before commit, preserve running limits and track undo/redo until deploy', async () => {
    const f = fixture(true); await f.deploy(); f.scan(2);
    f.store.set('go', true); f.scan(5);
    const kernel = f.runtime.motionKernel(f.path, 'motion')!;
    const captured = f.group.motionConfiguration!.jointDynamics[0].velocity;
    expect(kernel.state).toBe('GroupMoving');
    const view = render(<f.Inspector component={f.drives[0]} />);
    expect(screen.getAllByText('Takes effect on the next PLC deploy (MotionGroup Motion)')).toHaveLength(3);
    expect(screen.queryByTestId('motion-deploy-pending')).toBeNull();
    const drivePath = NodeRegistry.computeNodePath(f.drives[0].node);
    await act(async () => { await f.doc.setField(drivePath, 'Drive', 'TargetSpeed', 10, 20); });
    expect(f.drives[0].TargetSpeed).toBe(10); expect(f.group.pendingRedeploy).toBe(true);
    await waitFor(() => expect(screen.getAllByTestId('motion-deploy-pending')).toHaveLength(3));
    expect(f.group.motionConfiguration!.jointDynamics[0].velocity).toBe(captured);
    f.scan(3); expect(f.runtime.motionKernel(f.path, 'motion')).toBe(kernel); expect(kernel.state).toBe('GroupMoving');
    await act(async () => { await f.doc.undo(); });
    expect(f.drives[0].TargetSpeed).toBe(20); expect(f.group.pendingRedeploy).toBe(false);
    await act(async () => { await f.doc.redo(); });
    expect(f.drives[0].TargetSpeed).toBe(10); expect(f.group.pendingRedeploy).toBe(true);
    f.scan(900); expect(kernel.state).toBe('GroupStandby');
    await f.deploy(); expect(f.group.pendingRedeploy).toBe(false);
    expect(f.group.motionConfiguration!.jointDynamics[0].velocity).toBe(10);
    view.unmount(); render(<f.Inspector component={f.group} />);
    expect(screen.getByText('Joint limits')).toBeTruthy();
    expect(screen.getByText("from the robot's drives")).toBeTruthy();
    expect(screen.queryByText(fieldDisplayLabel('JointVelocity'))).toBeNull();
  });

  it('refuses a dynamics value <= 0 before commit and gates every editor in a read-only inspector', async () => {
    const onEdit = vi.fn();
    const view = render(<MotionDeployFieldRenderer value={120} fieldName="AngularVelocity" componentType="MotionGroup"
      nodePath="Cell/Motion" viewer={null} signalStore={null} onEdit={onEdit} pendingRedeploy />);
    expect(screen.getByTestId('motion-deploy-pending').textContent).toBe('Pending PLC deploy.');
    const input = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '-5' } }); fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.blur(input);
    for (const [value] of onEdit.mock.calls) expect(value as number).toBeGreaterThan(0);
    view.unmount();
    await act(async () => { disposers.push(setViewLockPolicy({ readOnlyInspector: true })); });
    const edits = vi.fn();
    render(<MotionDeployFieldRenderer value="Cartesian" fieldName="Kind" componentType="MotionGroup"
      nodePath="Cell/Motion" viewer={null} signalStore={null} onEdit={edits} pendingRedeploy={false} />);
    const combo = screen.queryByRole('combobox');
    if (combo) {
      expect(combo.getAttribute('aria-disabled')).toBe('true');
      fireEvent.mouseDown(combo); expect(screen.queryByRole('listbox')).toBeNull();
      for (const key of ['ArrowDown', 'Enter', ' ']) fireEvent.keyDown(combo, { key });
      expect(screen.queryByRole('listbox')).toBeNull();
    }
    expect(edits).not.toHaveBeenCalled();
  });

  it('formats the read-only pose row as an ST array literal and shows it only for a RobotIK', async () => {
    await ensureUiMeta();
    expect(poseStLiteral([500, -0, 12.34567, 90, -45.5, 0])).toBe('[500.000, 0.000, 12.346, 90.000, -45.500, 0.000]');
    const f = fixture();
    expect(buildRobotPoseVirtualComponent(f.viewer, NodeRegistry.computeNodePath(f.g))).toBeNull();
    expect(visibleWhen('MotionGroup', 'Kinematics', { Kind: 'Cartesian' })).toBe(false);
    expect(visibleWhen('MotionGroup', 'Kinematics', { Kind: 'Robot' })).toBe(true);
    expect(visibleWhen('MotionGroup', 'WorkObject', { Kind: 'Cartesian' })).toBe(false);
    expect(visibleWhen('MotionGroup', 'WorkObject', { Kind: 'Robot' })).toBe(true);
  });

  it('Kinematics: deploy note and pending mark on its row; edit, undo and redo during a running PTP leave the move alone', async () => {
    const f = fixture(true); await f.deploy(); f.scan(2);
    f.store.set('go', true); f.scan(5);
    const kernel = f.runtime.motionKernel(f.path, 'motion')!;
    expect(kernel.state).toBe('GroupMoving');
    render(<f.Inspector component={f.group} />);
    const row = screen.getByTestId('motion-deploy-ref-Kinematics');
    expect(row.textContent).toContain('Kinematics'); expect(row.textContent).toContain('Takes effect on the next PLC deploy.');
    expect(row.querySelector('[data-testid="motion-deploy-pending"]')).toBeNull();
    const groupPath = NodeRegistry.computeNodePath(f.g), authored = f.g.userData.realvirtual.MotionGroup.Kinematics;
    await act(async () => { await f.doc.setField(groupPath, 'MotionGroup', 'Kinematics', null, authored); });
    expect(f.group.pendingRedeploy).toBe(true);
    await waitFor(() => expect(screen.getByTestId('motion-deploy-ref-Kinematics').querySelector('[data-testid="motion-deploy-pending"]')).not.toBeNull());
    const before = f.jointSetpoint(0); f.scan(5);
    expect(f.runtime.motionKernel(f.path, 'motion')).toBe(kernel); expect(f.jointSetpoint(0)).toBeGreaterThan(before);
    await act(async () => { await f.doc.undo(); });
    expect(f.group.pendingRedeploy).toBe(false);
    await waitFor(() => expect(screen.getByTestId('motion-deploy-ref-Kinematics').querySelector('[data-testid="motion-deploy-pending"]')).toBeNull());
    await act(async () => { await f.doc.redo(); });
    expect(f.group.pendingRedeploy).toBe(true);
    f.scan(600); expect(f.runtime.motionKernel(f.path, 'motion')).toBe(kernel); expect(f.jointSetpoint(0)).toBe(40);
  });

  // plan-2459 4b review finding 4 (inspector-editors 2): schema-derived display defaults, never written.
  it('legacy MotionGroup and MotionTarget data show the PoseConvention and CoordSystem selectors without writing them', async () => {
    const f = fixture(true);
    expect(f.g.userData.realvirtual.MotionGroup.PoseConvention).toBeUndefined();
    const before = JSON.stringify(f.g.userData.realvirtual.MotionGroup);
    render(<f.Inspector component={f.group} />);
    expect(screen.getAllByText(fieldDisplayLabel('PoseConvention')).length).toBeGreaterThan(0);
    expect(JSON.stringify(f.g.userData.realvirtual.MotionGroup)).toBe(before);
    expect(withSeededDefaults('MotionGroup', { Kind: 'Robot' })).toMatchObject({ PoseConvention: 'YUpEulerXYZ' });
    registerMotionTargetComponent(); registerMotionTargetInspector();
    expect(getFieldDescriptor('MotionTarget', 'CoordSystem')).toMatchObject({ type: 'enum', default: 'PCS' });
    const legacy = { Group: null, Variable: 'P_Pick' };
    expect(withSeededDefaults('MotionTarget', legacy)).toMatchObject({ Group: null, Variable: 'P_Pick', CoordSystem: 'PCS' });
    expect(legacy).toEqual({ Group: null, Variable: 'P_Pick' });
  });

  it('renders the Kinematics row only for a Robot group', async () => {
    const cartesian = fixture();
    const view = render(<cartesian.Inspector component={cartesian.group} />);
    expect(screen.queryByTestId('motion-deploy-ref-Kinematics')).toBeNull(); expect(screen.queryByText('Kinematics')).toBeNull();
    view.unmount();
    const robot = fixture(true);
    render(<robot.Inspector component={robot.group} />);
    expect(screen.getByTestId('motion-deploy-ref-Kinematics')).toBeTruthy();
  });

  it('uses the shared Kinematics picker without an active asset context, also read-only', async () => {
    const f = fixture(true);
    setActiveAssetContext(null);
    render(<f.Inspector component={f.group} />);
    const row = within(screen.getByTestId('motion-deploy-ref-Kinematics'));
    expect(await screen.findByRole('button', { name: /^Program: choose / })).toBeTruthy();
    expect(await row.findByRole('button', { name: /^Kinematics: choose / })).toBeTruthy();
    expect(row.getByRole('button', { name: 'Unlink Robot' })).toBeTruthy();
    expect(row.getByRole('group', { name: 'Robot reference' }).getAttribute('data-reference-state')).toBe('resolved');
    expect(screen.getByTestId('motion-deploy-ref-Kinematics').querySelector('.MuiChip-root')).toBeNull();

    await act(async () => { disposers.push(setViewLockPolicy({ readOnlyInspector: true })); });
    // Read-only keeps the same standard row (no legacy link chip), without edit affordances.
    expect(screen.getByTestId('motion-deploy-ref-Kinematics').querySelector('.MuiChip-root')).toBeNull();
    expect(row.getByRole('group', { name: 'Robot reference' })).toBeTruthy();
    const unlink = row.queryByRole('button', { name: 'Unlink Robot' });
    expect(unlink === null || unlink.hasAttribute('disabled')).toBe(true);
    expect(row.getByText('Takes effect on the next PLC deploy.')).toBeTruthy();
  });

  it('selects Kind with the keyboard through the shared selection', async () => {
    const f = fixture(); render(<f.Inspector component={f.group} />);
    const combo = screen.getByRole('combobox', { name: 'Kind' }); combo.focus();
    fireEvent.keyDown(combo, { key: 'ArrowDown' });
    const list = await screen.findByRole('listbox'); fireEvent.keyDown(list, { key: 'End' });
    expect(document.activeElement?.textContent).toBe('Robot');
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    await waitFor(() => expect(f.group.Kind).toBe('Robot'));
    expect(f.doc.ops).toHaveLength(1);
  });

  it('the lazily loaded pose panel appears when its import resolves late and follows a robot moved without any signal change', async () => {
    const f = fixture(true);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const Panel = lazy(async () => { await gate; return import('../src/core/hmi/rv-robot-pose-panel'); });
    const robotPath = NodeRegistry.computeNodePath(f.robotIk!.node);
    render(<Suspense fallback={null}><Panel viewer={f.viewer} nodePath={robotPath} signalStore={f.store} /></Suspense>);
    expect(screen.queryByText('Pose in robot frame')).toBeNull();
    await act(async () => { release(); await gate; });
    const row = () => screen.getByText(/ mm \| /).textContent ?? '';
    await waitFor(() => expect(screen.getByText('Pose in robot frame')).toBeTruthy());
    const first = row();
    f.drives[0].currentPosition = 35; f.drives[0].applyToNode();
    await waitFor(() => expect(row()).not.toBe(first), { timeout: 2000 });
  });
});
