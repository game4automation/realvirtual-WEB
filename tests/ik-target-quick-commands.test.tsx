// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { authoringRailFixture } from './helpers/external-axis-authoring-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { getProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { IKTargetEditPlugin } from '../src/plugins/ik-target-edit-plugin';
import { robotEditorRig, type EditorProbe } from './helpers/robot-point-editor-rig';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { popoverContentRegistry } from '../src/core/hmi/popover-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { acquireRunLease } from '../src/core/hmi/rv-run-lease';
import { enqueueDocumentEdit, whenDocumentSettled } from '../src/core/hmi/rv-bind-queue';
import '../src/core/hmi/IKTargetQuickEdit';

vi.mock('../src/hooks/use-viewer', () => ({ useOptionalViewer: () => null }));
const disposers: Array<() => void> = [];
afterEach(() => {
  cleanup(); ikEditStore.clear(); setActiveAssetContext(null); setActiveEditTarget(null);
  disposers.splice(0).reverse().forEach(f => f()); releaseAllAxes();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});
async function fixture(toolbar: boolean) {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo', ...(toolbar ? ['robot.pointToolbar'] : [])]);
  const f = await authoringRailFixture(false, 'Fixed'); disposers.push(f.boot.h.dispose);
  await f.viewer.features.ensure('robot-quick-program', 'command:ik.target.set');
  const doc = scratchAssetDocument(f.viewer, 'Quick edits'); disposers.push(() => doc.dispose());
  setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc, setField() {}, unsetField() {}, withTransaction: doc.withTransaction.bind(doc) });
  setActiveAssetContext({ viewer: f.viewer, doc });
  vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue({ kind: 'folder', writable: true } as ProjectBackend);
  await commandRegistry.preload(['ik.target.set', 'ik.target.setInterpolation', 'ik.target.solve']);
  const plugin = new IKTargetEditPlugin(); f.viewer.use(plugin); await f.viewer.whenSceneReady();
  f.viewer.selectionManager.select(f.nodePath);
  const probe = plugin as unknown as EditorProbe;
  probe.activate(probe.candidates.find(c => c.target === f.target)!);
  const Content = popoverContentRegistry.get('ik-target')!;
  render(<ThemeProvider theme={rvDarkTheme}><Content /></ThemeProvider>);
  const execute = vi.spyOn(commandRegistry, 'execute');
  return { ...f, doc, execute, probe };
}

it.each([false, true])('numeric pose and Align dispatch one command and one undo per commit (toolbar: %s)', async toolbar => {
  const f = await fixture(toolbar), before = f.target.node.position.toArray();
  const input = screen.getByLabelText('Pos (mm) X') as HTMLInputElement;
  const value = Number(input.value) + 12;
  fireEvent.change(input, { target: { value: String(value) } });
  expect(f.doc.document.opCount).toBe(0); expect(f.execute).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.blur(input);
  await waitFor(() => expect(ikEditStore.getSnapshot()?.poseMm[0]).toBe(value));
  expect(f.execute.mock.calls.filter(c => c[0] === 'ik.target.set')).toHaveLength(1);
  expect(f.doc.document.opCount).toBe(1);
  await act(async () => { await f.doc.undo(); });
  expect(f.target.node.position.toArray()).toEqual(before);
  expect(f.doc.document.opCount).toBe(0);
  const rotation = screen.getByLabelText('Rot (\u00b0) X') as HTMLInputElement;
  const rotationValue = Number(rotation.value) + 15;
  fireEvent.change(rotation, { target: { value: String(rotationValue) } }); fireEvent.blur(rotation);
  await waitFor(() => expect(ikEditStore.getSnapshot()?.poseDeg[0]).toBe(rotationValue));
  expect(f.execute.mock.calls.filter(c => c[0] === 'ik.target.set')).toHaveLength(2);
  expect(f.doc.document.opCount).toBe(1);
  await act(async () => { await f.doc.undo(); }); expect(f.doc.document.opCount).toBe(0);
  fireEvent.click(screen.getByRole('button', { name: 'World' }));
  await waitFor(() => expect(f.doc.document.opCount).toBe(1));
  expect(f.execute.mock.calls.filter(c => c[0] === 'ik.target.set')).toHaveLength(3);
  await act(async () => { await f.doc.undo(); }); expect(f.doc.document.opCount).toBe(0);
}, 180_000);

it.each([false, true])('Unsynced and scalar parameters use commands, one undo and no action buttons when gated (toolbar: %s)', async toolbar => {
  const f = await fixture(toolbar);
  for (const name of ['+ before', '+ after', 'Delete']) expect(!!screen.queryByRole('button', { name })).toBe(!toolbar);
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Interpolation' }));
  fireEvent.click(screen.getByRole('option', { name: 'PointToPointUnsynced' }));
  await waitFor(() => expect(ikEditStore.getSnapshot()?.interpolation).toBe('PointToPointUnsynced'));
  expect(f.execute).toHaveBeenCalledWith('ik.target.setInterpolation', expect.objectContaining({ targetPath: f.nodePath, mode: 'PointToPointUnsynced' }), expect.anything());
  expect(f.doc.document.opCount).toBe(1);
  await act(async () => { await f.doc.undo(); }); expect(f.doc.document.opCount).toBe(0);
  const speed = screen.getByLabelText('Speed');
  fireEvent.change(speed, { target: { value: '0.5' } }); fireEvent.blur(speed);
  await waitFor(() => expect(ikEditStore.getSnapshot()?.speedToTarget).toBe(0.5));
  expect(f.doc.document.opCount).toBe(1);
  expect(f.execute).toHaveBeenCalledWith('ik.target.set', expect.objectContaining({ fieldsJson: JSON.stringify({ SpeedToTarget: 0.5 }) }), expect.anything());
  await act(async () => { await f.doc.undo(); }); expect(f.doc.document.opCount).toBe(0);
}, 180_000);

it('a refused numeric commit restores its draft, retains focus, shows the reason and writes no history', async () => {
  const f = await fixture(true), before = f.target.node.position.toArray();
  const lease = acquireRunLease(f.doc.id, 'Refusal test')!; disposers.push(() => lease.release());
  expect(commandRegistry.enabled('ik.target.set', { targetPath: f.nodePath }, f.viewer)).toEqual({ reason: 'experiment-running' });
  const input = screen.getByLabelText('Pos (mm) X') as HTMLInputElement, value = input.value;
  input.focus(); fireEvent.change(input, { target: { value: String(Number(value) + 20) } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect((await screen.findByRole('alert')).textContent).toBe('experiment-running');
  await waitFor(() => expect(input.value).toBe(value));
  expect(document.activeElement).toBe(input);
  expect(f.target.node.position.toArray()).toEqual(before); expect(f.doc.document.opCount).toBe(0);
}, 180_000);

it('visibly refuses a second pending commit without clearing another field draft or dropping its revision', async () => {
  const f = await fixture(true);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const held = enqueueDocumentEdit(f.doc.document, () => gate);
  disposers.push(release);
  const pose = screen.getByLabelText('Pos (mm) X') as HTMLInputElement;
  fireEvent.change(pose, { target: { value: String(Number(pose.value) + 5) } });
  fireEvent.keyDown(pose, { key: 'Enter' });
  const wait = screen.getByLabelText('Wait (s)') as HTMLInputElement;
  fireEvent.change(wait, { target: { value: '12.' } });
  const speed = screen.getByLabelText('Speed') as HTMLInputElement, speedBefore = speed.value;
  fireEvent.change(speed, { target: { value: '0.25' } }); fireEvent.keyDown(speed, { key: 'Enter' });
  const error = await screen.findByRole('alert');
  expect(error.textContent).toBe('Wait for the current point edit to finish');
  expect(error.parentElement?.contains(speed)).toBe(true);
  await waitFor(() => expect(speed.value).toBe(speedBefore));
  expect(wait.value).toBe('12.'); expect(f.target.WaitForSeconds).toBe(0);
  const revisions: Array<number | undefined> = [];
  const off = ikEditStore.subscribe(() => revisions.push(ikEditStore.getSnapshot()?.editRevision));
  release(); await act(async () => { await held; await whenDocumentSettled(f.doc); }); off();
  expect(revisions.length).toBeGreaterThan(0);
  expect(revisions.every(revision => revision === 1)).toBe(true);
  expect(wait.value).toBe('12.');
  expect(f.execute.mock.calls.filter(c => c[0] === 'ik.target.set')).toHaveLength(1);
  expect(f.doc.document.opCount).toBe(1);
}, 180_000);

it('reports an unavailable target as a field refusal instead of silently dropping the edit', async () => {
  const f = await fixture(true), pathOf = f.registry.getPathForNode.bind(f.registry);
  vi.spyOn(f.registry, 'getPathForNode').mockImplementation(node => node === f.target.node ? null : pathOf(node));
  const input = screen.getByLabelText('Speed') as HTMLInputElement, before = input.value;
  fireEvent.change(input, { target: { value: '0.25' } }); fireEvent.keyDown(input, { key: 'Enter' });
  expect((await screen.findByRole('alert')).textContent).toBe('The point is unavailable');
  await waitFor(() => expect(input.value).toBe(before));
  expect(f.execute).not.toHaveBeenCalled(); expect(f.doc.document.opCount).toBe(0);
}, 180_000);

it('keeps limit-rejected window poses with empty AxisPos while the default MCP set still refuses them', async () => {
  const f = await fixture(true), node = f.target.node;
  const angles = f.target.AxisPos.map((v, i) => i === 0 ? 45 : v);
  Object.assign(f.robot.getAxisDrives()[0], { UseLimits: true, LowerLimit: -5, UpperLimit: 5 });
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
    solveCobot: () => [{ angles, reachable: true }] });
  const before = node.position.toArray(), input = screen.getByLabelText('Pos (mm) X') as HTMLInputElement;
  const next = Number(input.value) + 10;
  for (const storeUnreachablePose of [undefined, true]) {
    const prepared = await commandRegistry.prepare('ik.target.set', commandRegistry.captureContext(f.viewer),
      { targetPath: f.nodePath, allowUnreachable: true, storeUnreachablePose }, f.viewer);
    expect(prepared).toMatchObject({ ok: true });
    if (!prepared.ok) throw new Error(prepared.reason);
    if (storeUnreachablePose) expect(prepared.args).toHaveProperty('storeUnreachablePose', true);
    else expect(prepared.args).not.toHaveProperty('storeUnreachablePose');
  }
  const strict = await commandRegistry.execute('ik.target.set', { targetPath: f.nodePath,
    positionJson: JSON.stringify([next / 1000, node.matrixWorld.elements[13], node.matrixWorld.elements[14]]), allowUnreachable: true },
  { viewer: f.viewer, origin: 'mcp' });
  expect(strict).toMatchObject({ ok: true, value: { ok: false, changed: false, reachable: false } });
  expect(node.position.toArray()).toEqual(before); expect(f.doc.document.opCount).toBe(0);
  fireEvent.change(input, { target: { value: String(next) } }); fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(ikEditStore.getSnapshot()?.poseMm[0]).toBe(next));
  expect(f.target.AxisPos).toEqual([]); expect(ikEditStore.getSnapshot()?.reachable).toBe(false);
  expect(f.doc.document.opCount).toBe(1);
  await act(async () => { await f.doc.undo(); }); expect(node.position.toArray()).toEqual(before);
}, 180_000);

it('the legacy stepper dispatches an absolute solve index and creates one undo step', async () => {
  const f = await fixture(false);
  const angles = [...f.target.AxisPos], other = angles.map((v, i) => i === 0 ? v + 10 : v);
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false,
    solvePieper: () => [], solveCobot: () => [angles, other].map(a => ({ angles: a, reachable: true })) });
  act(() => f.probe.activate(f.probe.candidates.find(c => c.target === f.target)!));
  fireEvent.click(screen.getByRole('button', { name: 'Next IK configuration' }));
  await waitFor(() => expect(f.doc.document.opCount).toBe(1));
  expect(f.execute).toHaveBeenCalledWith('ik.target.solve', expect.objectContaining({ targetPath: f.nodePath, solutionIndex: 1 }), expect.anything());
  expect(f.target.AxisPos).toEqual(other);
  await act(async () => { await f.doc.undo(); }); expect(f.target.AxisPos).toEqual(angles);
}, 180_000);

it('keeps the legacy window interpolation route live without a document, including Unsynced', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']);
  const r = robotEditorRig(); disposers.push(r.dispose);
  const { target } = r.robots[0];
  Object.assign(r.viewer, { markRenderDirty() {}, markShadowsDirty() {} });
  vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
  await commandRegistry.preload(['ik.target.setInterpolation']);
  r.select(r.registry.getPathForNode(target.node)!);
  const Content = popoverContentRegistry.get('ik-target')!;
  render(<ThemeProvider theme={rvDarkTheme}><Content /></ThemeProvider>);
  const execute = vi.spyOn(commandRegistry, 'execute');
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Interpolation' }));
  fireEvent.click(screen.getByRole('option', { name: 'PointToPointUnsynced' }));
  await waitFor(() => expect(target.InterpolationToTarget).toBe('PointToPointUnsynced'));
  expect(target.node.userData.realvirtual.IKTarget.InterpolationToTarget).toBe('PointToPointUnsynced');
  expect(ikEditStore.getSnapshot()?.interpolation).toBe('PointToPointUnsynced');
  expect(execute).toHaveBeenCalledWith('ik.target.setInterpolation', expect.objectContaining({ mode: 'PointToPointUnsynced' }), expect.anything());
  expect(robotTools.current).toBeDefined();
});
