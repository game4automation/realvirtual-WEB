// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Picker popup smoke test — renders the popup with a stubbed viewer +
 * snap-hover state and asserts visibility, ESC close, and outside-click close.
 *
 * Full E2E (hover near snap -> marker -> click -> picker -> place) is
 * out of scope for unit tests since it requires a fully wired RVViewer
 * with renderer + layout-planner. Asset placement is exercised separately
 * via snap-placement-validation + scene-mutations tests.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { _resetWindowStack, stackEntries } from '../src/core/hmi/window-stack';
import { Object3D } from 'three';
import { SnapPointPickerPopup } from '../src/plugins/snap-point/SnapPointPickerPopup';
import {
  snapHoverStore,
} from '../src/plugins/snap-point/snap-hover-store';
import type { SnapPoint } from '../src/core/engine/rv-snap-point-registry';
import { useMobileLayout } from '../src/hooks/use-mobile-layout';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { snapAttach } from '../src/plugins/layout-planner/planner-socket-commands';
import { RvDocument } from '../src/core/ops/rv-document';
import { MacroRecorder, macroBookOf, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setSceneStore, getSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { ensureEntryIndex } from '../src/plugins/snap-point/library-snap-index';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { findCompatibleLibraryAssets } from '../src/plugins/snap-point/library-snap-index';
import { registerLibrarySourceProvider } from '../src/core/library/library-source-registry';

// The popup picks its layout from useMobileLayout(): desktop anchors next to the
// snap point (left/top from the screen anchor); mobile docks it centre-bottom
// (left:50%, transform). The headless test viewport is narrow, so without this
// mock useMobileLayout() returns true and the anchored-position assertion would
// be viewport-dependent. Mock it so each test pins the layout it exercises.
vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/hooks/use-mobile-layout')>()),
  useMobileLayout: vi.fn(() => false),
}));
const mockUseMobileLayout = vi.mocked(useMobileLayout);

// The compatible-asset lookup loads GLBs; the dispatch tests only need a list.
vi.mock('../src/plugins/snap-point/library-snap-index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/plugins/snap-point/library-snap-index')>()),
  findCompatibleLibraryAssets: vi.fn(async () => []),
  ensureEntryIndex: vi.fn(async () => null),
}));
const mockFindCompatible = vi.mocked(findCompatibleLibraryAssets);

function makeSnap(id: string): SnapPoint {
  const n = new Object3D();
  n.name = 'Snap-ZN-convroll';
  return {
    id,
    object3D: n,
    dir: { axis: 'Z', sign: 'N', code: 'ZN' },
    typeId: 'convroll',
    ownerRoot: n,
    scenePath: 'Snap-ZN-convroll',
    occupied: false,
  };
}

function makeViewerStub() {
  // Empty viewer — picker reads catalogs via useSyncExternalStore which
  // tolerates null subscribe/getSnapshot.
  return {
    getPlugin: () => undefined,
  };
}

describe('SnapPointPickerPopup', () => {
  beforeEach(() => {
    snapHoverStore.reset();
    cleanup();
    mockUseMobileLayout.mockReturnValue(false); // default: desktop layout
  });

  it('renders nothing when picker is closed', () => {
    const { container } = render(<SnapPointPickerPopup viewer={makeViewerStub() as never} />);
    expect(container.querySelector('[data-testid="snap-picker-popup"]')).toBeNull();
  });

  it('renders the popup when picker is open', () => {
    const sp = makeSnap('a');
    snapHoverStore.openPicker(sp, { x: 100, y: 100 });
    render(<SnapPointPickerPopup viewer={makeViewerStub() as never} />);
    expect(screen.getByTestId('snap-picker-popup')).toBeTruthy();
  });

  it('displays the typeId in the title', () => {
    const sp = makeSnap('a');
    snapHoverStore.openPicker(sp, { x: 100, y: 100 });
    render(<SnapPointPickerPopup viewer={makeViewerStub() as never} />);
    expect(screen.getByText('convroll', { exact: false })).toBeTruthy();
  });

  it('shows empty-state when no compatible library entries exist', async () => {
    const sp = makeSnap('a');
    snapHoverStore.openPicker(sp, { x: 100, y: 100 });
    render(<SnapPointPickerPopup viewer={makeViewerStub() as never} />);
    // Wait for the async loader to settle (Promise.resolve microtask)
    await new Promise((r) => setTimeout(r, 50));
    const popup = screen.getByTestId('snap-picker-popup');
    expect(popup.textContent ?? '').toMatch(/no compatible/i);
  });

  it('positions the popup near the screen anchor (desktop)', () => {
    mockUseMobileLayout.mockReturnValue(false);
    const sp = makeSnap('a');
    snapHoverStore.openPicker(sp, { x: 200, y: 150 });
    render(<SnapPointPickerPopup viewer={makeViewerStub() as never} />);
    const popup = screen.getByTestId('snap-picker-popup') as HTMLElement;
    // Desktop anchors the popup at screenPos + 12 px (hard-coded in the popup).
    const cs = window.getComputedStyle(popup);
    expect(cs.left).toBe('212px');
    expect(cs.top).toBe('162px');
    expect(cs.transform).toBe('none'); // anchored, not centre-translated
  });

  it('docks the popup centre-bottom on mobile (not anchored)', () => {
    mockUseMobileLayout.mockReturnValue(true);
    const sp = makeSnap('a');
    snapHoverStore.openPicker(sp, { x: 200, y: 150 });
    render(<SnapPointPickerPopup viewer={makeViewerStub() as never} />);
    const popup = screen.getByTestId('snap-picker-popup') as HTMLElement;
    const cs = window.getComputedStyle(popup);
    // Mobile centres horizontally (translateX(-50%)) and ignores the anchor —
    // it must NOT sit at the desktop-anchored 212px / 162px.
    expect(cs.transform).not.toBe('none');
    expect(cs.top).not.toBe('162px');
  });

  // ── plan-499 follow-up: the picker entry is a view of `layout.snapAttach` ──

  const ENTRY = { id: 'conv-1', name: 'Conveyor 1', category: 'Conveyor', glbUrl: 'x.glb' };

  /** A viewer with a planner whose placement `p1` owns the target snap. */
  function makeWiredViewer(sp: SnapPoint, placedId: string | null) {
    const snapshot = { catalogs: new Map([['cat', { entries: [ENTRY] }]]) };
    const planner = {
      store: { subscribe: () => () => {}, getSnapshot: () => snapshot },
      findPlacedIdByRoot: vi.fn(() => placedId),
      placeAtSnap: vi.fn(async () => 'direct-id'),
    };
    const registry = { getByOwnerRoot: () => [sp] };
    const viewer = {
      registry: { getAddressForNode: vi.fn(() => '#snap-fixture') },
      getPlugin: (id: string) => (id === 'layout-planner' ? planner : id === 'snap-point' ? { getRegistry: () => registry } : undefined),
    };
    return { viewer, planner };
  }

  function openWithEntry(): SnapPoint {
    const sp = makeSnap('a');
    mockFindCompatible.mockResolvedValue([{ entry: ENTRY as never, ownSnapName: 'Snap-ZP-convroll' }]);
    snapHoverStore.openPicker(sp, { x: 100, y: 100 });
    return sp;
  }

  it('clicking an entry dispatches exactly one layout.snapAttach and closes on success', async () => {
    const sp = openWithEntry();
    const { viewer, planner } = makeWiredViewer(sp, 'p1');
    const exec = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: { id: 'new' } });
    try {
      render(<SnapPointPickerPopup viewer={viewer as never} />);
      fireEvent.click(await screen.findByTestId('library-item'));
      await waitFor(() => expect(exec).toHaveBeenCalledTimes(1));
      expect(exec).toHaveBeenCalledWith(
        'layout.snapAttach',
        { targetId: 'p1', catalogId: 'conv-1', targetSnapName: 'Snap-ZN-convroll', ownSnapName: 'Snap-ZP-convroll' },
        expect.objectContaining({ origin: 'ui', buttonKey: 'layout.snapAttach', viewer }),
      );
      expect(planner.placeAtSnap).not.toHaveBeenCalled();
      await waitFor(() => expect(snapHoverStore.getState().pickerOpen).toBe(false));
    } finally {
      exec.mockRestore();
    }
  });

  it('offers a part of an attached library project and attaches it with its library id (LOP #915 a)', async () => {
    // The online library lives in the library source registry, not in the planner catalogs.
    const GRIPPER = { id: 'grippers-schunk-egh80', name: 'SCHUNK EGH 80', category: 'Grippers', glbUrl: 'g.glb',
      libraryOrigin: { providerId: 'library-projects', sourceId: 'prj_fixture_library' } };
    const offProvider = registerLibrarySourceProvider({ id: 'lop915-fixture', listSources: () => [{
      id: 'prj_fixture_library', label: 'Fixture library', kind: 'url', writable: false, loaded: true, listEntries: () => [GRIPPER] }],
      subscribe: () => () => {} } as never);
    const sp = makeSnap('flange');
    mockFindCompatible.mockImplementation(async (entries) => (entries as Array<{ id: string }>).some(e => e.id === GRIPPER.id)
      ? [{ entry: GRIPPER as never, ownSnapName: 'Snap-ZB-robotflange' }] : []);
    snapHoverStore.openPicker(sp, { x: 100, y: 100 });
    const { viewer } = makeWiredViewer(sp, 'robot-1');
    const exec = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: { id: 'new' } });
    try {
      render(<SnapPointPickerPopup viewer={viewer as never} />);
      fireEvent.click(await screen.findByTestId('library-item'));
      await waitFor(() => expect(exec).toHaveBeenCalledTimes(1));
      expect(exec).toHaveBeenCalledWith('layout.snapAttach',
        expect.objectContaining({ targetId: 'robot-1', catalogId: GRIPPER.id, libraryProjectId: 'prj_fixture_library' }),
        expect.anything());
    } finally {
      exec.mockRestore(); offProvider(); mockFindCompatible.mockReset(); mockFindCompatible.mockResolvedValue([]);
    }
  });

  it('retargets to an alternate snap under the same click when the anchor accepts nothing (LOP #915 a)', async () => {
    const tcp: SnapPoint = { ...makeSnap('tcp'), typeId: 'robottcp' }, flange: SnapPoint = { ...makeSnap('flange'), typeId: 'robotflange' };
    mockFindCompatible.mockImplementation(async (_e, typeId) => typeId === 'robotflange'
      ? [{ entry: ENTRY as never, ownSnapName: 'Snap-ZB-robotflange' }] : []);
    snapHoverStore.openPicker(tcp, { x: 100, y: 100 }, [tcp, flange]);
    const { viewer } = makeWiredViewer(tcp, 'robot-1');
    try {
      render(<SnapPointPickerPopup viewer={viewer as never} />);
      await waitFor(() => expect(snapHoverStore.getState().pickerAnchor).toBe(flange));
      expect(await screen.findByTestId('library-item')).toBeTruthy();
    } finally {
      mockFindCompatible.mockReset(); mockFindCompatible.mockResolvedValue([]);
    }
  });

  it('a refused attach shows the command reason and keeps the picker open', async () => {
    const sp = openWithEntry();
    const { viewer } = makeWiredViewer(sp, 'p1');
    const exec = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({
      ok: false, kind: 'disabled', reason: 'Snap "Snap-ZN-convroll" not free or not found',
    });
    try {
      render(<SnapPointPickerPopup viewer={viewer as never} />);
      fireEvent.click(await screen.findByTestId('library-item'));
      expect(await screen.findByText('Snap "Snap-ZN-convroll" not free or not found')).toBeTruthy();
      expect(exec).toHaveBeenCalledTimes(1);
      expect(snapHoverStore.getState().pickerOpen).toBe(true);
    } finally {
      exec.mockRestore();
    }
  });

  it('a main-model snap dispatches its identity address and explicit own snap', async () => {
    const sp = openWithEntry();
    const { viewer, planner } = makeWiredViewer(sp, null);
    const exec = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: { id: 'new' } });
    try {
      render(<SnapPointPickerPopup viewer={viewer as never} />);
      fireEvent.click(await screen.findByTestId('library-item'));
      await waitFor(() => expect(exec).toHaveBeenCalledOnce());
      expect(exec).toHaveBeenCalledWith('layout.snapAttach', expect.objectContaining({ targetId: null, targetAddress: '#snap-fixture', ownSnapName: 'Snap-ZP-convroll' }), expect.objectContaining({ origin: 'ui' }));
      expect(planner.placeAtSnap).not.toHaveBeenCalled();
    } finally {
      exec.mockRestore();
    }
  });
  it('uses the node address for duplicate names within a placement', async () => {
    const sp = openWithEntry();
    const { viewer, planner } = makeWiredViewer(sp, 'p1');
    const duplicate = makeSnap('other');
    const original = viewer.getPlugin;
    viewer.getPlugin = (id: string) => id === 'snap-point'
      ? { getRegistry: () => ({ getByOwnerRoot: () => [duplicate, sp] }) } : original(id) as never;
    const exec = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: { id: 'new' } });
    try {
      render(<SnapPointPickerPopup viewer={viewer as never} />);
      fireEvent.click(await screen.findByTestId('library-item'));
      await waitFor(() => expect(exec).toHaveBeenCalledOnce());
      expect(exec).toHaveBeenCalledWith('layout.snapAttach', expect.objectContaining({ targetId: 'p1', targetAddress: '#snap-fixture', ownSnapName: 'Snap-ZP-convroll' }), expect.objectContaining({ origin: 'ui' }));
      expect(planner.placeAtSnap).not.toHaveBeenCalled();
    } finally { exec.mockRestore(); }
  });

  it('an occupied target dispatches no placement', async () => {
    const sp = openWithEntry(); sp.occupied = true;
    const { viewer, planner } = makeWiredViewer(sp, null);
    const exec = vi.spyOn(commandRegistry, 'execute');
    try {
      render(<SnapPointPickerPopup viewer={viewer as never} />);
      fireEvent.click(await screen.findByTestId('library-item'));
      expect(exec).not.toHaveBeenCalled();
      expect(planner.placeAtSnap).not.toHaveBeenCalled();
    } finally { exec.mockRestore(); }
  });

});

describe('snap picker on the window stack (plan-2578 W8, Codex P2-5)', () => {
  // cleanup() first, like the describe above: a popup still mounted by an earlier test subscribes to the
  // same store and would render a second picker on the next openPicker().
  beforeEach(() => { cleanup(); snapHoverStore.reset(); _resetWindowStack(); mockUseMobileLayout.mockReturnValue(false); });
  afterEach(() => { cleanup(); snapHoverStore.reset(); _resetWindowStack(); });

  it('with a floating window underneath, Escape closes the picker first, the window next', () => {
    const panelClose = vi.fn();
    snapHoverStore.openPicker(makeSnap('a'), { x: 100, y: 100 });
    render(<>
      <FloatingPanel open title="Panel" panelId="snap-escape-test" role="dialog" aria-label="Panel"
        anchorToClick={false} persistGeometry={false} onClose={panelClose}>
        <div>panel body</div>
      </FloatingPanel>
      <SnapPointPickerPopup viewer={makeViewerStub() as never} />
    </>);
    expect(screen.getByTestId('snap-picker-popup')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(snapHoverStore.getState().pickerOpen).toBe(false);
    expect(screen.queryByTestId('snap-picker-popup')).toBeNull();
    expect(panelClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(panelClose).toHaveBeenCalledOnce();
  });

  it('releases its entry on close and on unmount (teardown)', () => {
    snapHoverStore.openPicker(makeSnap('a'), { x: 100, y: 100 });
    const view = render(<SnapPointPickerPopup viewer={makeViewerStub() as never} />);
    expect(stackEntries().map((e) => e.id)).toEqual(['snap-picker']);
    act(() => { snapHoverStore.closePicker(); });
    expect(stackEntries()).toEqual([]);
    act(() => { snapHoverStore.openPicker(makeSnap('b'), { x: 50, y: 50 }); });
    expect(stackEntries().map((e) => e.id)).toEqual(['snap-picker']);
    view.unmount();
    expect(stackEntries()).toEqual([]);
  });
});


describe('layout.snapAttach effective snap recording and address replay (plan-2671)', () => {
  const entry = { id: 'command-conveyor', name: 'Conveyor', category: 'Conveyor', glbUrl: 'fixture.glb' };
  const index = (names: string[]) => ({ snaps: names.map(nodeName => ({ nodeName, typeId: 'convroll', flow: nodeName === 'input' ? 'in' : 'out' })) });
  let previousScene: ReturnType<typeof getSceneStore>;
  beforeEach(() => { previousScene = getSceneStore(); setSceneStore(null as never); });
  afterEach(() => { setSceneStore(previousScene as never); setActiveAssetContext(null); vi.mocked(ensureEntryIndex).mockReset(); });

  function commandFixture() {
    const root = new Object3D(), other = makeSnap('other'), selected = makeSnap('selected');
    root.add(other.object3D, selected.object3D);
    // Same visible name, distinct node addresses. Address lookup may NEVER use that name.
    const target = { ...selected, ownerRoot: root };
    const duplicate = { ...other, ownerRoot: root };
    const document = new RvDocument({ id: 'snap-recording', name: 'Snaps', mode: 'scene', executor: {
      async applyForward() {}, async applyInverse() {},
    } });
    const registry = new CommandRegistry();
    const placeAtSnap = vi.fn(async (_entry, snap, ownSnapName: string) => {
      expect(snap).toBe(target);
      await document.applyOp({ id: `snap-op-${document.changeSeq}`, ts: Date.now(), schemaV: 1,
        kind: 'setField', nodePath: 'Cell', componentType: 'Fixture', fieldName: 'OwnSnap', value: ownSnapName, prev: '' });
      return 'new-placement';
    });
    const planner = { getPlacedRootById: () => root, placeAtSnap,
      store: { getSnapshot: () => ({ catalogs: new Map([['fixture', { entries: [entry] }]]) }) } };
    const viewer = { modes: { activeMode: 'planner' }, currentModelRoot: root,
      registry: { readStoredRef: (_scope: unknown, ref: { address: string }) => ref.address === '#selected'
        ? { status: 'resolved', node: target.object3D } : { status: 'unresolved' } },
      getPlugin: (id: string) => id === 'layout-planner' ? planner : id === 'snap-point'
        ? { getRegistry: () => ({ getAll: () => [duplicate, target], getByOwnerRoot: () => [duplicate, target] }) } : undefined,
    } as never;
    registry.register({ id: 'layout.snapAttach', label: 'Attach', readOnly: false, macro: true, scope: 'none',
      available: true, unavailableReason: 'unavailable', argsSchema: { targetId: 'string', targetAddress: 'string', catalogId: 'string', ownSnapName: 'string', flow: 'string' },
      impl: async () => snapAttach, eagerImpl: snapAttach });
    vi.mocked(findCompatibleLibraryAssets).mockResolvedValue([{ entry: entry as never, ownSnapName: 'first' }]);
    vi.mocked(ensureEntryIndex).mockResolvedValue(index(['first', 'second', 'input']) as never);
    return { document, registry, viewer, placeAtSnap, target };
  }

  it.each([undefined, 'in'] as const)('records the chosen ownSnapName for legacy MCP callers (flow=%s) and replays after index reordering', async flow => {
    const f = commandFixture(), recorder = new MacroRecorder();
    try {
      recorder.start(f.document, macroBookOf(f.document), 'attach', { name: 'Snaps' });
      const args = { targetId: 'p1', targetAddress: '#selected', catalogId: entry.id, ...(flow ? { flow } : {}) };
      const result = await runCommandStep({ command: 'layout.snapAttach', args, viewer: f.viewer, registry: f.registry, recorder, doc: f.document });
      expect(result.result.ok).toBe(true); expect(result.recorded).toBe(true);
      const step = macroBookOf(f.document).macros.get('attach')!.steps[0] as RvMacroCommandStep;
      expect(step.args.ownSnapName).toBe('first'); expect(step.args.targetAddress).toBe('#selected');
      vi.mocked(findCompatibleLibraryAssets).mockResolvedValue([{ entry: entry as never, ownSnapName: 'second' }]);
      vi.mocked(ensureEntryIndex).mockResolvedValue(index(['second', 'input', 'first']) as never);
      f.placeAtSnap.mockClear();
      expect(await f.registry.execute('layout.snapAttach', step.args, { origin: 'mcp', viewer: f.viewer })).toMatchObject({ ok: true });
      expect(f.placeAtSnap).toHaveBeenCalledWith(entry, f.target, 'first');
    } finally { recorder._resetForTest(); f.document.dispose(); }
  });

  it('passes an explicit ownSnapName through flow selection and refuses an occupied address', async () => {
    const f = commandFixture();
    try {
      const args = { targetAddress: '#selected', catalogId: entry.id, ownSnapName: 'second', flow: 'in' };
      expect(await f.registry.execute('layout.snapAttach', args, { origin: 'mcp', viewer: f.viewer })).toMatchObject({ ok: true });
      expect(f.placeAtSnap).toHaveBeenLastCalledWith(entry, f.target, 'second');
      f.placeAtSnap.mockClear(); f.target.occupied = true;
      expect(await f.registry.execute('layout.snapAttach', args, { origin: 'mcp', viewer: f.viewer })).toMatchObject({ ok: false, reason: 'The target snap is already occupied' });
      expect(f.placeAtSnap).not.toHaveBeenCalled();
    } finally { f.document.dispose(); }
  });

  it('an unresolved address is refused even when the name matches another free snap', async () => {
    const f = commandFixture();
    try {
      expect(await f.registry.execute('layout.snapAttach', { targetId: 'p1', targetAddress: '#missing', targetSnapName: f.target.object3D.name, catalogId: entry.id }, { origin: 'mcp', viewer: f.viewer })).toMatchObject({ ok: false, reason: 'Snap address "#missing" not found' });
      expect(f.placeAtSnap).not.toHaveBeenCalled();
    } finally { f.document.dispose(); }
  });
});
