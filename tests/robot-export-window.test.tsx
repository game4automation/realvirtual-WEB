// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { Group } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { RobotExportWindowsHost } from '../src/core/hmi/RobotExportWindowsHost';
import { robotExportWindowFor } from '../src/core/hmi/robot-export-window-store';
import { RvDocument } from '../src/core/ops/rv-document';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';
import { defineRobotQuickProgramFeature } from '../src/features/robot-quick-program.register';
import { panelOpeners } from '../src/core/hmi/panel-registry';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import type { FeatureLoader } from '../src/core/rv-feature-loader';
import { BOTTOM_BAR_HEIGHT, FLOATING_TOP_MARGIN } from '../src/core/hmi/layout-constants';
import { clientToCSS, getCSSViewportSize } from '../src/core/hmi/panel-anchor-store';
import { getPanelState } from '../src/core/hmi/floating-panel-store';
import { FS_PX } from '../src/core/hmi/shared-sx';
import RobotProgramExportRow from '../src/core/hmi/RobotProgramExportRow';
import { _commitInterfaces, _resetConnectStore, getConnectSnapshot } from '../src/core/hmi/connect-state';
// _resetConnectStore keeps the written interface sequence: every commit needs a newer one.
let interfaceSeq = 1_000_000;

const lazy = vi.hoisted(() => ({ loads: 0 }));
vi.mock('../src/core/hmi/RobotProgramExportWindow', async importOriginal => {
  lazy.loads++;
  return await importOriginal();
});

const offs: Array<() => void> = [];
beforeEach(() => { localStorage.removeItem('rv-panel-geo:robot-program-export'); });
afterEach(() => {
  cleanup(); offs.splice(0).reverse().forEach(off => off());
  setSceneStore(null as unknown as SceneStore); vi.useRealTimers(); vi.restoreAllMocks();
});

function fixture(rail = false) {
  const root = new Group(), robotNode = new Group(), pathNode = new Group(), pointNode = new Group(), otherNode = new Group();
  root.add(robotNode, pathNode, pointNode, otherNode); robotNode.name = 'Arm'; pathNode.name = 'Program1';
  const path = { node: pathNode, targets: [{ node: pointNode }],
    robot: { node: robotNode, getPaths: (): unknown[] => [path] }, externalAxis: rail ? {} : null };
  const robot = path.robot;
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const nodes = new Map([['one#robot', robotNode], ['one#path', pathNode], ['one#point', pointNode], ['two#other', otherNode]]);
  const paths = new Map([[robotNode, 'Cell/Arm'], [pathNode, 'Cell/Program1'], [pointNode, 'Cell/Point'], [otherNode, 'Cell/Other']]);
  const doc = new RvDocument({ id: 'export-fixture', name: 'Export', mode: 'scene',
    executor: { async applyForward() {}, async applyInverse() {} } });
  setSceneStore({ document: doc } as SceneStore); offs.push(() => doc.dispose());
  let modelRoot = root;
  const features = { define: vi.fn(), ensure: vi.fn().mockResolvedValue(undefined) };
  const viewer = {
    get currentModelRoot() { return modelRoot; },
    features,
    registry: {
      getNode: (path: string) => [...paths].find(([, value]) => value === path)?.[0] ?? null,
      getNodeExact: (path: string) => [...paths].find(([, value]) => value === path)?.[0] ?? null,
      getAll: (type: string) => type === 'RobotIK' ? [{ path: 'Cell/Arm', instance: robot }] : [],
      resolveRefInOccurrence: (_owner: string, ref: { address: string }) => nodes.has(ref.address)
        ? { status: 'resolved', node: nodes.get(ref.address) } : { status: 'missing' },
      componentOn: (node: Group, type: string) => type === 'IKPath' && node === pathNode ? path : undefined,
      getAddressForNode: (node: Group) => [...nodes].find(([, value]) => value === node)?.[0] ?? null,
      getPathForNode: (node: Group) => paths.get(node) ?? null,
    },
    on: (event: string, fn: (payload: unknown) => void) => {
      let list = listeners.get(event); if (!list) { list = new Set(); listeners.set(event, list); }
      list.add(fn); return () => list!.delete(fn);
    },
  } as unknown as RVViewer;
  const store = robotExportWindowFor(viewer);
  offs.push(() => store.close());
  const execute = vi.fn((_ctx: unknown, args: { vendor: string }) => ({ ok: true,
    files: [{ fileName: args.vendor === 'abb-rapid' ? 'Main.mod' : 'Main.srlprg',
      content: args.vendor === 'abb-rapid' ? 'MODULE Main\nENDMODULE\n' : 'PROGRAM Main\nEND_PROGRAM\n' }],
    warnings: ['Check the controller IO mapping.', 'Verify the motion settings.'], disclaimer: 'Template only. Verify before use.',
  }));
  offs.push(commandRegistry.register({ id: 'ik.program.export', label: 'Export robot program', readOnly: true,
    scope: 'none', available: true, unavailableReason: 'Export unavailable', argsSchema: { vendor: 'string', pathPath: 'string', download: 'boolean' },
    impl: async () => ({ enabled: () => true, run: execute }) }));
  const ui = render(<ThemeProvider theme={rvDarkTheme}><RobotExportWindowsHost viewer={viewer} /></ThemeProvider>);
  const open = () => act(() => { expect(store.open('one#path')).toBeUndefined(); });
  let editSeq = 0;
  const edit = (nodePath: string) => doc.applyOp({ id: `export-edit-${++editSeq}`, ts: Date.now(), schemaV: 1,
    kind: 'setField', nodePath, componentType: 'IKTarget', fieldName: 'AxisPos', value: [editSeq], prev: [] });
  return { viewer, store, execute, open, ui, nodes, paths, path, robotNode, pathNode, pointNode, otherNode, doc, edit, features,
    setModelRoot: (next: Group) => { modelRoot = next; },
    emit: (event: string, payload: unknown = {}) => act(() => { listeners.get(event)?.forEach(fn => fn(payload)); }) };
}

const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

describe('robot export window (plan-2459 Phase 3b)', () => {
  it('loads its body only when opened and exposes the catalogue names', async () => {
    const f = fixture();
    expect(lazy.loads).toBe(0); expect(screen.queryByRole('dialog')).toBeNull();
    f.open();
    await screen.findByRole('textbox', { name: 'Program preview: Main.mod' }, { timeout: 30_000 });
    expect(lazy.loads).toBe(1);
    expect(screen.getByRole('option', { name: 'ABB RAPID' })).not.toBeNull();
    expect(screen.getByRole('option', { name: 'SEW MOVI-C (.srlprg)' })).not.toBeNull();
    expect(f.execute.mock.calls[0][1]).toEqual({ vendor: 'abb-rapid', pathPath: 'Cell/Program1', download: false });
  }, 60_000);

  it('keeps export options in the window, without a Source selector', async () => {
    const f = fixture(); f.open();
    await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    expect(screen.queryByRole('combobox', { name: 'Robot program source' })).toBeNull();
    expect(screen.queryByText('Source')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'I/O numbers from' })).toBeNull();
    expect((screen.getByRole('checkbox', { name: 'Axis-based joint moves' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: 'Include linked paths' }) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText('Runs locally in the browser. No cloud service is used.')).not.toBeNull();
  });

  it('opens and closes the existing context window through the inspector command button', async () => {
    const f = fixture(), previous = panelOpeners.get('robot-program-export');
    defineRobotQuickProgramFeature(f.features as unknown as FeatureLoader);
    offs.push(() => { if (previous) panelOpeners.set('robot-program-export', previous); else panelOpeners.delete('robot-program-export'); });
    ensureUiPanelCommandsRegistered();
    await commandRegistry.preload(['ui.panel.toggle'], f.viewer);
    render(<ThemeProvider theme={rvDarkTheme}><RobotProgramExportRow nodePath="Cell/Program1" viewer={f.viewer} /></ThemeProvider>);
    const button = screen.getByRole('button', { name: 'Export robot program…' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(f.execute).not.toHaveBeenCalled();
    fireEvent.click(button);
    await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    expect(f.store.getSnapshot()?.pathAddress).toBe('one#path');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  it.each([
    [false, [], false],
    [true, [], false],
    [true, ['UniversalRobots'], false],
    [true, ['UniversalRobots', 'MQTT', 'S7'], false],
    [false, ['UniversalRobots', 'Kuka'], false],
    [true, ['UniversalRobots', 'Kuka', 'MQTT'], true],
    [true, ['MQTT', 'S7'], false],
  ] as const)('shows I/O numbers from only for signals=%s and robot interfaces in %j', async (signals, types, visible) => {
    const previous = getConnectSnapshot().interfaces;
    offs.push(() => { _resetConnectStore(); _commitInterfaces(++interfaceSeq, previous); });
    act(() => { _resetConnectStore(); _commitInterfaces(++interfaceSeq, types.map((type, i) => ({ id: `iface-${i}`, type, signals: [] })) as never); });
    const f = fixture();
    if (signals) Object.assign(f.path.targets[0], { setSignalAddr: 'one#output' });
    f.open(); await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    const select = screen.queryByRole('combobox', { name: 'I/O numbers from' }) as HTMLSelectElement | null;
    expect(!!select).toBe(visible);
    if (select) {
      expect(select.value).toBe('');
      expect(select.selectedOptions[0].textContent).toBe('Automatic');
      expect(select.options).toHaveLength(3);
      expect(document.querySelector(`label[for="${CSS.escape(select.id)}"]`)?.getAttribute('data-shrink')).toBe('true');
    }
  });

  it('includes linked-path signals only when requested and handles a cyclic chain', async () => {
    const previous = getConnectSnapshot().interfaces;
    offs.push(() => { _resetConnectStore(); _commitInterfaces(++interfaceSeq, previous); });
    act(() => { _resetConnectStore(); _commitInterfaces(++interfaceSeq, [
      { id: 'a', type: 'UniversalRobots', signals: [] }, { id: 'b', type: 'Kuka', signals: [] },
    ] as never); });
    const f = fixture();
    const linked = { targets: [{ waitForSignalAddr: 'one#input' }], nextPath: f.path };
    Object.assign(f.path, { nextPath: linked });
    f.open(); await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    expect(screen.queryByRole('combobox', { name: 'I/O numbers from' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include linked paths' }));
    await screen.findByRole('combobox', { name: 'I/O numbers from' });
    await waitFor(() => expect(f.execute.mock.calls.at(-1)?.[1]).toMatchObject({ includeLinkedPaths: true }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include linked paths' }));
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'I/O numbers from' })).toBeNull());
  });

  it('opens below the top-bar cluster and defaults to the available viewport height', async () => {
    const toolbar = render(<div style={{ position: 'fixed', top: FLOATING_TOP_MARGIN, height: 36 }}>
      <div data-ui-panel><button aria-label="Switch workspace mode">Commissioning</button></div>
    </div>);
    const cluster = toolbar.container.firstElementChild!;
    fireEvent.pointerDown(toolbar.getByRole('button', { name: 'Switch workspace mode' }),
      { clientX: 120, clientY: FLOATING_TOP_MARGIN });
    const f = fixture(); f.open();
    const preview = await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    const panel = screen.getByRole('dialog', { name: 'Export program' });
    const rect = panel.getBoundingClientRect();
    expect(clientToCSS(rect.top)).toBeGreaterThanOrEqual(clientToCSS(cluster.getBoundingClientRect().bottom) + FLOATING_TOP_MARGIN);
    expect(clientToCSS(rect.bottom)).toBeLessThanOrEqual(getCSSViewportSize().h);
    // The fixture includes several alerts; in a small test viewport they can
    // require scrolling. Check the initial height prop through the panel store.
    expect(getPanelState('robot-program-export').defaultSize?.h).toBeCloseTo(
      Math.max(200, getCSSViewportSize().h - clientToCSS(cluster.getBoundingClientRect().bottom)
        - FLOATING_TOP_MARGIN - BOTTOM_BAR_HEIGHT - 2 * FLOATING_TOP_MARGIN));
    expect(screen.getByRole('button', { name: 'Copy Main.mod' })).not.toBeNull();
    expect(panel.scrollTop).toBe(0);
    expect(preview.closest('[id^="rv-panel-content-"]')?.scrollTop).toBe(0);
    expect(screen.getByRole('button', { name: 'Expand window' })).not.toBeNull();
  });

  it('uses the compact body font for selects, options and checkbox labels', async () => {
    const f = fixture(); f.open();
    await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    for (const select of screen.getAllByRole('combobox')) {
      expect(getComputedStyle(select).fontSize).toBe(`${FS_PX.body}px`);
      expect(getComputedStyle(select.querySelector('option')!).fontSize).toBe(`${FS_PX.body}px`);
      const label = document.querySelector(`label[for="${CSS.escape(select.id)}"]`)!;
      expect(getComputedStyle(label).fontSize).toBe(`${FS_PX.body}px`);
      expect(label.getAttribute('data-shrink')).toBe('true');
    }
    for (const checkbox of screen.getAllByRole('checkbox')) {
      const label = checkbox.closest('label')!.querySelector('.MuiFormControlLabel-label')!;
      expect(getComputedStyle(label).fontSize).toBe(`${FS_PX.body}px`);
    }
  });

  it('changes the preview through the existing read command and copies the exact file text', async () => {
    const f = fixture(), writeText = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(writeText);
    f.open();
    expect((await screen.findByRole('textbox', { name: 'Program preview: Main.mod' }) as HTMLTextAreaElement).value).toBe('MODULE Main\nENDMODULE\n');
    fireEvent.change(screen.getByRole('combobox', { name: 'Robot program vendor' }), { target: { value: 'sew-srlprg' } });
    expect((await screen.findByRole('textbox', { name: 'Program preview: Main.srlprg' }) as HTMLTextAreaElement).value).toBe('PROGRAM Main\nEND_PROGRAM\n');
    expect(screen.queryByRole('textbox', { name: 'Program preview: Main.mod' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Copy Main.srlprg' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('PROGRAM Main\nEND_PROGRAM\n'));
    await screen.findByText('Copied Main.srlprg');
    expect(f.execute.mock.calls.at(-1)?.[1]).toMatchObject({ vendor: 'sew-srlprg', download: false });
  });

  it('uses the same command and options for window preview, download and MCP', async () => {
    const f = fixture(); f.open();
    await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Axis-based joint moves' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include linked paths' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Snap linear speed to predefined ABB speed' }));
    await waitFor(() => expect(f.execute.mock.calls.at(-1)?.[1]).toMatchObject({
      axisBased: false, includeLinkedPaths: true, snapToPredefined: false, download: false,
    }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Export' }) as HTMLButtonElement).disabled).toBe(false));
    const previewArgs = f.execute.mock.calls.at(-1)![1];
    const execute = vi.spyOn(commandRegistry, 'execute');
    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    await screen.findByText('Downloaded Main.mod');
    expect(execute).toHaveBeenCalledWith('ik.program.export', { ...previewArgs, download: true }, { origin: 'ui', viewer: f.viewer });
    const mcp = await commandRegistry.execute('ik.program.export', previewArgs, { origin: 'mcp', viewer: f.viewer });
    expect(mcp.ok).toBe(true);
    expect(f.execute.mock.calls.at(-1)?.[1]).toEqual(previewArgs);
    if (mcp.ok) expect(mcp.value).toMatchObject({ files: [{ fileName: 'Main.mod', content: 'MODULE Main\nENDMODULE\n' }] });
  });

  it('shows every warning and the disclaimer from the exporter', async () => {
    const f = fixture(); f.open();
    await screen.findByText('Check the controller IO mapping.');
    expect(screen.getByText('Verify the motion settings.')).not.toBeNull();
    expect(screen.getByText('Template only. Verify before use.')).not.toBeNull();
  });

  it.each([
    ['EXTERNAL_AXIS_PROGRAM_UNSUPPORTED', 'The exporter refuses this rail: E1 cannot be represented.'],
    ['angles', 'Waypoint Pick has no usable joint vector; repair the unreachable point.'],
    ['tier', 'No solver is available for this robot.'],
    ['kinematics', 'No UR program was generated: this robot could not be identified as a unique supported Universal Robots model '
      + '(UR3e/UR5e/UR10e/UR16e/UR20/UR30). Check the model labels on the robot asset. (UR_MODEL_UNIDENTIFIED)'],
  ])('shows the exact %s refusal returned by the command, with no copyable program', async (code, message) => {
    const f = fixture();
    f.execute.mockReturnValue({ ok: false, refusal: { code, message }, warnings: ['Exporter detail.'] } as never);
    f.open(); await screen.findByText(message);
    expect(screen.getByRole('alert', { name: 'Program preview' }).textContent).toBe(message);
    expect(screen.getByText('Exporter detail.')).not.toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Copy / })).toBeNull();
  });

  it('displays the real exporter rail refusal verbatim through ik.program.export', async () => {
    const f = fixture(true);
    const { createIkCommandDescriptors } = await import('../src/plugins/mcp-bridge/rv-mcp-robot-tools');
    const descriptor = createIkCommandDescriptors().find(d => d.id === 'ik.program.export')!;
    offs.push(commandRegistry.register(descriptor));
    const exported = await commandRegistry.execute<{ ok: boolean; refusal: { code: string; message: string } }>(
      'ik.program.export', { vendor: 'abb-rapid', pathPath: 'Cell/Program1', download: false }, { viewer: f.viewer, origin: 'mcp' });
    expect(exported.ok).toBe(true); if (!exported.ok) return;
    expect(exported.value).toMatchObject({ ok: false, refusal: { code: 'EXTERNAL_AXIS_PROGRAM_UNSUPPORTED' } });
    f.open(); await screen.findByText(exported.value.refusal.message);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Copy / })).toBeNull();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('shows a registry refusal and a clipboard failure', async () => {
    const f = fixture();
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValueOnce({ ok: false, reason: 'Export unavailable in this edition' } as never);
    f.open(); await screen.findByText('Export unavailable in this edition');
    execute.mockRestore(); fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Clipboard denied'));
    fireEvent.click(screen.getByRole('button', { name: 'Copy Main.mod' }));
    await screen.findByText(/Clipboard denied/);
    expect(screen.queryByText('Copied Main.mod')).toBeNull();
  });

  it('ignores a late response from the previous vendor', async () => {
    const f = fixture(); let finish!: (result: Awaited<ReturnType<typeof commandRegistry.execute>>) => void;
    const execute = vi.spyOn(commandRegistry, 'execute');
    execute.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    f.open(); await waitFor(() => expect(finish).toBeTypeOf('function'));
    fireEvent.change(screen.getByRole('combobox', { name: 'Robot program vendor' }), { target: { value: 'sew-srlprg' } });
    await screen.findByRole('textbox', { name: 'Program preview: Main.srlprg' });
    await act(async () => { finish({ ok: true, value: { ok: true, files: [{ fileName: 'Old.mod', content: 'stale' }], warnings: [] } }); });
    expect(screen.queryByRole('textbox', { name: 'Program preview: Old.mod' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Program preview: Main.srlprg' })).not.toBeNull();
  });

  it('closes on model clear and refuses an unresolved explicit target', async () => {
    const f = fixture(); f.open(); await screen.findByRole('dialog', { name: 'Export program' });
    f.emit('model-cleared'); expect(screen.queryByRole('dialog')).toBeNull();
    expect(f.store.open('missing#path')).toBe('The IKPath reference does not resolve');
    expect(f.store.getSnapshot()).toBeNull();
  });

  it('regenerates after an edit and closes after removal, releasing its listeners', async () => {
    const f = fixture(); f.open(); await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    const before = f.execute.mock.calls.length;
    f.emit('component-field-changed', { nodePath: 'Cell/Program1', componentType: 'IKPath', fieldName: 'Speed' });
    await waitFor(() => expect(f.execute.mock.calls.length).toBeGreaterThan(before));
    f.nodes.delete('one#path'); f.emit('layout-content-removed', { root: f.pathNode, path: 'Cell/Program1' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const after = f.execute.mock.calls.length; f.emit('component-field-changed');
    await act(async () => { await Promise.resolve(); });
    expect(f.execute.mock.calls.length).toBe(after);
    expect(f.store.getSnapshot()).toBeNull();
  });

  it('ignores unrelated field, reload, structure and document changes (export counter)', async () => {
    const f = fixture(); f.open(); await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    const before = f.execute.mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (let i = 0; i < 12; i++) {
      f.emit('component-field-changed', { nodePath: 'Cell/Other', componentType: 'Drive', fieldName: 'Speed' });
      f.emit('component-reloaded', { nodePath: 'Cell/Other' });
      f.emit('editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [f.otherNode] });
      await act(async () => { await f.edit('Cell/Other'); });
    }
    f.emit('editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [] });
    await act(async () => { f.doc.renameDocument('Unrelated document label'); });
    await advance(1000);
    expect(f.execute).toHaveBeenCalledTimes(before);
  });

  it('debounces relevant path, point, robot and commit bursts into one export after 150 ms (export counter)', async () => {
    const f = fixture(); f.open(); await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    const before = f.execute.mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (let i = 0; i < 8; i++) {
      f.emit('component-field-changed', { nodePath: 'Cell/Program1', componentType: 'IKPath', fieldName: 'Speed' });
      f.emit('component-reloaded', { nodePath: 'Cell/Point' });
      f.emit('editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [f.robotNode] });
      await act(async () => { await f.edit('Cell/Point'); });
      await advance(100);
      expect(f.execute).toHaveBeenCalledTimes(before);
    }
    await advance(49);
    f.emit('component-field-changed', { nodePath: 'Cell/Other', componentType: 'Drive', fieldName: 'Speed' });
    await advance(1);
    expect(f.execute).toHaveBeenCalledTimes(before + 1);
    await advance(1000);
    expect(f.execute).toHaveBeenCalledTimes(before + 1);
  });

  it('refreshes for document-only point edits including coalescing, undo and redo', async () => {
    const f = fixture(); f.open(); await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    const before = f.execute.mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await act(async () => { await f.edit('Cell/Point'); }); await advance(150);
    expect(f.execute).toHaveBeenCalledTimes(before + 1);
    await act(async () => { await f.edit('Cell/Point'); }); await advance(150);
    expect(f.doc.opCount).toBe(1);
    expect(f.execute).toHaveBeenCalledTimes(before + 2);
    await act(async () => { await f.doc.undo(); }); await advance(150);
    expect(f.execute).toHaveBeenCalledTimes(before + 3);
    await act(async () => { await f.doc.redo(); }); await advance(150);
    expect(f.execute).toHaveBeenCalledTimes(before + 4);
  });

  it('detects a relevant rename without rebuilt roots and ignores the next unrelated commit', async () => {
    const f = fixture(); f.open(); await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    const before = f.execute.mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => { await f.edit('Cell/Point'); }); await advance(150);
    f.paths.set(f.pointNode, 'Cell/RenamedPoint');
    f.emit('editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [] });
    await advance(150);
    expect(f.execute).toHaveBeenCalledTimes(before + 2);
    await act(async () => { await f.edit('Cell/Other'); }); await advance(1000);
    expect(f.execute).toHaveBeenCalledTimes(before + 2);
    f.emit('component-field-changed', { nodePath: 'Cell/RenamedPoint', componentType: 'IKTarget', fieldName: 'AxisPos' });
    await advance(150);
    expect(f.execute).toHaveBeenCalledTimes(before + 3);
  });

  it('refreshes for a robot descendant field and a containing placement move', async () => {
    const f = fixture(); f.open(); await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    const before = f.execute.mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    f.emit('component-field-changed', { nodePath: 'Cell/Arm/A1', componentType: 'Drive', fieldName: 'StartPosition' });
    await advance(150);
    expect(f.execute).toHaveBeenCalledTimes(before + 1);
    await act(async () => {
      await f.doc.applyOp({ id: 'move-one', ts: Date.now(), schemaV: 1, kind: 'transformPlacement', placementId: 'one',
        position: [1, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1],
        prev: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] } });
    });
    await advance(150);
    expect(f.execute).toHaveBeenCalledTimes(before + 2);
  });

  it('keeps the last preview and its text area mounted until the refreshed result arrives', async () => {
    const f = fixture(); f.open();
    const textarea = await screen.findByRole('textbox', { name: 'Program preview: Main.mod' }) as HTMLTextAreaElement;
    textarea.setSelectionRange(2, 8); textarea.scrollTop = 12;
    const scrollTop = textarea.scrollTop;
    let finish!: (result: Awaited<ReturnType<typeof commandRegistry.execute>>) => void;
    vi.spyOn(commandRegistry, 'execute').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    f.emit('component-field-changed', { nodePath: 'Cell/Point', componentType: 'IKTarget', fieldName: 'AxisPos' });
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(screen.getByRole('textbox', { name: 'Program preview: Main.mod' })).toBe(textarea);
    expect(textarea.value).toBe('MODULE Main\nENDMODULE\n');
    expect([textarea.selectionStart, textarea.selectionEnd, textarea.scrollTop]).toEqual([2, 8, scrollTop]);
    expect(screen.queryByText('Generating preview…')).toBeNull();
    await act(async () => { finish({ ok: true, value: { ok: true, files: [{ fileName: 'Main.mod', content: 'Updated program' }] } }); });
    expect(screen.getByRole('textbox', { name: 'Program preview: Main.mod' })).toBe(textarea);
    expect(textarea.value).toBe('Updated program');
  });

  it('ignores model-loaded for the same root and cancels a queued refresh on a different root', async () => {
    const f = fixture(); f.open(); await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    const before = f.execute.mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    f.emit('model-loaded'); expect(f.store.getSnapshot()).not.toBeNull();
    f.emit('component-reloaded', { nodePath: 'Cell/Arm' });
    f.setModelRoot(new Group()); f.emit('model-loaded');
    await advance(1000);
    expect(f.store.getSnapshot()).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(f.execute).toHaveBeenCalledTimes(before);
  });

  it('exposes the current occurrence target through its lazy panel opener and ui.panel.list', async () => {
    const f = fixture(), previous = panelOpeners.get('robot-program-export');
    defineRobotQuickProgramFeature(f.features as unknown as FeatureLoader);
    offs.push(() => { if (previous) panelOpeners.set('robot-program-export', previous); else panelOpeners.delete('robot-program-export'); });
    const opener = panelOpeners.get('robot-program-export')!;
    expect(opener.currentTarget?.()).toBeUndefined();
    ensureUiPanelCommandsRegistered();
    await act(async () => {
      expect(await commandRegistry.execute('ui.panel.open', { panelId: 'robot-program-export', target: 'one#path' },
        { viewer: f.viewer, origin: 'ui' })).toMatchObject({ ok: true });
    });
    expect(opener.currentTarget?.()).toBe('one#path');
    const result = await commandRegistry.execute<{ panels: Array<{ panelId: string; target?: string }> }>(
      'ui.panel.list', {}, { viewer: f.viewer, origin: 'ui' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.panels).toContainEqual(expect.objectContaining({ panelId: 'robot-program-export', target: 'one#path' }));
    act(() => f.store.close()); expect(opener.currentTarget?.()).toBeUndefined();
  });

  it('does not reopen a closed window when an export finishes late', async () => {
    const f = fixture(); let finish!: (result: Awaited<ReturnType<typeof commandRegistry.execute>>) => void;
    vi.spyOn(commandRegistry, 'execute').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    f.open(); await waitFor(() => expect(finish).toBeTypeOf('function'));
    f.emit('model-cleared');
    await act(async () => { finish({ ok: true, value: { ok: true, files: [{ fileName: 'Late.mod', content: 'stale' }] } }); });
    expect(screen.queryByRole('dialog')).toBeNull(); expect(f.store.getSnapshot()).toBeNull();
  });
  it('ensures the commercial feature before reading registry options, then follows registration teardown', async () => {
    const f = fixture();
    const { registerRobotVendor } = await import('../src/core/robot-program/rv-robot-vendors');
    Object.assign(f.features, { statuses: () => [{ id: 'robot-program-export' }] });
    let release!: () => void;
    f.features.ensure.mockImplementation(async () => {
      release = registerRobotVendor({ id: 'extension-vendor', displayName: 'Extension vendor', fileExtension: '.txt',
        description: 'Registered on demand.', options: [
          { key: 'toolId', label: 'Extension tool ID', type: 'number', default: 1, min: 1, integer: true },
          { key: 'baseId', label: 'Base ID', type: 'number', default: 1, min: 1, integer: true },
          { key: 'frameMode', label: 'Extension frame mode', type: 'string', default: 'feature', choices: [
            { value: 'feature', label: 'Feature frame' }, { value: 'baked', label: 'Baked frame' },
          ] },
        ] }, async () => { throw new Error('The fixture command must handle this export'); });
      offs.push(release);
    });
    f.open();
    await screen.findByRole('option', { name: 'Extension vendor' });
    expect(f.features.ensure).toHaveBeenCalledWith('robot-program-export', 'command:ik.program.export');
    expect(screen.queryByRole('combobox', { name: 'Robot program source' })).toBeNull();
    expect(screen.queryByRole('option', { name: /recording/i })).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Robot program vendor' }), { target: { value: 'extension-vendor' } });
    const tool = await screen.findByRole('textbox', { name: 'Extension tool ID' });
    fireEvent.change(tool, { target: { value: '3' } }); fireEvent.blur(tool);
    const base = screen.getByRole('textbox', { name: 'Base ID' }) as HTMLInputElement;
    fireEvent.change(base, { target: { value: '3' } }); fireEvent.blur(base);
    fireEvent.change(base, { target: { value: '0' } }); fireEvent.blur(base);
    expect(base.value).toBe('1');
    fireEvent.change(base, { target: { value: '1.5' } }); fireEvent.blur(base);
    expect(screen.getByText('Enter a whole number')).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Extension frame mode' }), { target: { value: 'baked' } });
    await waitFor(() => expect(f.execute.mock.calls.at(-1)?.[1]).toMatchObject({
      vendor: 'extension-vendor', toolId: 3, baseId: 1, frameMode: 'baked', download: false,
    }));
    act(() => { release(); });
    await waitFor(() => expect(screen.queryByRole('option', { name: 'Extension vendor' })).toBeNull());
    await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    expect(f.execute.mock.calls.at(-1)?.[1]).toEqual({ vendor: 'abb-rapid', pathPath: 'Cell/Program1', download: false });
  });

  it('passes an explicit CONNECT interface and refreshes after the configuration changes', async () => {
    const f = fixture();
    const { _commitInterfaces, _resetConnectStore } = await import('../src/core/hmi/connect-state');
    const { getConnectSnapshot } = await import('../src/core/hmi/connect-state');
    const previous = getConnectSnapshot().interfaces;
    offs.push(() => { _resetConnectStore(); _commitInterfaces(++interfaceSeq, previous); });
    act(() => { _commitInterfaces(++interfaceSeq, [
      { id: 'robot-a', type: 'UniversalRobots', signals: [] },
      { id: 'robot-b', type: 'Kuka', signals: [] },
    ] as never); });
    Object.assign(f.path.targets[0], { setSignalAddr: 'one#output' });
    f.open(); await screen.findByRole('option', { name: 'robot-b (Kuka)' });
    fireEvent.change(screen.getByRole('combobox', { name: 'I/O numbers from' }), { target: { value: 'robot-b' } });
    await waitFor(() => expect(f.execute.mock.calls.at(-1)?.[1]).toMatchObject({ interface: 'robot-b' }));
    const count = f.execute.mock.calls.length;
    act(() => { _commitInterfaces(++interfaceSeq, [
      { id: 'robot-a', type: 'UniversalRobots', signals: [] }, { id: 'robot-c', type: 'Fanuc', signals: [] },
    ] as never); });
    await screen.findByRole('option', { name: 'robot-b (not configured)' });
    await waitFor(() => expect(f.execute.mock.calls.length).toBeGreaterThan(count));
    expect(f.execute.mock.calls.at(-1)?.[1]).toMatchObject({ interface: 'robot-b' });
    act(() => { _commitInterfaces(++interfaceSeq, [{ id: 'robot-a', type: 'UniversalRobots', signals: [] }] as never); });
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'I/O numbers from' })).toBeNull());
    await waitFor(() => expect(f.execute.mock.calls.at(-1)?.[1]).not.toHaveProperty('interface'));
  });

  it('ignores a late preview from previous option values', async () => {
    const f = fixture(); let finish!: (result: Awaited<ReturnType<typeof commandRegistry.execute>>) => void;
    const execute = vi.spyOn(commandRegistry, 'execute');
    execute.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    f.open(); await waitFor(() => expect(finish).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Snap linear speed to predefined ABB speed' }));
    await screen.findByRole('textbox', { name: 'Program preview: Main.mod' });
    expect(f.execute.mock.calls.at(-1)?.[1]).toMatchObject({ snapToPredefined: false });
    await act(async () => { finish({ ok: true, value: { ok: true, files: [{ fileName: 'Old.mod', content: 'stale options' }] } }); });
    expect(screen.queryByRole('textbox', { name: 'Program preview: Old.mod' })).toBeNull();
  });

});
