// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useSyncExternalStore } from 'react';
import { Object3D, Scene } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { registerMotionVariableFieldRenderers } from '@rv-private/plugins/plc/rv-motion-variable-field-renderer';
import { RVMotionAxis, RVMotionGroup, registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { RVPlcProgram, registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { MOTION_ERROR } from '@rv-private/plc/rv-motion-kernel';
import { applySchema, resolveComponentRefs, type ComponentContext, type RVComponent } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { smoothMotionRegistry } from '../src/core/engine/rv-smooth-motion-port';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { MotionVariableFieldRenderer } from '../src/core/hmi/rv-motion-variable-field-renderer';
import type { RVViewer } from '../src/core/rv-viewer';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { FakeSmoothMotionProvider } from './_smooth-motion-fakes';

const disposers: (() => void)[] = [];
afterEach(() => {
  cleanup(); setActiveEditTarget(null);
  disposers.splice(0).reverse().forEach(dispose => dispose());
  smoothMotionRegistry.reset(); resetSlotAuthority(); resetProblemsForTests(); vi.restoreAllMocks();
});

const source = `PROGRAM Main
VAR motion : AXES_GROUP_REF; first : AXIS_REF; second : AXIS_REF;
  en : MC_GroupEnable; move : MC_MoveLinearAbsolute;
  add0 : MC_AddAxisToGroup; add1 : MC_AddAxisToGroup;
  p0 : MC_Power; p1 : MC_Power; r0 : MC_ReadActualPosition;
END_VAR
VAR_EXTERNAL go : BOOL; END_VAR
p0(Axis := first, Enable := TRUE); p1(Axis := second, Enable := TRUE);
add0(AxesGroup := motion, Axis := first, Execute := TRUE);
add1(AxesGroup := motion, Axis := second, Execute := TRUE);
en(AxesGroup := motion, Execute := TRUE);
move(AxesGroup := motion, Execute := go, PositionX := 30.0, PositionY := 40.0);
r0(Axis := first, Enable := TRUE);
END_PROGRAM`;

/** Real document history, schema reapply, compiler and motion runtime; no renderer or write mocks. */
function fixture(code = source) {
  localStorage.clear(); registerMotionComponents(); registerPlcProgramComponent(); registerMotionVariableFieldRenderers();
  smoothMotionRegistry.register(new FakeSmoothMotionProvider());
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
  const program = attach(p, 'PLCProgram', new RVPlcProgram(p));
  const g = node(scene, 'Motion'); g.userData.realvirtual.MotionGroup = {
    Program: { type: 'ComponentReference', address: '#program', componentType: 'PLCProgram' }, Variable: 'motion',
    Velocity: 40, Acceleration: 200, Deceleration: 80, Jerk: 800,
  };
  const group = attach(g, 'MotionGroup', new RVMotionGroup(g));
  const axes = ['Y', 'X'].map((name, index) => {
    const a = node(g, `Axis${name}`), signal = node(scene, `Setpoint${name}`);
    a.userData.realvirtual.MotionAxis = { Name: name, Variable: ['first', 'second'][index],
      Setpoint: { type: 'ComponentReference', address: `#setpoint${name.toLowerCase()}`, componentType: 'PLCOutputFloat' } };
    store.register(`Setpoint${name}`, NodeRegistry.computeNodePath(signal), 0, 'PLCOutputFloat');
    return attach(a, 'MotionAxis', new RVMotionAxis(a));
  });
  store.register('go', 'Cell/go', false, 'PLCInputBool');
  for (const component of components) {
    resolveComponentRefs(component as unknown as Record<string, unknown>, registry); component.init(context);
  }
  group.onSceneReady(context);
  const runtime = new RVPlcRuntime(store); runtime.setMotionScene(scene, registry);
  const path = NodeRegistry.computeNodePath(p), runner = runtime.ensure(path, 'Main');
  const viewer = { scene, registry, signalStore: store, currentModelRoot: scene, simTime: 0,
    drives: [], transportManager: null, markRenderDirty() {}, markShadowsDirty() {}, emit() {},
    on: () => () => {}, getPlugin: () => undefined, selectionManager: { select() {} },
  } as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer);
  disposers.push(() => { doc.dispose(); runtime.dispose(); components.reverse().forEach(component => component.dispose?.()); });
  setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc,
    setField: (...args) => doc.setField(...args), unsetField: (...args) => doc.unsetField(...args),
    withTransaction: (label, fn) => doc.withTransaction(label, fn) });
  const commit = vi.fn();
  function Inspector({ component, readOnlyLive = false, refusal }: { component: RVMotionAxis | RVMotionGroup; readOnlyLive?: boolean; refusal?: string }) {
    useSyncExternalStore(doc.subscribe, doc.getSnapshot);
    const type = component instanceof RVMotionAxis ? 'MotionAxis' : 'MotionGroup';
    const nodePath = NodeRegistry.computeNodePath(component.node);
    return <ComponentSection nodePath={nodePath} componentType={type}
      data={{ Variable: component.node.userData.realvirtual[type].Variable }}
      overriddenFields={new Set(['Variable'])} consumedOnly readOnlyLive={readOnlyLive}
      viewer={viewer} signalStore={store} onFieldEdit={(field, value) => {
        commit(field, value);
        void doc.setField(nodePath, type, field, value, component.node.userData.realvirtual[type][field]);
      }} onFieldReset={field => doc.unsetField(nodePath, type, field, component.node.userData.realvirtual[type][field])}
      onResetComponent={() => {}}
      getFieldEditState={refusal ? () => ({ kind: 'error', reason: refusal, revision: 1 }) : undefined} />;
  }
  const scan = (count = 1) => {
    for (let i = 0; i < count; i++) { runner.step(); runtime.stepMotion(1 / 60); expect(runner.lastError).toBeNull(); }
  };
  const deploy = async () => { expect(await runner.deploy(p.userData.realvirtual.PLCProgram.Code)).toEqual([]); };
  return { scene, node, program, group, axes, registry, store, viewer, doc, runtime, path, runner, Inspector, commit, scan, deploy };
}

async function choose(label: string, option: string) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: label }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
}

describe('Motion variable inspector renderers', () => {
  it('offers AXIS_REF handles for a single-axis group and allows unbinding and rebinding', async () => {
    const f = fixture('PROGRAM Main VAR first, second : AXIS_REF; motion : AXES_GROUP_REF; END_VAR END_PROGRAM');
    f.axes[1].node.removeFromParent();
    f.group.Variable = 'first'; f.group.node.userData.realvirtual.MotionGroup.Variable = 'first';
    f.axes[0].Variable = ''; f.axes[0].node.userData.realvirtual.MotionAxis.Variable = '';
    render(<f.Inspector component={f.group} />);
    expect(screen.getByRole('combobox', { name: /variable$/ }).textContent).toBe('first');
    expect(screen.queryByTestId('motion-variable-missing')).toBeNull();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /variable$/ }));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['(unbound)', 'first', 'second', 'motion']);
    // Keep both edits inside the document's coalescing window, independent of machine speed.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    fireEvent.click(screen.getByRole('option', { name: '(unbound)' }));
    await waitFor(() => expect(f.group.Variable).toBe(''));
    expect(f.commit).toHaveBeenNthCalledWith(1, 'Variable', '');
    expect(f.doc.ops).toHaveLength(1);
    await choose('Motion group variable', 'first');
    await waitFor(() => expect(f.group.Variable).toBe('first'));
    expect(screen.queryByTestId('motion-variable-missing')).toBeNull();
    expect(f.commit).toHaveBeenNthCalledWith(2, 'Variable', 'first');
    expect(f.commit).toHaveBeenCalledTimes(2);
    expect(f.doc.ops).toHaveLength(1);
  });

  it('excludes AXIS_REF handles from a group with multiple axes', () => {
    const f = fixture(); render(<f.Inspector component={f.group} />);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /variable$/ }));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['(unbound)', 'motion']);
  });

  it.each(['axis', 'group'] as const)('offers only the bound program %s handles and discloses the lifecycle before editing', async kind => {
    const f = fixture();
    const unrelated = f.node(f.scene, 'OtherProgram');
    unrelated.userData.realvirtual.PLCProgram = { Code: 'PROGRAM Other VAR foreign : AXIS_REF; END_VAR END_PROGRAM' };
    render(<f.Inspector component={kind === 'axis' ? f.axes[0] : f.group} />);
    expect(fieldRendererRegistry.isValueEditor(kind === 'axis' ? 'MotionAxis' : 'MotionGroup', 'Variable')).toBe(true);
    expect(screen.getByText(kind === 'axis' ? 'Takes effect on the next PLC deploy.' : 'Stops the running motion task.')).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /variable$/ }));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(kind === 'axis'
      ? ['(unbound)', 'first', 'second'] : ['(unbound)', 'motion']);
    expect(f.commit).not.toHaveBeenCalled(); expect(f.doc.ops).toHaveLength(0);
  });

  it('keeps an undeclared stored value visible, and restores its warning with document undo/redo', async () => {
    const f = fixture(source.replace('first : AXIS_REF;', 'renamed : AXIS_REF;').replaceAll(':= first', ':= renamed'));
    render(<f.Inspector component={f.axes[0]} />);
    expect(screen.getByRole('combobox', { name: /variable$/ }).textContent).toContain('first (not declared)');
    expect(screen.getByTestId('motion-variable-missing').textContent).toContain('AXIS_REF');
    expect(f.axes[0].Variable).toBe('first'); expect(f.doc.ops).toHaveLength(0);
    await choose('Motion axis variable', 'renamed');
    await waitFor(() => expect(f.axes[0].Variable).toBe('renamed'));
    expect(f.doc.ops).toHaveLength(1); expect(screen.queryByTestId('motion-variable-missing')).toBeNull();
    await act(() => f.doc.undo());
    expect(f.axes[0].Variable).toBe('first'); expect(screen.getByTestId('motion-variable-missing')).toBeTruthy();
    await act(() => f.doc.redo());
    expect(f.axes[0].Variable).toBe('renamed'); expect(screen.queryByTestId('motion-variable-missing')).toBeNull();
  });

  it('marks an undeclared group name without changing it and reports write refusals beside the standard row', () => {
    const f = fixture('PROGRAM Main VAR renamed : AXES_GROUP_REF; END_VAR END_PROGRAM');
    render(<f.Inspector component={f.group} refusal="The document is locked." />);
    expect(screen.getByRole('combobox', { name: /variable$/ }).textContent).toContain('motion (not declared)');
    expect(screen.getByTestId('motion-variable-missing').textContent).toContain('AXES_GROUP_REF');
    const row = screen.getByRole('combobox', { name: /variable$/ }).closest<HTMLElement>('[data-rv-button-id]')!;
    expect(within(row).getByTestId('variant-field-error').textContent).toBe('The document is locked.');
    expect(f.group.Variable).toBe('motion'); expect(f.commit).not.toHaveBeenCalled();
  });

  it('compares IEC names without case normalization or a write on opening', () => {
    const f = fixture(source.replace('first : AXIS_REF;', 'FIRST : AXIS_REF;'));
    render(<f.Inspector component={f.axes[0]} />);
    expect(screen.queryByTestId('motion-variable-missing')).toBeNull();
    expect(screen.getByRole('combobox', { name: /variable$/ }).textContent).toBe('first'); expect(f.doc.ops).toHaveLength(0);
  });

  it('offers an omitted Variable using its schema default without writing to an older document', () => {
    const f = fixture(); delete f.axes[0].node.userData.realvirtual.MotionAxis.Variable;
    render(<ComponentSection nodePath={NodeRegistry.computeNodePath(f.axes[0].node)} componentType="MotionAxis"
      data={{}} overriddenFields={new Set()} consumedOnly viewer={f.viewer} signalStore={f.store}
      onFieldEdit={f.commit} onFieldReset={() => {}} onResetComponent={() => {}} />);
    expect(screen.getByRole('combobox', { name: 'Motion axis variable' }).textContent).toBe('(unbound)');
    expect(f.axes[0].node.userData.realvirtual.MotionAxis).not.toHaveProperty('Variable');
    expect(f.doc.ops).toHaveLength(0); expect(f.commit).not.toHaveBeenCalled();
  });

  it('refreshes candidates when the bound program source changes on another node', async () => {
    const f = fixture(); render(<f.Inspector component={f.axes[0]} />);
    const next = source.replaceAll('first', 'renamed');
    await act(() => f.doc.setFieldAwaited(f.path, 'PLCProgram', 'Code', next, source));
    await waitFor(() => expect(screen.getByTestId('motion-variable-missing')).toBeTruthy());
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /variable$/ }));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['(unbound)', 'renamed', 'second', 'first (not declared)']);
    expect(f.axes[0].Variable).toBe('first'); expect(f.commit).not.toHaveBeenCalled();
  });

  it('compiles against active model libraries and refreshes when a library becomes available', async () => {
    const code = 'PROGRAM Main VAR motion : AXES_GROUP_REF; first : AXIS_REF; n : INT; END_VAR n := Twice(x := 2); END_PROGRAM';
    const f = fixture(code); render(<f.Inspector component={f.axes[0]} />);
    expect(screen.getByText('Program handles are unavailable until the bound program compiles.')).toBeTruthy();
    expect(screen.queryByTestId('motion-variable-missing')).toBeNull();
    const lib = f.node(f.scene, 'Library'); lib.userData.realvirtual.PLCLibrary = {
      Name: 'Functions', Active: true,
      Code: 'FUNCTION Twice : INT VAR_INPUT x : INT; END_VAR Twice := x * 2; END_FUNCTION',
    };
    await waitFor(() => expect(screen.queryByText('Program handles are unavailable until the bound program compiles.')).toBeNull());
    expect(screen.getByRole('combobox', { name: /variable$/ }).textContent).toBe('first');
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /variable$/ }));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['(unbound)', 'first']);
    expect(f.doc.ops).toHaveLength(0);
  });

  it.each(['axis', 'group'] as const)('honors the read-only-live gate for %s including keyboard and reset paths', kind => {
    const f = fixture(); render(<f.Inspector component={kind === 'axis' ? f.axes[0] : f.group} readOnlyLive />);
    expect(screen.queryByRole('combobox')).toBeNull(); expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'reset Variable to default' })).toBeNull();
    fireEvent.keyDown(screen.getByText(kind === 'axis' ? 'first' : 'motion'), { key: 'Enter' });
    expect(f.commit).not.toHaveBeenCalled(); expect(f.doc.ops).toHaveLength(0);
  });

  it('disables the shared editor when no row commit callback is available', () => {
    render(<MotionVariableFieldRenderer value="first" componentType="MotionAxis" fieldName="Variable" nodePath="Cell/Axis"
      viewer={null} signalStore={null} candidates={['first', 'second']} pendingRedeploy={false} />);
    const combo = screen.getByRole('combobox', { name: /variable$/ }); expect(combo.getAttribute('aria-disabled')).toBe('true');
    fireEvent.mouseDown(combo); expect(screen.queryByRole('listbox')).toBeNull();
    for (const key of ['ArrowDown', 'ArrowUp', 'Enter', ' ']) {
      fireEvent.keyDown(combo, { key }); expect(screen.queryByRole('listbox')).toBeNull();
    }
  });

  it('blocks a selection when the inspector becomes restricted with the menu already open', async () => {
    const f = fixture(); render(<f.Inspector component={f.axes[0]} />);
    const combo = screen.getByRole('combobox', { name: /variable$/ }); fireEvent.mouseDown(combo);
    await act(async () => { disposers.push(setViewLockPolicy({ readOnlyInspector: true })); });
    expect(combo.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(screen.getByRole('option', { name: 'second' }));
    expect(f.axes[0].Variable).toBe('first'); expect(f.commit).not.toHaveBeenCalled(); expect(f.doc.ops).toHaveLength(0);
  });

  it('opens, navigates and commits the shared selection with the keyboard', async () => {
    const f = fixture(); render(<f.Inspector component={f.axes[0]} />);
    const combo = screen.getByRole('combobox', { name: 'Motion axis variable' }); combo.focus();
    fireEvent.keyDown(combo, { key: 'ArrowDown' });
    const list = await screen.findByRole('listbox'); fireEvent.keyDown(list, { key: 'End' });
    expect(document.activeElement?.textContent).toBe('second');
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    await waitFor(() => expect(f.axes[0].Variable).toBe('second'));
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('Variable', 'second'); expect(f.doc.ops).toHaveLength(1);
  });
});

describe('Motion variable edits during motion through the inspector document path', () => {
  it('deploys another program against accepted axis bindings and preserves the task on a refused own redeploy', async () => {
    const f = fixture(); await f.deploy(); await f.runner.run(); f.scan(2);
    const kernel = f.runtime.motionKernel(f.path, 'motion')!;
    f.store.set('go', true); f.scan(5);
    const stop = vi.spyOn(kernel, 'lifecycleStop');
    f.axes[0].Variable = 'missing'; f.axes[0].reapplyConfig();
    expect(f.group.pendingRedeploy).toBe(true);
    const otherNode = f.node(f.scene, 'OtherProgram');
    const otherSource = 'PROGRAM Other VAR count : INT; END_VAR count := count + 1; END_PROGRAM';
    otherNode.userData.realvirtual.PLCProgram = { Code: otherSource, Active: true };
    f.registry.register('PLCProgram', NodeRegistry.computeNodePath(otherNode), { node: otherNode });
    const other = f.runtime.ensure(NodeRegistry.computeNodePath(otherNode), 'Other');
    expect(await other.deploy(otherSource)).toEqual([]);
    expect(f.runtime.motionHandle(f.path, 'first')).toEqual({ kernel, axis: 0 });
    expect(f.runtime.motionHandle(f.path, 'second')).toEqual({ kernel, axis: 1 });
    expect(f.runtime.motionKernel(f.path, 'motion')).toBe(kernel);
    const conflicting = `PROGRAM Other VAR_EXTERNAL output : LREAL; (* @signal: SetpointY *) END_VAR
      output := 99.0; END_PROGRAM`;
    expect((await other.deploy(conflicting)).some(d => /writer conflict|both write/.test(d.message))).toBe(true);
    expect(f.runtime.motionHandle(f.path, 'first')).toEqual({ kernel, axis: 0 });
    expect(kernel.state).toBe('GroupMoving');
    const before = f.store.getFloat('SetpointY'); f.scan(2);
    expect(f.store.getFloat('SetpointY')).toBeGreaterThan(before);
    expect((await f.runner.deploy(source)).some(d => d.severity === 'error')).toBe(true);
    expect(getProblems().some(p => p.id.endsWith(':deploy-axis-variable'))).toBe(true);
    expect(f.runner.state).toBe('running'); expect(f.runner.lastError).toBeNull();
    expect(f.runtime.motionHandle(f.path, 'first')).toEqual({ kernel, axis: 0 });
    expect(stop).not.toHaveBeenCalled();
    f.scan(100); expect(f.runner.watch().get('move.Done')).toBe(true);
    expect(f.store.getFloat('SetpointY')).toBe(40);
    // The same task remains usable for a subsequent command after both deploy attempts.
    f.store.set('go', false); f.scan(2);
    const id = kernel.moveLinearAbsolute({ x: 10, y: 20, z: 0, velocity: 40,
      acceleration: 200, deceleration: 80, jerk: 800, bufferMode: 0 });
    f.scan(100); expect(kernel.command(id)?.status).toBe('done');
    expect(f.store.getFloat('SetpointY')).toBe(20); expect(f.group.pendingRedeploy).toBe(true);
  });

  it('reapplies edit/undo/redo while preserving the moving task and applies the swapped handles only at deploy', async () => {
    const f = fixture(); await f.deploy(); f.scan(2);
    const kernel = f.runtime.motionKernel(f.path, 'motion')!;
    f.store.set('go', true); f.scan(5);
    const stop = vi.spyOn(kernel, 'lifecycleStop'), reapply = vi.spyOn(f.group, 'reapplyConfig');
    const ui = render(<f.Inspector component={f.axes[0]} />);
    expect(screen.getByText('Takes effect on the next PLC deploy.')).toBeTruthy();
    await choose('Motion axis variable', 'second');
    await waitFor(() => expect(f.group.pendingRedeploy).toBe(true));
    expect(reapply).toHaveBeenCalled(); expect(screen.getByText('Pending PLC deploy.')).toBeTruthy();
    const before = f.store.getFloat('SetpointY');
    f.scan(2); expect(f.store.getFloat('SetpointY')).toBeGreaterThan(before);
    await act(() => f.doc.undo());
    expect(f.axes[0].Variable).toBe('first'); expect(f.group.pendingRedeploy).toBe(false);
    expect(screen.queryByText('Pending PLC deploy.')).toBeNull(); f.scan(2);
    await act(() => f.doc.redo());
    expect(f.axes[0].Variable).toBe('second'); expect(f.group.pendingRedeploy).toBe(true); f.scan(2);
    expect(stop).not.toHaveBeenCalled();
    expect(f.runtime.motionHandle(f.path, 'first')).toEqual({ kernel, axis: 0 });
    expect(f.runner.watch().get('move.Active')).toBe(true); expect(f.runner.watch().get('move.CommandAborted')).toBe(false);
    expect(getProblems()).toEqual([]);
    ui.rerender(<f.Inspector component={f.axes[1]} />); await choose('Motion axis variable', 'first');
    f.scan(100); expect(f.runner.watch().get('move.Done')).toBe(true);
    expect(f.runner.watch().get('r0.Position')).toBe(40);
    f.store.set('go', false); f.scan(2); await f.deploy(); f.scan(2);
    expect(f.group.pendingRedeploy).toBe(false);
    await waitFor(() => expect(screen.queryByText('Pending PLC deploy.')).toBeNull());
    expect(screen.getByText('Takes effect on the next PLC deploy.')).toBeTruthy();
    const next = f.runtime.motionKernel(f.path, 'motion')!; expect(next).not.toBe(kernel);
    expect(f.runtime.motionHandle(f.path, 'first')).toEqual({ kernel: next, axis: 1 });
    expect(f.runner.watch().get('r0.Position')).toBe(30);
  });

  it('discloses the group stop before commit and retains the existing immediate stop on the next scan', async () => {
    const f = fixture(); await f.deploy(); f.scan(2); f.store.set('go', true); f.scan(5);
    const kernel = f.runtime.motionKernel(f.path, 'motion')!, stop = vi.spyOn(kernel, 'lifecycleStop');
    render(<f.Inspector component={f.group} />);
    expect(screen.getByText('Stops the running motion task.')).toBeTruthy(); expect(stop).not.toHaveBeenCalled();
    await choose('Motion group variable', '(unbound)');
    await waitFor(() => expect(f.group.Variable).toBe('')); f.scan();
    expect(stop).toHaveBeenCalledWith('cold'); expect(f.runtime.motionHandle(f.path, 'first')).toBeNull();
    expect(f.runner.watch().get('r0.ErrorID')).toBe(MOTION_ERROR.BINDING);
    expect(f.group.pendingRedeploy).toBe(false);
    await act(() => f.doc.undo()); expect(f.group.Variable).toBe('motion');
    expect(screen.getByRole('combobox', { name: /variable$/ }).textContent).toBe('motion');
    await act(() => f.doc.redo()); expect(f.group.Variable).toBe('');
    expect(screen.getByText('Stops the running motion task.')).toBeTruthy();
    f.scan(100); expect(kernel.atStandstill).toBe(true); expect(f.store.getFloat('SetpointY')).toBeLessThan(40);
  });
});
