// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { PlayArrow } from '@mui/icons-material';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import type { ObjectHoverState } from '../src/hooks/use-hover';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { SelectionManager } from '../src/core/engine/rv-selection-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { EventEmitter } from '../src/core/rv-events';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import buttonPanelSource from '../src/core/hmi/ButtonPanel.tsx?raw';
import contextToolbarSource from '../src/core/hmi/ContextToolbar.tsx?raw';
import { TOOL_BUTTON_SURFACE_SX, TOOL_PANEL_SURFACE_SX } from '../src/core/hmi/tool-button-surface';
import { FLOATING_TOOL_SURFACE_SX, OVERLAY_TOOL_SURFACE, PANEL_SURFACE } from '../src/core/hmi/shared-sx';
import { rvDarkTheme } from '../src/core/hmi/theme';
import ContextToolbar from '../src/core/hmi/ContextToolbar';
import { HOVER_MENU_GRACE_MS } from '../src/core/hmi/HoverMenuLayer';
import { CONTEXT_DWELL_MS } from '../src/core/hmi/context-toolbar-activation';
import { contextToolbarStore } from '../src/core/hmi/context-toolbar-store';
import { hoverMenuFor, type HoverMenuEntry } from '../src/core/hmi/hover-menu-registry';
import { registerHoverMenu } from '../src/core/hmi/register-hover-menu';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { activateContext, deactivateContext, resetDynamicContexts } from '../src/core/hmi/ui-context-store';
import { setOverlayVisible } from '../src/core/overlay-visibility-store';
import { setSignalLinkModeExplicit, setSignalLinkModeSuspended } from '../src/plugins/signal-bind/signal-link-mode-store';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { popoverContentRegistry, popoverStore } from '../src/core/hmi/popover-store';

let hovered: ObjectHoverState | null = null;
vi.mock('../src/hooks/use-hover', () => ({ useHoveredObject: () => hovered }));
vi.mock('../src/hooks/use-viewport-insets', () => ({ useViewportInsets: () => ({ left: 48, right: 120, top: 0 }) }));
const disposers: (() => void)[] = [];
const COMMAND = 'context-toolbar.test-run';
const REFUSED = 'context-toolbar.test-refused';

function fixture() {
  const bus = new EventEmitter();
  const node = new Object3D(); node.name = 'UR10e';
  const other = new Object3D(); other.name = 'P20';
  const canvas = document.createElement('canvas'); document.body.append(canvas);
  disposers.push(() => canvas.remove());
  node.userData._rvType = 'RobotIK'; other.userData._rvType = 'IKTarget';
  const nodes = [node, other];
  const selectionManager = new SelectionManager();
  const viewer = { on: bus.on.bind(bus), emit: bus.emit.bind(bus), renderer: { domElement: canvas }, uiRegistry: new UIPluginRegistry(),
    registry: { getNode: (path: string) => nodes.find(value => value.name === path),
      getPathForNode: (value: Object3D) => nodes.includes(value) ? value.name : null },
    selectionManager, highlighter: { highlightSelection: vi.fn(), clearSelection: vi.fn() },
  } as unknown as RVViewer;
  selectionManager.init(viewer as never);
  disposers.push(() => selectionManager.dispose());
  ensureEditorCommandsRegistered();
  const run = vi.fn();
  for (const [id, reason] of [[COMMAND, undefined], [REFUSED, 'Select an active path']] as const) {
    const impl = { enabled: () => reason ? { reason } : true as const, run };
    disposers.push(commandRegistry.register({ id, label: 'Run path', scope: 'none', readOnly: true, available: true,
      unavailableReason: 'Unavailable', argsSchema: {}, eagerImpl: impl, impl: async () => impl }));
  }
  const entry: HoverMenuEntry = { id: 'run', label: 'Run active path', shortLabel: 'Run', shortcut: 'R', icon: PlayArrow,
    primary: true, appliesTo: () => true, command: { id: COMMAND, args: ctx => ({ target: ctx.node.name }) } };
  disposers.push(registerHoverMenu(viewer, 'robot', [entry], {
    title: ctx => `${ctx.node.name} title`,
    identity: ctx => ({ name: ctx.node.name, kind: ctx.node === other ? 'Path point' : 'Robot (IK)' }),
  }));
  const hover = (target: Object3D | null = node) => {
    hovered = target ? { node: target, nodePath: target.name, nodeType: 'RobotIK', mesh: target,
      pointer: { x: 200, y: 200 }, hitPoint: null } : null;
  };
  const view = (host = false) => {
    const Host = host ? viewer.uiRegistry.getSlotComponents('overlay')[0].component : ContextToolbar;
    return <ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}><Host viewer={viewer} /></RVViewerProvider></ThemeProvider>;
  };
  const select = (target = node) => act(() => selectionManager.select(target.name));
  return { viewer, bus, node, other, canvas, hover, view, select, run, entry };

}

beforeEach(() => {
  hovered = null; localStorage.setItem('rv-hover-menu-placement', 'bottom');
  resetDynamicContexts(); setOverlayVisible('tooltips', true);
  setSignalLinkModeSuspended(false); setSignalLinkModeExplicit(false);
});
afterEach(() => {
  cleanup(); disposers.splice(0).reverse().forEach(dispose => dispose());
  localStorage.removeItem('rv-hover-menu-placement');
  contextToolbarStore.setOpenSearch(null); contextToolbarStore.setRelease(null); contextToolbarStore.setActive(false);
  setActiveAssetContext(null); resetDynamicContexts(); setSignalLinkModeExplicit(false); setOverlayVisible('tooltips', true);
  vi.useRealTimers(); vi.restoreAllMocks();
});

describe('bottom context toolbar', () => {
  it('holds a portalled command panel for pointer travel, its own hold zone and keyboard focus', async () => {
    vi.useFakeTimers(); const f = fixture();
    const panelKey = 'context-toolbar-hold-test';
    popoverContentRegistry.register(panelKey, () => <button>Panel action</button>);
    const impl = { enabled: () => true as const, run: () => popoverStore.show({ id: panelKey, anchor: 'toolbar' }) };
    disposers.push(commandRegistry.register({ id: COMMAND, label: 'Run path', scope: 'none', readOnly: true, available: true,
      unavailableReason: 'Unavailable', argsSchema: {}, eagerImpl: impl, impl: async () => impl }));
    disposers.push(hoverMenuFor(f.viewer).register('robot', [{ ...f.entry, keepOpen: true, popoverId: panelKey, presentation: 'stepper-value', valueLabel: () => '2/4' }]));
    f.hover(); const rendered = render(f.view());
    act(() => vi.advanceTimersByTime(CONTEXT_DWELL_MS));
    const toolbar = screen.getByRole('toolbar'), trigger = screen.getByRole('button', { name: 'Run active path' });
    await act(async () => { fireEvent.click(trigger); });
    const panel = screen.getByRole('region', { name: 'Run active path' });
    expect(trigger.textContent).toBe('2/4');
    expect(toolbar.contains(panel)).toBe(false);
    vi.spyOn(toolbar, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 600, 150, 40));
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(280, 250, 260, 300));
    f.hover(null); rendered.rerender(f.view());
    fireEvent.pointerLeave(toolbar, { relatedTarget: panel, clientX: 300, clientY: 400 });
    fireEvent.pointerEnter(panel);
    fireEvent.pointerMove(window, { clientX: 300, clientY: 400 });
    act(() => vi.advanceTimersByTime(HOVER_MENU_GRACE_MS * 2));
    expect(screen.getByRole('toolbar')).toBe(toolbar); expect(popoverStore.getSnapshot()?.id).toBe(panelKey);
    // Outside the panel by four pixels is still within its own hold margin.
    fireEvent.pointerLeave(panel, { relatedTarget: document.body, clientX: 276, clientY: 400 });
    fireEvent.pointerMove(window, { clientX: 276, clientY: 400 });
    act(() => vi.advanceTimersByTime(HOVER_MENU_GRACE_MS * 2));
    expect(screen.getByRole('toolbar')).toBe(toolbar);
    act(() => trigger.focus());
    const action = within(panel).getByRole('button', { name: 'Panel action' });
    act(() => action.focus());
    fireEvent.pointerMove(window, { clientX: 20, clientY: 20 });
    act(() => vi.advanceTimersByTime(HOVER_MENU_GRACE_MS * 2));
    expect(document.activeElement).toBe(action); expect(screen.getByRole('toolbar')).toBe(toolbar);
    // Escape closes the panel first, leaving the hover toolbar and its focus intact.
    fireEvent.keyDown(action, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Run active path' })).toBeNull();
    expect(screen.getByRole('toolbar')).toBe(toolbar); expect(document.activeElement).toBe(trigger);
    expect(popoverStore.getSnapshot()).toBeNull();
  });

  it('keeps a selected path point below RobotIK typed as IKTarget', () => {
    const f = fixture();
    f.node.add(f.other);
    const registry = new NodeRegistry();
    registry.registerNode(f.node.name, f.node);
    registry.registerNode(f.other.name, f.other);
    registry.register('RobotIK', f.node.name, { node: f.node, getAxisDrives: () => [] });
    registry.register('IKTarget', f.other.name, { node: f.other });
    f.viewer.registry = registry;
    const appliesTo = vi.spyOn(f.entry, 'appliesTo');
    f.select(f.other);
    render(f.view());
    expect(screen.getByText('Path point')).toBeTruthy();
    expect(appliesTo).toHaveBeenCalledWith(expect.objectContaining({ node: f.other, nodeType: 'IKTarget' }));
  });
  it('selects the lazy bottom placement through the existing overlay registration', async () => {
    const f = fixture(); f.hover(); render(f.view(true));
    const toolbar = await screen.findByRole('toolbar');
    expect(toolbar.hasAttribute('data-rv-context-toolbar')).toBe(true);
    expect(f.viewer.uiRegistry.getSlotComponents('overlay')).toHaveLength(1);
  });

  it('shows identity, short labels and shortcut letters after the full dwell', () => {
    vi.useFakeTimers(); const f = fixture(); f.hover(); render(f.view());
    expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => { vi.advanceTimersByTime(CONTEXT_DWELL_MS - 1); });
    expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    const toolbar = screen.getByRole('toolbar', { name: 'Object actions: UR10e' });
    expect(within(toolbar).getByText('UR10e')).toBeTruthy();
    expect(within(toolbar).getByText('Robot (IK)')).toBeTruthy();
    const button = within(toolbar).getByRole('button', { name: 'Run active path' });
    // Sidebar look (Thomas 28.11.): icon only; the short label and the shortcut are in the tooltip.
    expect(button.textContent).toBe('');
    expect(button.getAttribute('aria-keyshortcuts')).toBe('R');
    fireEvent.mouseOver(button);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole('tooltip').textContent).toBe('Run (R)');
    expect(contextToolbarStore.active).toBe(true);
  });

  it('restarts dwell for a different object but not pointer movement on the same object', () => {
    vi.useFakeTimers(); const f = fixture(); f.hover(); const rendered = render(f.view());
    act(() => { vi.advanceTimersByTime(200); });
    f.hover(f.other); rendered.rerender(f.view());
    act(() => { vi.advanceTimersByTime(100); });
    hovered = { ...hovered!, pointer: { x: 210, y: 210 } }; rendered.rerender(f.view());
    act(() => { vi.advanceTimersByTime(119); }); expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole('toolbar', { name: 'Object actions: P20' })).toBeTruthy();
    expect(screen.getByText('Path point')).toBeTruthy();
  });

  it('hides an action that cannot run now, even with a reason, and its shortcut does nothing', () => {
    const f = fixture();
    disposers.push(hoverMenuFor(f.viewer).register('refused', [{ ...f.entry, id: 'teach', label: 'Teach point',
      shortcut: 'T', command: { id: REFUSED, args: () => ({}) } }]));
    f.hover(); render(f.view()); f.select();
    expect(screen.getByRole('button', { name: 'Run active path' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Teach point' })).toBeNull();
    expect(document.querySelector('[aria-disabled="true"], button:disabled[aria-label="Teach point"]')).toBeNull();
    fireEvent.keyDown(window, { key: 't' });
    expect(f.run).not.toHaveBeenCalled();
  });

  it('omits entries excluded by appliesTo or visibility rules', () => {
    const f = fixture();
    disposers.push(hoverMenuFor(f.viewer).register('other', [
      { ...f.entry, id: 'excluded', label: 'Excluded', appliesTo: () => false },
      { ...f.entry, id: 'hidden', label: 'Hidden', visibilityRule: { shownOnlyIn: ['mode:planner'] } },
    ]));
    f.hover(); render(f.view()); f.select();
    expect(screen.queryByRole('button', { name: 'Excluded' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Hidden' })).toBeNull();
  });

  it('clears the selection through the command before the magnifier opens search', async () => {
    const f = fixture(); const open = vi.fn(() => expect(contextToolbarStore.active).toBe(false));
    contextToolbarStore.setOpenSearch(open); f.hover(); render(f.view()); f.select();
    const execute = vi.spyOn(commandRegistry, 'execute');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Search' })); });
    expect(execute).toHaveBeenCalledWith('selection.clear', {}, { viewer: f.viewer, origin: 'ui' });
    expect(f.viewer.selectionManager.getSnapshot().nodes).toHaveLength(0);
    expect(open).toHaveBeenCalledOnce();
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('uses the exact floating tool surface of ButtonPanel, including control height', () => {
    const f = fixture(); render(f.view()); f.select();
    const bar = screen.getByRole('toolbar');
    expect(bar.hasAttribute('data-pinned')).toBe(true);
    const style = getComputedStyle(bar);
    expect(style.borderTopColor).toBe('rgba(255, 255, 255, 0.08)');
    // Thomas 07.12.: scene toolbars use the view-cluster glass; panels keep PANEL_SURFACE (reverts 383078cbf for toolbars).
    expect(style.backgroundColor).toBe(OVERLAY_TOOL_SURFACE);
    for (const source of [buttonPanelSource, contextToolbarSource]) expect(source).toContain('...TOOL_BUTTON_SURFACE_SX');
    expect(TOOL_BUTTON_SURFACE_SX.backdropFilter).toBe(FLOATING_TOOL_SURFACE_SX.backdropFilter);
    expect(TOOL_BUTTON_SURFACE_SX.border).toBe(FLOATING_TOOL_SURFACE_SX.border);
    expect(style.borderRadius).toBe('4px'); expect(style.boxShadow).toBe('none');
    const buttonStyle = getComputedStyle(screen.getByRole('button', { name: 'Run active path' }));
    expect(buttonStyle.minHeight).toBe('30px');
    expect(buttonStyle.padding).toBe('6px');
    const run = screen.getByRole('button', { name: 'Run active path' });
    expect(run.hasAttribute('data-primary')).toBe(true);
    expect(run.classList.contains('MuiIconButton-colorPrimary')).toBe(false);
  });

  it('keeps scene toolbars on Paper glass and parameter panels on the dark panel tier', () => {
    expect(OVERLAY_TOOL_SURFACE).toBe('rgba(30, 30, 30, 0.6)');
    expect(rvDarkTheme.palette.background.paper).toBe(OVERLAY_TOOL_SURFACE);
    expect(TOOL_BUTTON_SURFACE_SX.backgroundColor).toBe(`${OVERLAY_TOOL_SURFACE} !important`);
    expect(FLOATING_TOOL_SURFACE_SX.backgroundColor).toBe(TOOL_BUTTON_SURFACE_SX.backgroundColor);
    expect(TOOL_PANEL_SURFACE_SX.backgroundColor).toBe(`${PANEL_SURFACE} !important`);
    for (const source of [buttonPanelSource, contextToolbarSource]) {
      expect(source).toContain('...TOOL_BUTTON_SURFACE_SX');
      expect(source).not.toMatch(/rgba\(\s*(?:15\s*,\s*15\s*,\s*15|18\s*,\s*18\s*,\s*18)\s*,/);
    }
  });

  it('pins selection from outside the canvas, ignores hover changes and unhover, and returns to hover on deselect', () => {
    vi.useFakeTimers(); const f = fixture(); const rendered = render(f.view());
    f.select();
    expect(screen.getByRole('toolbar').hasAttribute('data-pinned')).toBe(true);
    f.hover(f.other); rendered.rerender(f.view());
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole('toolbar', { name: 'Object actions: UR10e' })).toBeTruthy();
    f.hover(null); rendered.rerender(f.view());
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.getByRole('toolbar', { name: 'Object actions: UR10e' })).toBeTruthy();
    f.hover(f.other); rendered.rerender(f.view());
    act(() => f.viewer.selectionManager.clear());
    act(() => { vi.advanceTimersByTime(CONTEXT_DWELL_MS); });
    expect(screen.getByRole('toolbar', { name: 'Object actions: P20' }).hasAttribute('data-pinned')).toBe(false);
    f.select(); f.hover(null); rendered.rerender(f.view());
    fireEvent.keyDown(document, { key: 'Escape' });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(f.viewer.selectionManager.getSnapshot().nodes).toHaveLength(0);
    expect(screen.queryByRole('toolbar')).toBeNull();
    expect(contextToolbarStore.active).toBe(false);
  });

  it('uses the primary selection for the inspector without replacing the selection set', () => {
    const f = fixture(); render(f.view());
    act(() => f.viewer.selectionManager.selectPaths([f.node.name, f.other.name]));
    expect(screen.getByRole('toolbar', { name: 'Object actions: 2 objects' })).toBeTruthy();
    expect(screen.getByText('Mixed')).toBeTruthy();
    const focus = vi.fn(); const off = f.viewer.on('object-focus', focus);
    fireEvent.click(screen.getByRole('button', { name: 'Open 2 objects in inspector' }));
    expect(focus).toHaveBeenCalledWith({ path: f.other.name, node: f.other, openInspector: true });
    expect(f.viewer.selectionManager.getSnapshot().nodes).toEqual([f.node, f.other]);
    off();
  });

  it('resolves object selection without a hover hit using the same context fields as hover', () => {
    const f = fixture();
    disposers.push(hoverMenuFor(f.viewer).register('robot', [{ ...f.entry,
      appliesTo: ctx => ctx.viewer === f.viewer && ctx.node === f.node && ctx.contentNode === f.node
        && ctx.nodePath === f.node.name && ctx.nodeType === 'RobotIK',
    }]));
    render(f.view());
    act(() => f.viewer.selectionManager.selectNode(f.node));
    expect(screen.getByRole('button', { name: 'Run active path' })).toBeTruthy();
    expect(screen.getByRole('toolbar').hasAttribute('data-pinned')).toBe(true);
  });

  it('shows the common kind and remembers width for the selection set regardless of its primary order', () => {
    const f = fixture();
    disposers.push(hoverMenuFor(f.viewer).register('robot', [f.entry], {
      identity: ctx => ({ name: ctx.node.name, kind: 'Robot (IK)' }),
    }));
    render(f.view());
    act(() => f.viewer.selectionManager.selectPaths([f.node.name, f.other.name]));
    const toolbar = screen.getByRole('toolbar');
    expect(screen.getByText('Robot (IK)')).toBeTruthy();
    const width = toolbar.offsetWidth + 100;
    const measure = vi.spyOn(toolbar, 'offsetWidth', 'get').mockReturnValue(width);
    act(() => hoverMenuFor(f.viewer).changed());
    expect(toolbar.style.minWidth).toBe(`${width}px`);
    measure.mockReturnValue(20);
    act(() => f.viewer.selectionManager.selectPaths([f.other.name, f.node.name]));
    expect(toolbar.style.minWidth).toBe(`${width}px`);
    f.select();
    expect(toolbar.style.minWidth).toBe('20px');
  });

  it('keeps the selection and search closed when selection.clear is refused', async () => {
    const f = fixture(); const open = vi.fn();
    contextToolbarStore.setOpenSearch(open); render(f.view()); f.select();
    vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: false, kind: 'unavailable', reason: 'Unavailable' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Search' })); });
    expect(open).not.toHaveBeenCalled();
    expect(f.viewer.selectionManager.getSnapshot().nodes).toEqual([f.node]);
    expect(screen.getByRole('toolbar')).toBeTruthy();
  });

  it('offers only shared runnable entries and dispatches a click and shortcut for each object with its own args', () => {
    const f = fixture();
    const impl = { enabled: (_ctx: unknown, args: { target: string }) => args.target === f.other.name ? { reason: 'Unavailable here' } : true as const, run: vi.fn() };
    disposers.push(commandRegistry.register({ id: 'context-toolbar.per-target', label: 'Per target', scope: 'none', readOnly: true,
      available: true, unavailableReason: 'Unavailable', argsSchema: {}, eagerImpl: impl, impl: async () => impl }));
    disposers.push(hoverMenuFor(f.viewer).register('intersection', [
      { ...f.entry, id: 'only-one', label: 'Only first', appliesTo: ctx => ctx.node === f.node },
      { ...f.entry, id: 'presentation', label: 'Presentation gate', disabledReason: ctx => ctx.node === f.other ? 'Unavailable here' : undefined },
      { ...f.entry, id: 'command', label: 'Command gate', command: { id: 'context-toolbar.per-target', args: f.entry.command.args } },
    ]));
    render(f.view());
    act(() => f.viewer.selectionManager.selectPaths([f.node.name, f.other.name]));
    expect(screen.queryByRole('button', { name: 'Only first' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Presentation gate' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Command gate' })).toBeNull();
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: undefined });
    fireEvent.click(screen.getByRole('button', { name: 'Run active path' }));
    expect(execute).toHaveBeenCalledTimes(2);
    for (const node of [f.node, f.other]) expect(execute).toHaveBeenCalledWith(COMMAND, { target: node.name }, expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
    execute.mockClear(); fireEvent.keyDown(window, { key: 'r' });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('toolbar')).toBeTruthy();
  });

  it('keeps selected identity and search visible when there are no shared actions, while honouring suppression', () => {
    const f = fixture();
    disposers.push(hoverMenuFor(f.viewer).register('robot', [{ ...f.entry, appliesTo: ctx => ctx.node === f.node }]));
    render(f.view());
    act(() => f.viewer.selectionManager.selectPaths([f.node.name, f.other.name]));
    expect(screen.getByRole('toolbar', { name: 'Object actions: 2 objects' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Run active path' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Search' })).toBeTruthy();
    const owner = {};
    act(() => hoverMenuFor(f.viewer).suppress(owner, true));
    expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => hoverMenuFor(f.viewer).suppress(owner, false));
    expect(screen.getByRole('toolbar')).toBeTruthy();
  });

  it('runs the same registry command and arguments for a click and its shortcut', () => {
    const f = fixture(); f.hover(); render(f.view()); f.select();
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: undefined });
    fireEvent.click(screen.getByRole('button', { name: 'Run active path' }));
    f.select(); fireEvent.keyDown(window, { key: 'r' });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0]).toEqual(execute.mock.calls[1]);
    expect(execute).toHaveBeenCalledWith(COMMAND, { target: 'UR10e' }, expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
  });

  it('leaves claimed, modified and editable-target shortcuts alone', () => {
    const f = fixture(); f.hover(); render(f.view()); f.select();
    const execute = vi.spyOn(commandRegistry, 'execute');
    const claim = (event: KeyboardEvent) => event.preventDefault();
    document.addEventListener('keydown', claim);
    try { fireEvent.keyDown(document, { key: 'r' }); }
    finally { document.removeEventListener('keydown', claim); }
    fireEvent.keyDown(window, { key: 'r', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'r', metaKey: true });
    fireEvent.keyDown(window, { key: 'r', altKey: true });
    const input = document.createElement('input'); document.body.append(input);
    try { fireEvent.keyDown(input, { key: 'r' }); } finally { input.remove(); }
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not create a second selection path for canvas clicks or taps', () => {
    const f = fixture(); f.hover(); render(f.view());
    for (const pointerType of ['mouse', 'touch']) {
      fireEvent.pointerDown(f.canvas, { button: 0, pointerId: 1, isPrimary: true, pointerType });
      fireEvent.pointerUp(f.canvas, { button: 0, pointerId: 1, isPrimary: true, pointerType });
    }
    expect(f.viewer.selectionManager.getSnapshot().nodes).toHaveLength(0);
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('holds the route to the bar, then uses the existing grace when the pointer moves away', () => {
    vi.useFakeTimers(); const f = fixture(); f.hover(); const rendered = render(f.view());
    act(() => { vi.advanceTimersByTime(CONTEXT_DWELL_MS); });
    const toolbar = screen.getByRole('toolbar');
    vi.spyOn(toolbar, 'getBoundingClientRect').mockReturnValue({ left: 300, right: 700, top: 600, bottom: 670 } as DOMRect);
    f.hover(null); rendered.rerender(f.view());
    fireEvent.pointerMove(window, { clientX: 350, clientY: 400 });
    act(() => { vi.advanceTimersByTime(1000); }); expect(screen.getByRole('toolbar')).toBe(toolbar);
    fireEvent.pointerMove(window, { clientX: 280, clientY: 500 });
    act(() => { vi.advanceTimersByTime(1000); }); expect(screen.getByRole('toolbar')).toBe(toolbar);
    fireEvent.pointerMove(window, { clientX: 20, clientY: 20 });
    act(() => { vi.advanceTimersByTime(HOVER_MENU_GRACE_MS - 1); }); expect(screen.getByRole('toolbar')).toBe(toolbar);
    act(() => { vi.advanceTimersByTime(1); }); expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it.each(['fpv', 'xr', 'kiosk'])('honours the %s visibility gate even when pinned', context => {
    const f = fixture(); f.hover(); render(f.view()); f.select();
    act(() => activateContext(context));
    expect(screen.queryByRole('toolbar')).toBeNull(); expect(contextToolbarStore.active).toBe(false);
    act(() => deactivateContext(context));
  });

  it('closes for overlay-off, signal linking and registry suppression', () => {
    const f = fixture(); f.hover(); render(f.view()); f.select();
    act(() => setOverlayVisible('tooltips', false)); expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => setOverlayVisible('tooltips', true)); f.select();
    act(() => setSignalLinkModeExplicit(true)); expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => setSignalLinkModeExplicit(false)); f.select();
    act(() => hoverMenuFor(f.viewer).suppress({}, true)); expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it.each(['model-cleared', 'model-loaded'] as const)('drops stale context on %s', event => {
    vi.useFakeTimers(); const f = fixture(); f.hover(); render(f.view()); f.select();
    act(() => f.bus.emit(event));
    act(() => { vi.advanceTimersByTime(1000); }); expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it.each(['layout-content-removed', 'editor-structure-changed'] as const)('refreshes surviving selection on %s and closes stale hover', event => {
    vi.useFakeTimers(); const f = fixture(); f.hover(); render(f.view());
    act(() => { vi.advanceTimersByTime(CONTEXT_DWELL_MS); });
    act(() => f.bus.emit(event));
    act(() => { vi.advanceTimersByTime(1000); }); expect(screen.queryByRole('toolbar')).toBeNull();
    f.select();
    act(() => f.bus.emit(event));
    expect(screen.getByRole('toolbar', { name: 'Object actions: UR10e' })).toBeTruthy();
  });

  it('closes on document changes and clears shared activity on unmount', () => {
    const f = fixture(); f.hover(); const rendered = render(f.view()); f.select();
    act(() => setActiveAssetContext({ viewer: f.viewer, doc: {} as never }));
    expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => f.viewer.selectionManager.clear());
    f.select(); expect(contextToolbarStore.active).toBe(true);
    rendered.unmount(); expect(contextToolbarStore.active).toBe(false);
  });
});
