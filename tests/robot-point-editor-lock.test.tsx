// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import '../src/core/hmi/IKTargetQuickEdit';
import { AnchoredPopover } from '../src/core/hmi/AnchoredPopover';
import { popoverContentRegistry, popoverStore } from '../src/core/hmi/popover-store';
import { ikEditStore, type IKEditActive, type IKEditController } from '../src/core/hmi/ik-edit-store';
import { TOOL_PANEL_SURFACE_SX } from '../src/core/hmi/tool-button-surface';
import { ToolbarPopover } from '../src/core/hmi/ToolbarPopover';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { BOTTOM_BAR_HEIGHT, FLOATING_TOP_MARGIN, TITLE_BAR_HEIGHT } from '../src/core/hmi/layout-constants';
import { setCustomBranding } from '../src/core/hmi/branding-store';
import { projectPointToScreen } from '../src/core/hmi/tooltip/tooltip-utils';
import { getUIZoom } from '../src/core/hmi/visual-settings-store';
import { externalAxisHooks, setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import { targetEdit } from '../src/core/hmi/rv-ik-target-edit-external';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { Object3D } from 'three';

vi.mock('../src/hooks/use-viewer', () => ({ useViewer: () => ({}), useOptionalViewer: () => null }));
vi.mock('../src/core/hmi/tooltip/tooltip-utils', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/hmi/tooltip/tooltip-utils')>(),
  projectPointToScreen: vi.fn(),
}));
vi.mock('../src/core/hmi/visual-settings-store', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/hmi/visual-settings-store')>(),
  getUIZoom: vi.fn(() => 1),
}));
const documentState = vi.hoisted(() => ({ store: null as RvDocument | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => documentState.store }));

beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']));
const disposers: Array<() => void> = [];
afterEach(() => {
  cleanup(); disposers.splice(0).reverse().forEach(dispose => dispose());
  documentState.store?.dispose(); documentState.store = null;
  releaseAllAxes(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  ikEditStore.clear(); popoverStore.hide(); setCustomBranding(null);
  vi.unstubAllGlobals(); vi.restoreAllMocks();
  vi.mocked(getUIZoom).mockReturnValue(1);
});

function liveEditorFixture() {
  // The shared rig installs an EventTarget window only for its Node callers.
  // Keep the real browser window throughout setup, React mounting and gesture
  // listener creation; Chromium's window global cannot be redefined by a stub.
  const rig = robotEditorRig();
  disposers.push(rig.dispose);
  documentState.store = new RvDocument({ id: 'point-display', name: 'Point display', mode: 'scene',
    executor: new RvUnifiedExecutor(rig.viewer, 'scene') });
  const applyOp = vi.spyOn(documentState.store, 'applyOp');
  vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
  const robot = rig.robots[0];
  const first = [1, 2, 3, 4, 5, 6], stored = [21, 22, 23, 24, 25, 26];
  robot.target.AxisPos = [...stored];
  robot.target.node.userData.realvirtual.IKTarget.AxisPos = [...stored];
  const solveCobot = vi.fn(() => [
    { angles: first, reachable: true }, { angles: stored, reachable: true },
  ]);
  ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false,
    solvePieper: () => [], solveCobot });
  return { ...rig, robot, stored, solveCobot, applyOp, document: documentState.store };
}

it.each(['read-only document', 'running path', 'writable'] as const)(
  '%s: activation solves reachability and the replay-seeded counter without document writes', mode => {
    const r = liveEditorFixture();
    if (mode === 'read-only document') vi.mocked(pointEditorDocument.refusal).mockReturnValue('This project is read-only');
    if (mode === 'running path') {
      r.robot.path.startPath();
      r.robot.path.fixedUpdate(.01);
      for (const drive of r.robot.drives) drive.update(.01);
      expect(r.robot.path.PathIsActive).toBe(true);
    }
    const before = r.robot.drives.map(d => ({ position: d.currentPosition, overwrite: d.positionOverwrite,
      translation: d.node.position.toArray(), rotation: d.node.quaternion.toArray() }));
    const applyDrives = r.robot.drives.map(d => vi.spyOn(d, 'applyToNode'));
    const targetBefore = JSON.stringify(r.robot.target.node.userData.realvirtual);
    const pointBefore = r.robot.target.node.position.toArray();
    const opCount = r.document.opCount;
    const claim = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
    r.select(r.registry.getPathForNode(r.robot.target.node)!);
    const Content = popoverContentRegistry.get('ik-target')!;
    render(<ThemeProvider theme={rvDarkTheme}><Content /></ThemeProvider>);
    expect(screen.getByText('reachable')).not.toBeNull();
    expect(screen.getByText('2/2')).not.toBeNull();
    expect(r.solveCobot).toHaveBeenCalled();
    expect(ikEditStore.getSnapshot()).toMatchObject({ reachable: true, solutionCount: 2, solutionIndex: 1 });
    if (mode === 'writable') {
      expect(r.robot.drives.map(d => d.currentPosition)).toEqual(r.stored);
      expect(claim).toHaveBeenCalled();
      expect(ikSolverRegistry.hasLiveSolveClaim(r.robot.robot.node.uuid)).toBe(true);
      expect(screen.queryByRole('status')).toBeNull();
      for (const button of screen.getAllByRole('button')) expect((button as HTMLButtonElement).disabled).toBe(false);
    } else {
      expect(screen.getByRole('status').textContent).toContain(mode === 'running path' ? 'Preview - the robot keeps running' : 'read-only');
      for (const button of screen.getAllByRole('button')) expect((button as HTMLButtonElement).disabled).toBe(mode === 'read-only document');
      expect(r.robot.drives.map(d => ({ position: d.currentPosition, overwrite: d.positionOverwrite,
        translation: d.node.position.toArray(), rotation: d.node.quaternion.toArray() }))).toEqual(before);
      for (const apply of applyDrives) expect(apply).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(ikSolverRegistry.hasLiveSolveClaim(r.robot.robot.node.uuid)).toBe(false);
      if (mode === 'running path') expect(r.robot.path.PathIsActive).toBe(true);
    }
    expect(r.document.opCount).toBe(opCount);
    expect(r.applyOp).not.toHaveBeenCalled();
    expect(r.robot.target.node.userData.realvirtual).toEqual(JSON.parse(targetBefore));
    expect(r.robot.target.node.position.toArray()).toEqual(pointBefore);
    expect(r.robot.target.AxisPos).toEqual(r.stored);
  },
);

it('seeds a blocked point without stored replay angles from the current drives', () => {
  const r = liveEditorFixture();
  vi.mocked(pointEditorDocument.refusal).mockReturnValue('This project is read-only');
  r.robot.target.AxisPos = [];
  for (let i = 0; i < r.robot.drives.length; i++) r.robot.drives[i].currentPosition = r.stored[i];
  r.select(r.registry.getPathForNode(r.robot.target.node)!);
  expect(ikEditStore.getSnapshot()).toMatchObject({ reachable: true, solutionCount: 2, solutionIndex: 1 });
  expect(r.robot.drives.map(d => d.currentPosition)).toEqual(r.stored);
  expect(r.robot.target.AxisPos).toEqual([]);
  expect(r.document.opCount).toBe(0);
});

it('keeps external-axis display solves and cold configuration queries free of licence claims and drive writes', () => {
  const r = liveEditorFixture();
  vi.mocked(pointEditorDocument.refusal).mockReturnValue('This project is read-only');
  const railNode = new Object3D(); r.scene.add(railNode); railNode.add(r.robot.robot.node);
  const rail = new RVDrive(railNode); rail.Direction = DriveDirection.LinearX; rail.initDrive();
  rail.currentPosition = 750; rail.applyToNode();
  const previousHooks = externalAxisHooks();
  disposers.push(() => setExternalAxisHooks(previousHooks));
  const configs = [[1, 2, 3, 4, 5, 6], r.stored];
  const authoringSolve = vi.fn<NonNullable<ReturnType<typeof externalAxisHooks>>['authoringSolve']>(
    (_robot, _link, _world, _seed, _external, base) => ({ ...base, solver: 'cobot',
      reachable: true, solutions: configs, angles: r.stored, selectedIndex: 1,
      externalAxisMm: 500, refusal: null, refusalCode: null }),
  );
  setExternalAxisHooks({ targetEdit, linkOf: robot => robot === r.robot.robot ? { robot, drive: rail, unusable: null } : null,
    solve: () => null, createPathDriver: () => { throw new Error('Display must not start a path'); },
    authoringSolve, reach: () => null });
  const drives = [...r.robot.drives, rail];
  const before = drives.map(d => [d.currentPosition, d.positionOverwrite]);
  const apply = drives.map(d => vi.spyOn(d, 'applyToNode'));
  const preview = vi.spyOn(targetEdit, 'preview');
  const claim = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
  r.select(r.registry.getPathForNode(r.robot.target.node)!);
  expect(ikEditStore.getSnapshot()).toMatchObject({ reachable: true, solutionCount: 2, solutionIndex: 1 });
  expect(authoringSolve).toHaveBeenCalledTimes(2);
  expect(authoringSolve.mock.calls[0][3]).toEqual(r.stored);
  expect(claim).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
  for (const write of apply) expect(write).not.toHaveBeenCalled();
  expect(drives.map(d => [d.currentPosition, d.positionOverwrite])).toEqual(before);
  expect(ikSolverRegistry.liveSolveClaimKeys()).toEqual([]);
  expect(r.document.opCount).toBe(0);
  expect(r.applyOp).not.toHaveBeenCalled();
});

it.each(['no solver', 'free-tier occupied', 'solver finds no solution'] as const)(
  '%s: a blocked point keeps valid replay angles reachable without claiming a licence slot', mode => {
    const r = liveEditorFixture();
    vi.mocked(pointEditorDocument.refusal).mockReturnValue('This project is read-only');
    if (mode === 'no solver') ikSolverRegistry.register(null);
    else if (mode === 'free-tier occupied') {
      ikSolverRegistry.register({ tier: 'free', maxRobots: 1, canBlend: false, solvePieper: r.solveCobot });
      expect(ikSolverRegistry.claimLiveSolve('other-robot')).toBe(true);
    } else r.solveCobot.mockReturnValue([]);
    const claims = ikSolverRegistry.liveSolveClaimKeys();
    const before = r.robot.drives.map(d => d.currentPosition);
    const claim = vi.spyOn(ikSolverRegistry, 'claimLiveSolve');
    r.select(r.registry.getPathForNode(r.robot.target.node)!);
    const Content = popoverContentRegistry.get('ik-target')!;
    render(<ThemeProvider theme={rvDarkTheme}><Content /></ThemeProvider>);
    expect(screen.getByText('reachable')).not.toBeNull();
    expect(screen.getByText('1/1')).not.toBeNull();
    expect(ikSolverRegistry.liveSolveClaimKeys()).toEqual(claims);
    expect(claim).not.toHaveBeenCalled();
    if (mode !== 'solver finds no solution') expect(r.solveCobot).not.toHaveBeenCalled();
    expect(r.robot.drives.map(d => d.currentPosition)).toEqual(before);
    expect(r.document.opCount).toBe(0);
    expect(r.applyOp).not.toHaveBeenCalled();
  },
);

it.each([[], [1, 2], [NaN, 2, 3, 4, 5, 6], [180, 2, 3, 4, 5, 6]].map(stored => [stored]))(
  'does not report invalid or limit-refused stored angles as reachable without a solver: %j', stored => {
    const r = liveEditorFixture();
    vi.mocked(pointEditorDocument.refusal).mockReturnValue('This project is read-only');
    ikSolverRegistry.register(null);
    r.robot.target.AxisPos = stored;
    r.robot.drives[0].UseLimits = true;
    r.robot.drives[0].LowerLimit = -90; r.robot.drives[0].UpperLimit = 90;
    r.select(r.registry.getPathForNode(r.robot.target.node)!);
    expect(ikEditStore.getSnapshot()).toMatchObject({ reachable: false, solutionCount: 0, solutionIndex: -1 });
    expect(r.document.opCount).toBe(0);
  },
);

function fixture(blockedReason?: string) {
  const run = vi.fn();
  const controller: IKEditController = { setProp: run, setPose: run, align: run, addPoint: run,
    deleteTarget: run, cycleSolution: run, previewSolution: run, close: run };
  const active: IKEditActive = { path: 'Point', name: 'Point', blockedReason, interpolation: 'Linear',
    speedToTarget: 0.75, linearSpeed: 500, linearAccel: 600, enableBlending: true, blendRadius: 12,
    waitForSeconds: 2, pickAndPlace: true, reachable: true, solutionCount: 6, solutionIndex: 1,
    poseMm: [123.4, -56.7, 890.1], poseDeg: [10, 20, 30] };
  ikEditStore.setActive(active, controller);
  const Content = popoverContentRegistry.get('ik-target')!;
  return { run, view: <ThemeProvider theme={rvDarkTheme}><Content /></ThemeProvider> };
}

it.each([
  'This project ships with the application and cannot be written to. Create or open your own project to save.',
  'Robot tools are loading',
  'This workspace holds shared content and is not saved back',
])('keeps point values visible with all editing disabled and one status: %s', blockedReason => {
    const { run, view } = fixture(blockedReason);
    render(view);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getAllByText(blockedReason)).toHaveLength(1);
    expect(screen.getByRole('status').parentElement?.textContent?.startsWith(blockedReason)).toBe(true);
    expect(screen.getByText('reachable')).not.toBeNull();
    expect(screen.getByText('2/6')).not.toBeNull();

    for (const [label, value] of [
      ['Pos (mm) X', '123.4'], ['Pos (mm) Y', '-56.7'], ['Pos (mm) Z', '890.1'],
      ['Rot (°) X', '10'], ['Rot (°) Y', '20'], ['Rot (°) Z', '30'],
      ['Speed', '0.75'], ['Lin. Speed', '500'], ['Lin. Accel', '600'], ['Blend R.', '12'], ['Wait (s)', '2'],
    ]) {
      const input = screen.getByLabelText(label) as HTMLInputElement;
      expect(input.value).toBe(value);
      expect(input.disabled).toBe(true);
      fireEvent.change(input, { target: { value: '999' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.blur(input);
    }
    const interpolation = screen.getByRole('combobox', { name: 'Interpolation' });
    expect(interpolation.textContent).toBe('Linear');
    expect(interpolation.getAttribute('aria-disabled')).toBe('true');
    fireEvent.keyDown(interpolation, { key: 'ArrowDown' });
    expect(screen.queryByRole('listbox')).toBeNull();
    for (const label of ['Blending', 'Pick&Place']) {
      const input = screen.getByRole('checkbox', { name: label }) as HTMLInputElement;
      expect(input.checked).toBe(true);
      expect(input.disabled).toBe(true);
    }
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(7);
    for (const button of buttons) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(button);
      fireEvent.pointerEnter(button);
      fireEvent.pointerLeave(button);
    }
    expect(run).not.toHaveBeenCalled();
});

it.each(['path', 'group'] as const)('%s shows busy status while point inputs remain editable', busyKind => {
  const { run, view } = fixture();
  ikEditStore.updateValues({ busyKind, previewState: 'reachable' });
  render(view);
  expect(screen.getByRole('status').textContent).toContain('Preview - the robot keeps running');
  for (const input of screen.getAllByRole('textbox')) expect((input as HTMLInputElement).disabled).toBe(false);
  for (const button of screen.getAllByRole('button')) expect((button as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Next IK configuration' }));
  expect(run).toHaveBeenCalledWith(1);
});

it('restores point editing when the blocked reason clears without replacing the controller', () => {
  const { run, view } = fixture('The document is locked');
  render(view);
  act(() => ikEditStore.updateValues({ blockedReason: undefined, speedToTarget: 0.5 }));
  expect(screen.queryByRole('status')).toBeNull();
  expect((screen.getByLabelText('Speed') as HTMLInputElement).value).toBe('0.5');
  for (const input of screen.getAllByRole('textbox')) expect((input as HTMLInputElement).disabled).toBe(false);
  expect(screen.getByRole('combobox', { name: 'Interpolation' }).getAttribute('aria-disabled')).not.toBe('true');
  for (const button of screen.getAllByRole('button')) expect((button as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '+ before' }));
  expect(run).toHaveBeenCalledWith('before');
  fireEvent.change(screen.getByLabelText('Speed'), { target: { value: '0.8' } });
  fireEvent.blur(screen.getByLabelText('Speed'));
  expect(run).toHaveBeenCalledWith('speedToTarget', 0.8);
});

it('keeps point parameters on the dark panel surface and default world popovers on floating glass', () => {
  fixture();
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  popoverStore.show({ id: 'ik-target', anchor: 'toolbar', title: 'Edit parameters' });
  const { container } = render(<ThemeProvider theme={rvDarkTheme}><AnchoredPopover />
    <ToolbarPopover id="ik-target" label="Edit parameters">{trigger => <button {...trigger}>Edit parameters</button>}</ToolbarPopover>
  </ThemeProvider>);
  const panel = screen.getByRole('region', { name: 'Edit parameters' });
  expect(container.querySelector('[data-rv-popover]')).toBeNull();
  expect(container.contains(panel)).toBe(false);
  const expected = document.createElement('div');
  expected.style.backgroundColor = TOOL_PANEL_SURFACE_SX.backgroundColor.replace(' !important', '');
  expect(getComputedStyle(panel).backgroundColor).toBe(expected.style.backgroundColor);

  popoverContentRegistry.register('point-editor-surface-test', () => <span>Other popover</span>);
  act(() => popoverStore.show({ id: 'point-editor-surface-test', getWorld: () => [0, 0, 0] }));
  expected.style.backgroundColor = rvDarkTheme.palette.background.paper;
  expect(getComputedStyle(container.querySelector<HTMLElement>('[data-rv-popover]')!).backgroundColor).toBe(expected.style.backgroundColor);
});

it.each([0.75, 1, 1.5])('clamps an anchored popover clear of both bars in CSS pixels at zoom %s', zoom => {
  fixture();
  vi.mocked(getUIZoom).mockReturnValue(zoom);
  setCustomBranding({ titleBar: true });
  vi.stubGlobal('innerWidth', 1280);
  vi.stubGlobal('innerHeight', 960);
  let nextFrame: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => { nextFrame = callback; return 1; }));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.mocked(projectPointToScreen).mockReturnValue({ x: 320, y: 950, visible: true });
  const chrome = document.createElement('div');
  chrome.innerHTML = '<div data-ui-panel><button aria-label="Switch workspace mode"></button></div>';
  document.body.append(chrome); disposers.push(() => chrome.remove());
  vi.spyOn(chrome, 'getBoundingClientRect').mockReturnValue({ bottom: 96 } as DOMRect);
  popoverStore.show({ id: 'ik-target', title: 'Placement point', getWorld: () => [0, 0, 0] });
  const { container } = render(<ThemeProvider theme={rvDarkTheme}><AnchoredPopover /></ThemeProvider>);
  const panel = container.querySelector<HTMLElement>('[data-rv-popover]')!;
  Object.defineProperties(panel, { offsetWidth: { value: 280 }, offsetHeight: { value: 300 } });
  act(() => nextFrame(0));
  expect(Number.parseFloat(panel.style.top) + panel.offsetHeight)
    .toBeCloseTo(960 / zoom - BOTTOM_BAR_HEIGHT - FLOATING_TOP_MARGIN);

  vi.mocked(projectPointToScreen).mockReturnValue({ x: 320, y: -100, visible: true });
  act(() => nextFrame(16));
  expect(Number.parseFloat(panel.style.top))
    .toBeCloseTo(Math.max(TITLE_BAR_HEIGHT + FLOATING_TOP_MARGIN, 96 / zoom) + FLOATING_TOP_MARGIN);

  // Dragging and a resized viewport go through the same chrome-aware clamp.
  vi.stubGlobal('PointerEvent', MouseEvent);
  fireEvent.pointerDown(screen.getByText('Placement point').parentElement!, { clientX: 0, clientY: 0 });
  fireEvent.pointerMove(window, { clientX: 0, clientY: 2000 });
  vi.stubGlobal('innerHeight', 800);
  act(() => nextFrame(32));
  expect(Number.parseFloat(panel.style.top) + panel.offsetHeight)
    .toBeCloseTo(800 / zoom - BOTTOM_BAR_HEIGHT - FLOATING_TOP_MARGIN);
  fireEvent.pointerUp(window);
});


it('the gated point window keeps parameters and busy readouts while removing all toolbar actions', () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo', 'robot.pointToolbar']);
  const { run, view } = fixture();
  ikEditStore.updateValues({ busyKind: 'jog', previewState: 'reachable' }); render(view);
  expect(screen.getByText('reachable')).not.toBeNull();
  expect(screen.getByRole('status').textContent).toContain('Preview - the robot keeps running');
  for (const name of ['+ before', '+ after', 'Delete', 'Previous IK configuration', 'Next IK configuration']) {
    expect(screen.queryByRole('button', { name })).toBeNull();
  }
  expect(screen.queryByText('2/6')).toBeNull();
  expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Down', 'World']);
  for (const label of ['Pos (mm) X', 'Rot (\u00b0) X', 'Speed', 'Lin. Speed', 'Lin. Accel', 'Blend R.', 'Wait (s)']) {
    expect((screen.getByLabelText(label) as HTMLInputElement).disabled).toBe(false);
  }
  expect(screen.getByRole('combobox', { name: 'Interpolation' })).not.toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Blending' })).not.toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Pick&Place' })).not.toBeNull();
  expect(run).not.toHaveBeenCalled();
});
