// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Object3D } from 'three';
import { ThemeProvider } from '@mui/material/styles';
import type { RVViewer } from '../src/core/rv-viewer';
import { EventEmitter } from '../src/core/rv-events';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { ContextMenuStore } from '../src/core/hmi/context-menu-store';
import { ContextMenuLayer } from '../src/core/hmi/ContextMenuLayer';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { ParametricWindowsHost } from '../src/core/hmi/ParametricWindowsHost';
import { parametricWindowsFor } from '../src/core/hmi/parametric-window-store';
import { parametricStoreFor } from '../src/core/editor/rv-parametric-edit-store';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { CommandRegistry, commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { defineParametricQuickEditFeature, PARAMETRIC_PANEL } from '../src/features/parametric-quick-edit.register';
import type { FeatureLoader } from '../src/core/rv-feature-loader';
import { activate } from '../src/features/parametric-quick-edit.body';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import ParametricValuesField, { GENERATED_FAMILY_HINT, PARAMETERS_READONLY_HINT, PLACED_FAMILY_IN_EDITOR_HINT } from '../src/core/hmi/rv-parametric-values-editor';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { panelOpeners } from '../src/core/hmi/panel-registry';
import { userEvent } from 'vitest/browser';
import { flushNow, isRecordingTicks, setRecordingTicks } from '../src/hooks/shared-ui-ticker';

vi.mock('../src/hooks/use-mobile-layout', async original => ({
  ...await original<typeof import('../src/hooks/use-mobile-layout')>(), useMobileLayout: () => false,
}));
// A start layout opens no windows on a compact viewport; the restore test below needs desktop.
vi.mock('../src/hooks/mobile-breakpoint', async original => ({
  ...await original<typeof import('../src/hooks/mobile-breakpoint')>(), isCompactViewport: () => false,
}));

// Fetch both React.lazy chunks and the panel-command implementation outside the test limit.
await Promise.all([
  import('../src/core/hmi/ParametricWindow'),
  import('../src/core/hmi/rv-parametric-params-editor'),
  import('../src/core/hmi/ui-panel-command-impl'),
]);
beforeAll(async () => {
  ensureUiPanelCommandsRegistered(commandRegistry);
  // Registry preload completes before any window-opening interaction.
  await commandRegistry.preload(['ui.panel.open']);
});

const releases: (() => void)[] = [];
let previousRecordingTicks: boolean;
beforeEach(() => { previousRecordingTicks = isRecordingTicks(); setRecordingTicks(true); });

async function finishOpeningParametricWindow<T>(command: Promise<T>): Promise<T> {
  let result!: T;
  // Command completion and both React.lazy imports make the window shell ready to commit.
  await act(async () => {
    result = await command;
    await import('../src/core/hmi/ParametricWindow');
    await import('../src/core/hmi/rv-parametric-params-editor');
  });
  return result;
}

async function parameterEditorCommitted(dialog: HTMLElement): Promise<void> {
  // The nested Suspense editor exposes only its DOM commit, observed once without a deadline.
  await new Promise<void>(resolve => {
    const ready = () => {
      if (!within(dialog).queryByRole('textbox', { name: /Length/ })) return;
      observer.disconnect(); resolve();
    };
    const observer = new MutationObserver(ready);
    releases.push(() => observer.disconnect());
    observer.observe(dialog, { childList: true, subtree: true, attributes: true });
    ready();
  });
}

async function refreshWindows(store: ReturnType<typeof parametricWindowsFor>, change: () => void) {
  let unsubscribe = () => {};
  const published = new Promise<void>(resolve => {
    unsubscribe = store.subscribe(() => { unsubscribe(); resolve(); });
  });
  releases.push(unsubscribe);
  // The store publication follows its queued refresh; async act commits the subscribed host.
  await act(async () => { change(); await published; });
}

function fixture() {
  const bus = new EventEmitter();
  const root = new Object3D();
  const nodes = new Map<string, Object3D>();
  const addresses = new Map<Object3D, string>();
  const paths = new Map<string, Object3D>();
  const canvas = document.createElement('canvas'); canvas.tabIndex = 0; document.body.append(canvas);
  let pending = false;
  const viewer = {
    currentModelRoot: root, modes: { activeMode: 'planner' },
    renderer: { domElement: canvas }, getPlugin: () => undefined,
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
    on: bus.on.bind(bus), uiRegistry: new UIPluginRegistry(), contextMenu: new ContextMenuStore(),
    registry: {
      getNodeByAddress: (id: string, occurrence: string) => nodes.get(`${occurrence}#${id}`) ?? null,
      getAddressForNode: (n: Object3D) => addresses.get(n) ?? null,
      getNode: (path: string) => paths.get(path) ?? null,
      getPathForNode: (n: Object3D) => [...paths].find(([, node]) => node === n)?.[0] ?? null,
      resolveRefInOccurrence: () => ({ status: pending ? 'pending' : 'unresolved', reason: 'missing' }),
    },
    features: { ensure: vi.fn(async () => { activate(viewer); }) },
    // The body's lifecycle owner (plan-2578 P4-9) is a core plugin of the viewer.
    use: vi.fn(),
  } as unknown as RVViewer;
  const add = (occurrence: string, name: string) => {
    const node = new Object3D(); node.name = name; setNodeId(node, 'shared-family');
    node.userData._layoutId = occurrence;
    node.userData.realvirtual = { ParametricComponent: { ApiVersion: 1, Code: '', Values: { L: 20, B: 30 }, Params: [
      { Name: 'L', Label: 'Length', Type: 'number', Unit: 'mm', Min: 10, Max: 100, Step: 1, Default: 20, Group: 'Dimensions' },
      { Name: 'B', Label: 'Width', Type: 'number', Unit: 'mm', Min: 10, Max: 100, Step: 1, Default: 30, Advanced: true },
    ] } };
    const address = `${occurrence}#shared-family`;
    root.add(node); nodes.set(address, node); addresses.set(node, address); paths.set(name, node);
    return { node, address };
  };
  const a = add('placement-a', 'Frame A'); const b = add('placement-b', 'Frame B');
  const store = parametricWindowsFor(viewer);
  const registry = new CommandRegistry(); ensureUiPanelCommandsRegistered(registry);
  ensureUiPanelCommandsRegistered(commandRegistry);
  defineParametricQuickEditFeature({ define() {} } as unknown as FeatureLoader);
  const open = (address = a.address, origin: 'ui' | 'mcp' = 'ui') => registry.execute('ui.panel.open',
    { panelId: PARAMETRIC_PANEL, target: address }, { viewer, origin });
  releases.push(() => { store.close(); canvas.remove(); });
  const host = <ThemeProvider theme={rvDarkTheme}><ParametricWindowsHost viewer={viewer} /></ThemeProvider>;
  return { viewer, bus, root, nodes, paths, addresses, a, b, store, registry, open, host,
    setPending: (value: boolean) => { pending = value; } };
}

afterEach(() => {
  cleanup(); for (const release of releases.splice(0)) release();
  setActiveAssetContext(null); panelOpeners.delete(PARAMETRIC_PANEL); vi.restoreAllMocks();
  setRecordingTicks(previousRecordingTicks);
});

function renderParameters(f: ReturnType<typeof fixture>, maxParams?: number, nodePath = 'Frame A') {
  return render(<ThemeProvider theme={rvDarkTheme}><ParametricValuesField viewer={f.viewer} nodePath={nodePath}
    value={f.a.node.userData.realvirtual.ParametricComponent?.Values} componentType="ParametricComponent"
    fieldName="Values" signalStore={null} maxParams={maxParams} /></ThemeProvider>);
}

function openAssetContext(f: ReturnType<typeof fixture>) {
  const doc = scratchAssetDocument(f.viewer);
  Object.assign(f.viewer.modes, { activeMode: 'editor' });
  setActiveAssetContext({ viewer: f.viewer, doc });
  releases.push(() => doc.dispose());
}

describe('parameter readonly explanations', () => {
  it.each(['hmi', 'viewer', 'operation'])('explains disabled fields in %s without an asset context or placement', async mode => {
    const f = fixture();
    Object.assign(f.viewer.modes, { activeMode: mode });
    delete f.a.node.userData._layoutId;
    renderParameters(f);
    expect(screen.getByTestId('rv-parametric-readonly-hint').textContent).toBe(PARAMETERS_READONLY_HINT);
    expect(screen.getByRole('note').textContent).toBe(PARAMETERS_READONLY_HINT);
    expect((await screen.findByRole('textbox', { name: /Length/ }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Reset all' })).toBeNull();
    expect(screen.queryByTestId('rv-parametric-placed-hint')).toBeNull();
  });

  it.each([false, true])('keeps an ordinary family editable without a hint (Asset Editor: %s)', async inEditor => {
    const f = fixture();
    if (inEditor) { delete f.a.node.userData._layoutId; openAssetContext(f); }
    renderParameters(f);
    expect((await screen.findByRole('textbox', { name: /Length/ }) as HTMLInputElement).disabled).toBe(false);
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.getByRole('button', { name: 'Reset all' })).toBeTruthy();
  });

  it('does not mistake an asset context retained in HMI for the Asset Editor', async () => {
    const f = fixture();
    delete f.a.node.userData._layoutId;
    openAssetContext(f);
    Object.assign(f.viewer.modes, { activeMode: 'hmi' });
    renderParameters(f);
    expect(screen.getByRole('note').textContent).toBe(PARAMETERS_READONLY_HINT);
    expect((await screen.findByRole('textbox', { name: /Length/ }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Reset all' })).toBeNull();
  });

  it('keeps only the existing hint for a family inside a placed asset in the editor', async () => {
    const f = fixture();
    openAssetContext(f);
    const placed = new Object3D(); placed.name = 'Placed';
    placed.userData.realvirtual = { AssetReference: { assetId: 'placed-asset', path: 'placed.glb' } };
    f.root.add(placed); placed.add(f.a.node);
    f.paths.delete('Frame A'); f.paths.set('Placed', placed); f.paths.set('Placed/Frame A', f.a.node);
    renderParameters(f, undefined, 'Placed/Frame A');
    expect(screen.getByTestId('rv-parametric-placed-hint').textContent).toBe(PLACED_FAMILY_IN_EDITOR_HINT);
    expect(screen.getAllByRole('note')).toHaveLength(1);
    expect(screen.queryByTestId('rv-parametric-readonly-hint')).toBeNull();
    expect((await screen.findByRole('textbox', { name: /Length/ }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Reset all' })).toBeNull();
  });

  it('explains a component carried by generated family content', async () => {
    const f = fixture();
    openAssetContext(f);
    const parent = new Object3D(); parent.name = 'Parent family';
    parent.userData.realvirtual = { ParametricComponent: { ...f.a.node.userData.realvirtual.ParametricComponent } };
    const generated = new Object3D(); generated.name = '_Generated';
    f.root.add(parent); parent.add(generated); generated.add(f.a.node);
    renderParameters(f);
    expect(screen.getByRole('note').textContent).toBe(GENERATED_FAMILY_HINT);
    expect(screen.getAllByRole('note')).toHaveLength(1);
    expect((await screen.findByRole('textbox', { name: /Length/ }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Reset all' })).toBeNull();
  });

  it('keeps only the existing invalid-family error for invalid data', () => {
    const f = fixture();
    delete f.a.node.userData.realvirtual.ParametricComponent;
    renderParameters(f);
    expect(screen.getByText(/Invalid family:/)).toBeTruthy();
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.queryByTestId('rv-parametric-mask')).toBeNull();
  });

  it.each([false, true])('reacts to the shared readonly policy before any interaction (Asset Editor: %s)', async inEditor => {
    const f = fixture();
    if (inEditor) { delete f.a.node.userData._layoutId; openAssetContext(f); }
    renderParameters(f);
    const input = await screen.findByRole('textbox', { name: /Length/ }) as HTMLInputElement;
    expect(input.disabled).toBe(false);
    expect(screen.queryByRole('note')).toBeNull();
    let release!: () => void;
    act(() => { release = setViewLockPolicy({ readOnlyInspector: true }); });
    releases.push(release);
    expect(screen.getByRole('note').textContent).toBe(PARAMETERS_READONLY_HINT);
    expect(input.disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Reset all' })).toBeNull();
    act(() => release());
    expect(input.disabled).toBe(false);
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.getByRole('button', { name: 'Reset all' })).toBeTruthy();
  });

  it('wraps the same explanation in the compact parameter mask', async () => {
    const f = fixture();
    Object.assign(f.viewer.modes, { activeMode: 'hmi' });
    delete f.a.node.userData._layoutId;
    renderParameters(f, 4);
    const hint = screen.getByTestId('rv-parametric-readonly-hint');
    expect(hint.textContent).toBe(PARAMETERS_READONLY_HINT);
    expect(hint.getAttribute('role')).toBe('note');
    expect(getComputedStyle(hint).whiteSpace).toBe('normal');
    expect(getComputedStyle(hint).overflowWrap).toBe('anywhere');
    expect((await screen.findByRole('textbox', { name: /Length/ }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Reset all' })).toBeNull();
  });
});

describe('addressed parametric windows', () => {
  it('explains readonly parameters in the HMI window before any edit', async () => {
    const f = fixture();
    Object.assign(f.viewer.modes, { activeMode: 'hmi' });
    delete f.a.node.userData._layoutId;
    render(f.host);
    await finishOpeningParametricWindow(f.open());
    const dialog = screen.getByRole('dialog', { name: 'Frame A' });
    await parameterEditorCommitted(dialog);
    expect(within(dialog).getByTestId('rv-parametric-readonly-hint').textContent).toBe(PARAMETERS_READONLY_HINT);
    const hint = within(dialog).getByRole('note');
    expect(getComputedStyle(hint).whiteSpace).toBe('normal');
    expect(getComputedStyle(hint).overflowWrap).toBe('anywhere');
    expect((within(dialog).getByRole('textbox', { name: /Length/ }) as HTMLInputElement).disabled).toBe(true);
    expect(within(dialog).queryByRole('button', { name: 'Reset all' })).toBeNull();
  });

  it('shows the rebuilt family values after a placement rebuild (bake revision), not the disposed node', async () => {
    // nighttest 2026-11-08: RESET ALL in the inspector rebuilt the placement; the open
    // window kept rendering the old node's Values (4000/3000/2000 instead of the defaults).
    const f = fixture();
    const bake = { revision: 0 };
    (f.viewer as unknown as { bakeRegistry: { revision: number } }).bakeRegistry = bake;
    render(f.host);
    // The open command and lazy window modules commit the dialog.
    await finishOpeningParametricWindow(f.open());
    const dialog = screen.getByRole('dialog', { name: 'Frame A' });
    // The nested parameter editor's DOM commit makes the initial value readable.
    await parameterEditorCommitted(dialog);
    expect((within(dialog).getByRole('textbox', { name: /Length/ }) as HTMLInputElement).value).toBe('20');
    // The rebuild replaces the family node at the same address with new Values.
    const rebuilt = new Object3D(); rebuilt.name = 'Frame A'; setNodeId(rebuilt, 'shared-family');
    rebuilt.userData._layoutId = 'placement-a';
    rebuilt.userData.realvirtual = { ParametricComponent: { ...f.a.node.userData.realvirtual.ParametricComponent, Values: { L: 77, B: 30 } } };
    f.root.remove(f.a.node); f.root.add(rebuilt);
    f.nodes.set(f.a.address, rebuilt); f.addresses.set(rebuilt, f.a.address); f.paths.set('Frame A', rebuilt);
    // The explicit UI ticker flush publishes the changed bake revision to the window.
    await act(async () => { bake.revision++; flushNow(); });
    expect((within(dialog).getByRole('textbox', { name: /Length/ }) as HTMLInputElement).value).toBe('77');
  });

  it('uses the occurrence label for a family nested inside a placement', async () => {
    const f = fixture();
    const placement = new Object3D(); placement.name = 'LoadingFrame_1';
    placement.userData._layoutId = 'placement-a';
    delete f.a.node.userData._layoutId;
    f.a.node.name = 'Frame family';
    f.root.add(placement); placement.add(f.a.node);
    render(f.host);
    // The open command and lazy window modules commit the occurrence title.
    await finishOpeningParametricWindow(f.open());
    expect(screen.getByRole('dialog', { name: 'LoadingFrame_1' })).toBeTruthy();
    expect(f.store.getSnapshot()[0].address).toBe(f.a.address);
    expect(f.store.getSnapshot()[0].title).toBe('LoadingFrame_1');
  });

  it('opens two placements sharing a NodeId; reopening raises and focuses the existing window', async () => {
    const f = fixture();
    const legacyGeometry = JSON.stringify({ x: 10, y: 20, w: 900, h: 700 });
    localStorage.setItem('rv-panel-geo:Frame A', legacyGeometry);
    releases.push(() => localStorage.removeItem('rv-panel-geo:Frame A'));
    render(f.host);
    // Each open command and its lazy modules commit before counting the two windows.
    expect(await finishOpeningParametricWindow(f.open())).toMatchObject({ ok: true });
    expect(await finishOpeningParametricWindow(f.open(f.b.address))).toMatchObject({ ok: true });
    expect(screen.getAllByRole('dialog')).toHaveLength(2);
    const a = screen.getByRole('dialog', { name: 'Frame A' }); const b = screen.getByRole('dialog', { name: 'Frame B' });
    const listed = await f.registry.execute<{ panels: { panelId: string; open: boolean }[] }>('ui.panel.list', {}, { viewer: f.viewer, origin: 'mcp' });
    expect(listed.ok && listed.value.panels.filter(p => p.panelId.startsWith('parametric-window:') && p.open)).toHaveLength(2);
    // The nested parameter editor's DOM commit makes the group and advanced fields readable.
    await parameterEditorCommitted(a);
    expect(within(a).getByText('Dimensions')).toBeTruthy();
    expect(within(a).queryByRole('textbox', { name: /Width/ })).toBeNull();
    fireEvent.click(within(a).getByText('Advanced'));
    expect(within(a).getByRole('textbox', { name: /Width/ })).toBeTruthy();
    const keys = f.store.getSnapshot().map(w => w.key);
    expect(localStorage.getItem('rv-panel-geo:Frame A')).toBe(legacyGeometry);
    expect(localStorage.getItem(`rv-panel-geo:${f.store.getSnapshot()[0].panelId}`)).toBeNull();
    await act(async () => { expect(await f.open()).toMatchObject({ ok: true }); });
    expect(f.store.getSnapshot().map(w => w.key)).toEqual(keys);
    expect(document.activeElement).toBe(a);
    expect(Number(a.style.zIndex)).toBeGreaterThan(Number(b.style.zIndex));
    // Escape synchronously publishes the close and fireEvent commits the host subscription.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Frame A' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Frame B' })).toBeTruthy();
    await act(async () => {
      expect(await f.registry.execute('ui.panel.close', { panelId: f.store.getSnapshot()[0].panelId },
        { viewer: f.viewer, origin: 'mcp' })).toMatchObject({ ok: true });
    });
    expect(f.store.getSnapshot()).toHaveLength(0);
  });

  it('does not follow selection and re-resolves replacements and renamed paths by address', async () => {
    const f = fixture(); render(f.host);
    // The open command and lazy window modules commit the initial dialog.
    await finishOpeningParametricWindow(f.open());
    expect(screen.getByRole('dialog', { name: 'Frame A' })).toBeTruthy();
    const key = f.store.getSnapshot()[0].key;
    act(() => f.bus.emit('selection-changed', { paths: ['Frame B'] }));
    expect(f.store.getSnapshot()[0].address).toBe(f.a.address);
    const edits = parametricStoreFor(f.viewer, f.a.node);
    // The removal's queued store publication commits the waiting state.
    await refreshWindows(f.store, () => { edits.update({ busy: true }); f.nodes.delete(f.a.address); f.bus.emit('layout-content-removed'); });
    expect(f.store.getSnapshot()).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toContain('Waiting for family');
    const replacement = f.a.node.clone(); replacement.name = 'Renamed frame';
    replacement.userData.realvirtual.ParametricComponent.Values.L = 45;
    // The replacement's queued store publication commits its new title and values.
    await refreshWindows(f.store, () => {
      f.root.remove(f.a.node); f.root.add(replacement);
      f.nodes.set(f.a.address, replacement); f.addresses.set(replacement, f.a.address);
      f.paths.delete('Frame A'); f.paths.set(replacement.name, replacement);
      edits.update({ busy: false }); f.bus.emit('layout-content-added');
    });
    expect(screen.getByRole('dialog', { name: 'Renamed frame' })).toBeTruthy();
    expect(f.store.getSnapshot()[0].key).toBe(key);
    // The replacement editor's nested Suspense DOM commit exposes its value.
    await parameterEditorCommitted(screen.getByRole('dialog', { name: 'Renamed frame' }));
    expect((screen.getByRole('textbox', { name: /Length/ }) as HTMLInputElement).value).toBe('45');
  });

  it('keeps pending occurrences, closes after confirmed deletion and releases its subscriptions', async () => {
    const f = fixture(); await f.open();
    f.setPending(true); f.nodes.delete(f.a.address); f.bus.emit('layout-content-removed');
    await Promise.resolve(); expect(f.store.getSnapshot()).toHaveLength(1);
    f.setPending(false); f.bus.emit('layout-content-added');
    await Promise.resolve(); expect(f.store.getSnapshot()).toHaveLength(0);
    expect(f.store.open('Frame B')).toBe('A family occurrence address is required');
    f.bus.emit('layout-content-added'); expect(f.store.getSnapshot()).toHaveLength(0);
  });

  it('closes on a document switch even if the new document has the same address', async () => {
    const f = fixture(); await f.open();
    Object.assign(f.viewer, { currentModelRoot: new Object3D() });
    f.bus.emit('model-loaded'); await Promise.resolve();
    expect(f.store.getSnapshot()).toHaveLength(0);
  });

  it('closes when its component is removed from a surviving node', async () => {
    const f = fixture(); await f.open();
    delete f.a.node.userData.realvirtual.ParametricComponent;
    f.bus.emit('editor-structure-changed'); await Promise.resolve();
    expect(f.store.getSnapshot()).toHaveLength(0);
  });

  it('closes when the asset context changes without replacing the model root', async () => {
    const f = fixture(); await f.open();
    setActiveAssetContext({ viewer: f.viewer, doc: {} as never });
    expect(f.store.getSnapshot()).toHaveLength(0);
  });

  it('shares focus and the Escape stack with other FloatingPanels without raising on a rerender', async () => {
    const f = fixture(); const closeOther = vi.fn();
    const view = (other: boolean) => <>{f.host}{other && <FloatingPanel open title="Other panel" onClose={closeOther}>Other</FloatingPanel>}</>;
    const viewRoot = render(view(false));
    // The open command and lazy window modules commit before adding the other panel.
    await finishOpeningParametricWindow(f.open());
    expect(screen.getByRole('dialog', { name: 'Frame A' })).toBeTruthy();
    viewRoot.rerender(view(true));
    act(() => f.store.refresh(false));
    fireEvent.keyDown(window, { key: 'Escape' }); expect(closeOther).toHaveBeenCalledOnce();
    expect(f.store.getSnapshot()).toHaveLength(1);
    await act(async () => { await f.open(); });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(f.store.getSnapshot()).toHaveLength(0); expect(closeOther).toHaveBeenCalledOnce();
  });

  // plan-2578 W8/W10 (changed on purpose): panels without focusRequest stack in open order in
  // the shared window stack (a declared zIndex no longer decides), and a click raises a panel —
  // visible order and Escape order are the same.
  it('stacks panels without focusRequest in open order and raises the one a click lands in', () => {
    const closeA = vi.fn(); const closeB = vi.fn();
    const view = (openB: boolean) => <>
      <FloatingPanel open title="Existing A" panelId="existing-a" role="dialog" aria-label="Existing A" zIndex={1450} onClose={closeA}>
        <button>Action A</button>
      </FloatingPanel>
      <FloatingPanel open={openB} title="Existing B" panelId="existing-b" role="dialog" aria-label="Existing B" zIndex={1400} onClose={closeB}>
        <button>Action B</button>
      </FloatingPanel>
    </>;
    const rendered = render(view(false)); rendered.rerender(view(true));
    const a = screen.getByRole('dialog', { name: 'Existing A' });
    const b = screen.getByRole('dialog', { name: 'Existing B' });
    const zOf = (el: HTMLElement) => Number(getComputedStyle(el).zIndex);
    expect(zOf(b)).toBeGreaterThan(zOf(a));
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Action A' }));
    act(() => screen.getByRole('button', { name: 'Action A' }).focus());
    rendered.rerender(view(true));
    // A parent re-render does not undo the raise.
    expect(zOf(a)).toBeGreaterThan(zOf(b));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(closeA).toHaveBeenCalledOnce(); expect(closeB).not.toHaveBeenCalled();
    rendered.rerender(view(false)); rendered.rerender(view(true));
    // Reopened B is the newest window again.
    expect(zOf(screen.getByRole('dialog', { name: 'Existing B' }))).toBeGreaterThan(zOf(a));
  });

  it('uses the same UI command for the inspector button, title double-click and context menu', async () => {
    const f = fixture(); activate(f.viewer);
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    render(<ThemeProvider theme={rvDarkTheme}><ComponentSection nodePath="Frame A" componentType="ParametricComponent"
      data={{}} overriddenFields={new Set()} consumedOnly viewer={f.viewer} signalStore={null}
      onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}} /></ThemeProvider>);
    // Command preload publishes the implementation and commits the enabled inspector button.
    // plan-2578 P4 (changed on purpose): the inspector button and the title
    // double-click are the window's toggle (W3) — `ui.panel.toggle`; the
    // context-menu row "Open in window" below stays an open.
    await act(async () => { await commandRegistry.preload(['ui.panel.open', 'ui.panel.toggle']); });
    expect((screen.getByRole('button', { name: 'Open in window' }) as HTMLButtonElement).disabled).toBe(false);
    act(() => screen.getByRole('button', { name: 'Open in window' }).focus());
    // Native Enter dispatch completes before the keyboard promise resolves.
    await userEvent.keyboard('{Enter}');
    expect(execute).toHaveBeenCalledExactlyOnceWith('ui.panel.toggle',
      { panelId: PARAMETRIC_PANEL, target: f.a.address }, expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
    execute.mockClear();
    // The click handler dispatches the command synchronously.
    fireEvent.click(screen.getByRole('button', { name: 'Open in window' }));
    expect(execute).toHaveBeenCalledWith('ui.panel.toggle',
      { panelId: PARAMETRIC_PANEL, target: f.a.address }, expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
    execute.mockClear(); fireEvent.doubleClick(screen.getByText('Frame A'));
    expect(execute).toHaveBeenCalledExactlyOnceWith('ui.panel.toggle',
      { panelId: PARAMETRIC_PANEL, target: f.a.address }, { viewer: f.viewer, origin: 'ui' });
    const child = new Object3D(); f.b.node.add(child);
    render(<RVViewerProvider value={f.viewer}><ContextMenuLayer /></RVViewerProvider>);
    act(() => f.viewer.contextMenu.open({ x: 1, y: 1 }, { node: child, path: 'Frame B/Part', types: [], extras: {} }));
    const item = f.viewer.contextMenu.getSnapshot().items.find(i => i.id === 'parametric.open-window')!;
    // The context-menu entry is the window's toggle too (W3, Codex P4-2).
    expect(item.resolvedLabel).toBe('Open in window'); expect(item.command?.id).toBe('ui.panel.toggle');
    expect(item.command?.args(f.viewer.contextMenu.getSnapshot().target!)).toEqual({ panelId: PARAMETRIC_PANEL, target: f.b.address });
    execute.mockClear();
    // Context-menu store publication above commits the menu item synchronously inside act.
    const menuitem = screen.getByRole('menuitem', { name: 'Open in window' });
    act(() => menuitem.focus());
    await userEvent.keyboard('{Enter}');
    expect(execute).toHaveBeenCalledExactlyOnceWith('ui.panel.toggle', { panelId: PARAMETRIC_PANEL, target: f.b.address },
      expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
  });

  it('UI and MCP can open and close the same family without document edits or undo metadata', async () => {
    const f = fixture(); const before = JSON.stringify(f.a.node.userData);
    expect(await f.open(f.a.address, 'mcp')).toMatchObject({ ok: true });
    expect(await f.open(f.a.address, 'ui')).toMatchObject({ ok: true }); expect(f.store.getSnapshot()).toHaveLength(1);
    expect(JSON.stringify(f.a.node.userData)).toBe(before);
    expect(f.registry.get('ui.panel.open')).toMatchObject({ scope: 'none', toolClass: 'edit' });
    expect(f.registry.get('ui.panel.open')?.undoLabel).toBeUndefined();
    expect(await f.registry.execute('ui.panel.close', { panelId: PARAMETRIC_PANEL }, { viewer: f.viewer, origin: 'mcp' })).toMatchObject({ ok: true });
    expect(f.store.getSnapshot()).toHaveLength(0);
  });

  // plan-2578 §9.7: Parametric is the multi-instance context window (W3).
  it('toggles per family occurrence: same target closes only that window, another target adds one; close with a target closes only that one', async () => {
    const f = fixture();
    const run = (id: string, target?: string) => f.registry.execute(id,
      target === undefined ? { panelId: PARAMETRIC_PANEL } : { panelId: PARAMETRIC_PANEL, target }, { viewer: f.viewer, origin: 'ui' });
    const opener = panelOpeners.get(PARAMETRIC_PANEL)!;
    expect(opener).toMatchObject({ kind: 'context', multiInstance: true });
    expect(await run('ui.panel.toggle', f.a.address)).toMatchObject({ ok: true, value: { open: true } });
    expect(await run('ui.panel.toggle', f.b.address)).toMatchObject({ ok: true, value: { open: true } });
    expect(f.store.getSnapshot().map(w => w.address)).toEqual([f.a.address, f.b.address]);
    expect(opener.isOpen!(f.a.address)).toBe(true);
    // The second press on A closes A alone.
    expect(await run('ui.panel.toggle', f.a.address)).toMatchObject({ ok: true, value: { open: false } });
    expect(f.store.getSnapshot().map(w => w.address)).toEqual([f.b.address]);
    expect(opener.isOpen!(f.a.address)).toBe(false);
    // A close addressed to A (already closed) leaves B open; one addressed to B closes B.
    expect(await run('ui.panel.close', f.a.address)).toMatchObject({ ok: true });
    expect(f.store.getSnapshot().map(w => w.address)).toEqual([f.b.address]);
    expect(await run('ui.panel.close', f.b.address)).toMatchObject({ ok: true });
    expect(f.store.getSnapshot()).toHaveLength(0);
  });

  it('captures both open instances in a start layout and restores both from it', async () => {
    const f = fixture();
    const { captureWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-capture');
    const ctx = { viewer: f.viewer, origin: 'ui' as const };
    for (const target of [f.a.address, f.b.address]) {
      expect(await f.registry.execute('ui.panel.open', { panelId: PARAMETRIC_PANEL, target }, ctx)).toMatchObject({ ok: true });
    }
    const instances = panelOpeners.get(PARAMETRIC_PANEL)!.instances!();
    expect(instances.map(i => i.target)).toEqual([f.a.address, f.b.address]);
    expect(instances.map(i => i.panelId)).toEqual(f.store.getSnapshot().map(w => w.panelId));
    const captured = await captureWebStartLayout({ viewer: f.viewer, context: ctx as never, parts: ['panels'] });
    const panels = captured.Panels.filter(p => p.Kind === PARAMETRIC_PANEL);
    expect(panels.map(p => p.Target)).toEqual([f.a.address, f.b.address].map(address =>
      ({ type: 'ComponentReference', address, componentType: 'realvirtual.ParametricComponent' })));
    expect(panels.every(p => p.Open)).toBe(true);
    // Restore: everything closed, then every captured instance opened by its own target.
    expect(await f.registry.execute('ui.panel.close', { panelId: PARAMETRIC_PANEL }, ctx)).toMatchObject({ ok: true });
    expect(f.store.getSnapshot()).toHaveLength(0);
    for (const panel of panels) {
      expect(await f.registry.execute('ui.panel.open', { panelId: PARAMETRIC_PANEL, target: panel.Target!.address }, ctx)).toMatchObject({ ok: true });
    }
    expect(f.store.getSnapshot().map(w => w.address)).toEqual([f.a.address, f.b.address]);
  });

  // Codex P4-9: the body's view of the windows is owned by a core plugin of the viewer and goes with it.
  it('the attached view goes with its viewer: after dispose the opener reports nothing of it', async () => {
    const f = fixture();
    expect(await f.open(f.a.address)).toMatchObject({ ok: true });
    const opener = panelOpeners.get(PARAMETRIC_PANEL)!;
    expect(opener.instances!().map(i => i.target)).toEqual([f.a.address]);
    const lifecycle = vi.mocked(f.viewer.use).mock.calls.at(-1)![0];
    expect(lifecycle.id).toBe('parametric-quick-edit-windows');
    lifecycle.dispose!();
    expect(opener.instances!()).toEqual([]);
    expect(opener.isOpen!(f.a.address)).toBe(false);
  });

  // Codex P4-7: geometry and collapse of each instance land on THAT instance, never on the shared opener id.
  it('a start layout restores two instances with their own rect and collapse state', async () => {
    const f = fixture();
    const { applyWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-apply');
    const { getPanelGeometryUpdate } = await import('../src/core/hmi/floating-panel-store');
    const ref = (address: string) => ({ type: 'ComponentReference', address, componentType: 'realvirtual.ParametricComponent' });
    f.root.userData.realvirtual = { WebStartLayout: { Enabled: true, Mode: 'keep', Panels: [
      { Kind: PARAMETRIC_PANEL, Open: true, Target: ref(f.a.address), X: 10, Y: 20, W: 300, H: 200, Collapsed: false },
      { Kind: PARAMETRIC_PANEL, Open: true, Target: ref(f.b.address), X: 400, Y: 60, W: 320, H: 240, Collapsed: true },
    ] } };
    const context = {
      documentOpenId: 1, documentRoot: () => f.root, startLayoutEditorExplicit: false,
      nodes: { getPathForNode: () => undefined, getAddressForNode: (n: Object3D) => f.addresses.get(n) ?? null },
      resolveReference: (r: { address: string }) => f.nodes.get(r.address) ?? null,
      panelOpenerFeatures: (): string[] => [], ensureFeature: vi.fn(async () => {}),
      executeLayoutCommand: (id: string, args: unknown, signal?: AbortSignal) =>
        f.registry.execute(id, args, { viewer: f.viewer, origin: 'ui', signal }),
    };
    let report!: Awaited<ReturnType<typeof applyWebStartLayout>>;
    await act(async () => { report = await applyWebStartLayout({ viewer: context as never, openId: 1 }); });
    expect(report.applied).toEqual(expect.arrayContaining(['Panels[0] (parametric-quick-edit): geometry', 'Panels[1] (parametric-quick-edit): geometry']));
    const [winA, winB] = f.store.getSnapshot();
    expect([winA.address, winB.address]).toEqual([f.a.address, f.b.address]);
    expect(winA.panelId).not.toBe(winB.panelId);
    // The instance id is known before the window opens (deterministic).
    expect(panelOpeners.get(PARAMETRIC_PANEL)!.currentPanelId!(f.a.address)).toBe(winA.panelId);
    expect(getPanelGeometryUpdate(winA.panelId)).toMatchObject({ rect: [10, 20, 300, 200], collapsed: false });
    expect(getPanelGeometryUpdate(winB.panelId)).toMatchObject({ rect: [400, 60, 320, 240], collapsed: true });
    expect(getPanelGeometryUpdate(PARAMETRIC_PANEL)).toBeUndefined();
  });
});
