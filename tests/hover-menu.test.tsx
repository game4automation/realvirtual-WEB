// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Object3D } from 'three';
import { ThemeProvider } from '@mui/material/styles';
import { Box, Dialog, DialogContent, DialogTitle } from '@mui/material';
import { _resetWindowStack, stackEntries } from '../src/core/hmi/window-stack';
import { Tune } from '@mui/icons-material';
import type { RVViewer } from '../src/core/rv-viewer';
import type { ObjectHoverState } from '../src/hooks/use-hover';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { EventEmitter } from '../src/core/rv-events';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { ContextMenuStore } from '../src/core/hmi/context-menu-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import HoverMenuLayer, { HOVER_MENU_GRACE_MS } from '../src/core/hmi/HoverMenuLayer';
import { TOOLTIP_SURFACE_SX } from '../src/core/hmi/tooltip/tooltip-surface';
import { OVERLAY_TOOL_SURFACE } from '../src/core/hmi/shared-sx';
import { ActionGroupPill } from '../src/core/hmi/action-group';
import { hoverMenuFor, type HoverMenuEntry } from '../src/core/hmi/hover-menu-registry';
import { registerHoverMenu } from '../src/core/hmi/register-hover-menu';
import { ParametricWindowsHost } from '../src/core/hmi/ParametricWindowsHost';
import { parametricWindowsFor } from '../src/core/hmi/parametric-window-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { activate } from '../src/features/parametric-quick-edit.body';
import { defineParametricQuickEditFeature, PARAMETRIC_PANEL } from '../src/features/parametric-quick-edit.register';
import type { FeatureLoader } from '../src/core/rv-feature-loader';
import { panelOpeners } from '../src/core/hmi/panel-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { parametricFamilyOf, parametricTarget, resolveParametricFamily } from '../src/core/hmi/tooltip/parametric-tooltip-target';
import { tooltipStore } from '../src/core/hmi/tooltip/tooltip-store';
import { tooltipRegistry } from '../src/core/hmi/tooltip/tooltip-registry';
import { registerCapabilities } from '../src/core/engine/rv-component-registry';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { activateContext, deactivateContext, resetDynamicContexts } from '../src/core/hmi/ui-context-store';
import { setOverlayVisible } from '../src/core/overlay-visibility-store';
import { userEvent } from 'vitest/browser';
import { setSignalLinkModeExplicit, setSignalLinkModeSuspended } from '../src/plugins/signal-bind/signal-link-mode-store';
import { budgeted } from './helpers/wait-budget';

let hovered: ObjectHoverState | null = null;
vi.mock('../src/hooks/use-hover', () => ({ useHoveredObject: () => hovered }));
vi.mock('../src/hooks/use-selection', () => ({ useSelection: () => ({ selectedPaths: [], primaryNode: null }) }));
vi.mock('../src/hooks/use-drives', () => ({ useFocusedDrive: () => ({ drive: null, node: null }) }));
vi.mock('../src/hooks/use-mobile-layout', async original => ({
  ...await original<typeof import('../src/hooks/use-mobile-layout')>(), useMobileLayout: () => false,
}));
const { GenericTooltipController } = await import('../src/core/hmi/tooltip/GenericTooltipController');
const { TooltipLayer } = await import('../src/core/hmi/tooltip/TooltipLayer');
const releases: (() => void)[] = [];

function fixture(activated = true) {
  const bus = new EventEmitter(); const root = new Object3D();
  const placement = new Object3D(); placement.name = 'LoadingFrame_1'; placement.userData._layoutId = 'placement-a';
  setNodeId(placement, 'placement-a');
  const family = new Object3D(); family.name = 'Adjustable frame';
  family.userData.realvirtual = { ParametricComponent: { ApiVersion: 1, Code: '', Values: { L: 25 }, Params: [
    { Name: 'L', Label: 'Length', Type: 'number', Min: 10, Max: 100, Default: 20, Step: 1, Unit: 'mm' },
  ] } };
  setNodeId(family, 'family-id');
  const child = new Object3D(); child.name = 'Axis'; setNodeId(child, 'axis-id');
  family.add(child); placement.add(family); root.add(placement);
  const address = 'placement-a#family-id';
  const nodes = new Map([[address, family]]);
  const addresses = new Map([[family, address], [placement, '#placement-a'], [child, 'placement-a#axis-id']]);
  const canvas = document.createElement('canvas'); canvas.tabIndex = 0; document.body.append(canvas);
  const viewer = {
    currentModelRoot: root, on: bus.on.bind(bus), renderer: { domElement: canvas },
    modes: { activeMode: 'planner' }, getPlugin: () => undefined,
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
    uiRegistry: new UIPluginRegistry(), contextMenu: new ContextMenuStore(),
    registry: {
      getAddressForNode: (node: Object3D) => addresses.get(node) ?? null,
      getNodeByAddress: (id: string, occurrence: string) => nodes.get(`${occurrence}#${id}`) ?? null,
      getPathForNode: (node: Object3D) => node === child ? 'Placement/Family/Axis' : 'Placement/Family',
      getNode: (path: string) => path === 'Placement/Family/Axis' ? child : family,
    },
    features: { ensure: vi.fn(async () => { activate(viewer); }) },
    // The parametric body's lifecycle owner (plan-2578 P4-9) is a core plugin of the viewer.
    use: vi.fn(),
  } as unknown as RVViewer;
  defineParametricQuickEditFeature({ define() {} } as unknown as FeatureLoader);
  if (activated) activate(viewer);
  const view = (withChildren = false, withWindows = false) => <ThemeProvider theme={rvDarkTheme}>
    <RVViewerProvider value={viewer}><HoverMenuLayer viewer={viewer} />
      {withChildren && <><GenericTooltipController /><TooltipLayer /></>}
      {withWindows && <ParametricWindowsHost viewer={viewer} />}
    </RVViewerProvider>
  </ThemeProvider>;
  const hover = (node: Object3D | null, x = 100, y = 200) => {
    hovered = node ? { node, nodePath: viewer.registry!.getPathForNode(node)!, nodeType: 'NodeId',
      pointer: { x, y }, hitPoint: null, mesh: child } : null;
  };
  releases.push(() => { parametricWindowsFor(viewer).close(); canvas.remove(); });
  return { viewer, bus, root, placement, family, child, canvas, nodes, addresses, address, view, hover };
}
function externalEntry(label: string, command = 'ui.panel.open'): HoverMenuEntry {
  return { id: label, label, icon: Tune, appliesTo: () => true,
    command: { id: command, args: () => ({ panelId: PARAMETRIC_PANEL, target: 'placement-a#family-id' }) } };
}

async function finishOpeningParametricWindow(command: Promise<unknown>): Promise<void> {
  await act(async () => {
    await command;
    // The window host and its parameter editor each have a React.lazy import to settle as well.
    await import('../src/core/hmi/ParametricWindow');
    await import('../src/core/hmi/rv-parametric-params-editor');
  });
}

beforeEach(async () => {
  hovered = null; _resetWindowStack(); resetDynamicContexts(); setOverlayVisible('tooltips', true);
  setSignalLinkModeSuspended(false); setSignalLinkModeExplicit(false);
  ensureUiPanelCommandsRegistered(commandRegistry);
  // plan-2578 P4: "Edit parameters" is the parametric window's toggle (`ui.panel.toggle`).
  await commandRegistry.preload(['ui.panel.open', 'ui.panel.toggle']);
});
afterEach(() => {
  cleanup(); releases.splice(0).forEach(release => release()); _resetWindowStack();
  tooltipStore.hideAll(); setActiveAssetContext(null); resetDynamicContexts();
  setSignalLinkModeExplicit(false);
  panelOpeners.delete(PARAMETRIC_PANEL); vi.useRealTimers(); vi.restoreAllMocks();
});

describe('stationary command hover menu', () => {
  it('uses view-cluster glass for object buttons while tooltip cards retain their dark surface', () => {
    const f = fixture(); f.hover(f.family);
    render(<>{f.view()}<ThemeProvider theme={rvDarkTheme}>
      <Box sx={TOOLTIP_SURFACE_SX} data-testid="tooltip-surface-reference" />
      <ActionGroupPill data-testid="view-cluster-reference"><span>View</span></ActionGroupPill>
    </ThemeProvider></>);
    const toolbar = screen.getByRole('toolbar', { name: 'Object actions' });
    const actual = getComputedStyle(toolbar);
    const reference = getComputedStyle(screen.getByTestId('view-cluster-reference'));
    expect(actual.backgroundColor).toBe(OVERLAY_TOOL_SURFACE);
    for (const property of ['backgroundColor', 'backgroundImage', 'backdropFilter', 'boxShadow', 'borderRadius'] as const) {
      expect(actual[property]).toBe(reference[property]);
    }
    expect(getComputedStyle(screen.getByTestId('tooltip-surface-reference')).backgroundColor).toBe('rgba(18, 18, 18, 0.88)');
  });

  it.each(['family', 'placement'] as const)('hovering the %s shows one standard toolbar button and dispatches once to the family window', async target => {
    const f = fixture(); f.hover(f[target]); const execute = vi.spyOn(commandRegistry, 'execute');
    render(f.view(false, true));
    const toolbar = screen.getByRole('toolbar', { name: 'Object actions' });
    const button = within(toolbar).getByRole('button', { name: 'Edit parameters' });
    expect(button.classList.contains('MuiIconButton-sizeSmall')).toBe(true);
    expect(getComputedStyle(button).padding).toBe('6px');
    expect(getComputedStyle(button.querySelector('svg')!).fontSize).toBe('18px');
    expect(within(toolbar).getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByText('Click to edit')).toBeNull();
    expect(screen.queryByRole('slider')).toBeNull();
    fireEvent.click(button);
    // Command completion and lazy-module resolution make the dialog available.
    await finishOpeningParametricWindow(execute.mock.results[0].value);
    // rv-parametric-values-editor.tsx:34,132-144 still needs to commit its nested
    // Suspense content. Params are read synchronously; no loader/store event or
    // editor-ready promise/callback exposes that commit, so the DOM is the only
    // readiness signal. Observe it once without polling or a separate deadline.
    await new Promise<void>(resolve => {
      const ready = () => {
        if (!screen.queryByRole('textbox', { name: /Length/ })) return;
        observer.disconnect();
        resolve();
      };
      const observer = new MutationObserver(ready);
      releases.push(() => observer.disconnect());
      observer.observe(document.body, { childList: true, subtree: true, attributes: true });
      ready();
    });
    expect(screen.getByRole('dialog', { name: 'LoadingFrame_1' })).toBeTruthy();
    expect(execute).toHaveBeenCalledExactlyOnceWith('ui.panel.toggle',
      { panelId: PARAMETRIC_PANEL, target: f.address }, expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
    expect(screen.queryByRole('toolbar', { name: 'Object actions' })).toBeNull();
    expect(screen.getByRole('textbox', { name: /Length/ })).toBeTruthy();
    expect(parametricWindowsFor(f.viewer).getSnapshot()).toHaveLength(1);
  });

  it('keeps the initial position while the pointer and family move, with no grace timeout over the object', () => {
    vi.useFakeTimers(); const f = fixture(); f.hover(f.family);
    const rendered = render(f.view()); const toolbar = screen.getByRole('toolbar');
    const position = { left: toolbar.style.left, top: toolbar.style.top };
    f.family.position.set(3, 2, 1); f.hover(f.family, 400, 300); rendered.rerender(f.view());
    act(() => { vi.advanceTimersByTime(HOVER_MENU_GRACE_MS * 4); });
    expect({ left: toolbar.style.left, top: toolbar.style.top }).toEqual(position);
    expect(screen.getByRole('button', { name: 'Edit parameters' })).toBeTruthy();
  });

  it('allows 400 ms to enter the menu, stays under the pointer, then expires after leaving both', () => {
    vi.useFakeTimers(); const f = fixture(); f.hover(f.family); const rendered = render(f.view());
    const toolbar = screen.getByRole('toolbar'); const position = { left: toolbar.style.left, top: toolbar.style.top };
    f.hover(null); rendered.rerender(f.view());
    act(() => { vi.advanceTimersByTime(350); }); expect(screen.getByRole('toolbar')).toBe(toolbar);
    fireEvent.pointerEnter(toolbar);
    act(() => { vi.advanceTimersByTime(1200); }); expect(screen.getByRole('toolbar')).toBe(toolbar);
    expect({ left: toolbar.style.left, top: toolbar.style.top }).toEqual(position);
    fireEvent.pointerLeave(toolbar);
    act(() => { vi.advanceTimersByTime(399); }); expect(screen.getByRole('toolbar')).toBe(toolbar);
    act(() => { vi.advanceTimersByTime(1); }); expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('expires without entering the menu and cancels expiry when the object is reentered', () => {
    vi.useFakeTimers(); const f = fixture(); f.hover(f.family); const rendered = render(f.view());
    f.hover(null); rendered.rerender(f.view()); act(() => { vi.advanceTimersByTime(399); });
    f.hover(f.family, 300, 400); rendered.rerender(f.view());
    act(() => { vi.advanceTimersByTime(1000); }); expect(screen.getByRole('toolbar')).toBeTruthy();
    f.hover(null); rendered.rerender(f.view()); act(() => { vi.advanceTimersByTime(400); });
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('shows nothing without applicable entries and does not leak another viewer activation', () => {
    const a = fixture(); const b = fixture(false); b.hover(b.family);
    const rendered = render(b.view()); expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => activate(b.viewer)); expect(screen.getByRole('toolbar')).toBeTruthy();
    b.hover(new Object3D()); rendered.rerender(b.view());
    act(() => b.bus.emit('model-cleared')); expect(screen.queryByRole('toolbar')).toBeNull();
    expect(hoverMenuFor(a.viewer).size).toBe(1);
  });

  it('shows nothing over unrelated objects when the parametric provider is registered', () => {
    const f = fixture(); f.hover(new Object3D()); render(f.view());
    expect(screen.queryByRole('toolbar')).toBeNull(); expect(screen.queryByRole('button')).toBeNull();
  });

  it('renders two applicable entries as two standard buttons and removes external contributions on teardown', () => {
    const f = fixture(); f.hover(f.family); const rendered = render(f.view());
    let off = () => {};
    act(() => { off = registerHoverMenu(f.viewer, 'external', [externalEntry('Inspect object')]); });
    const buttons = within(screen.getByRole('toolbar')).getAllByRole('button');
    expect(buttons.map(b => b.getAttribute('aria-label'))).toEqual(['Edit parameters', 'Inspect object']);
    buttons.forEach(b => expect(b.classList.contains('MuiIconButton-sizeSmall')).toBe(true));
    const toolbar = screen.getByRole('toolbar', { name: 'Object actions' });
    expect(getComputedStyle(toolbar).flexDirection).toBe('row');
    const first = buttons[0].getBoundingClientRect();
    const second = buttons[1].getBoundingClientRect();
    expect(second.top).toBe(first.top);
    expect(second.left).toBeGreaterThan(first.right);
    // Different providers form different groups; only the second one carries the divider.
    const groups = [...toolbar.querySelectorAll<HTMLElement>('[data-rv-hover-menu-group]')];
    expect(groups).toHaveLength(2);
    expect(getComputedStyle(groups[0]).borderLeftStyle).toBe('none');
    expect(getComputedStyle(groups[1]).borderLeftStyle).toBe('solid');
    act(off); expect(within(screen.getByRole('toolbar')).getAllByRole('button')).toHaveLength(1);
    f.hover(new Object3D()); rendered.rerender(f.view());
  });

  it('installs one lazy overlay slot and releases it only after the last provider is deactivated', () => {
    const f = fixture(false);
    const first = registerHoverMenu(f.viewer, 'a', [externalEntry('First')]);
    const second = registerHoverMenu(f.viewer, 'b', [externalEntry('Second')]);
    const renewed = registerHoverMenu(f.viewer, 'a', [externalEntry('Renewed')]);
    const slots = () => f.viewer.uiRegistry.getSlotComponents('overlay').filter(e => e.pluginId === 'object-hover-menu');
    expect(slots()).toHaveLength(1);
    first(); second(); expect(slots()).toHaveLength(1);
    renewed(); expect(slots()).toHaveLength(0); expect(hoverMenuFor(f.viewer).size).toBe(0);
  });

  it('keeps child Drive and Sensor hover providers visible alongside the family action', async () => {
    const f = fixture(); f.child.userData.realvirtual = { HoverDrive: {}, HoverSensor: {} };
    for (const type of ['HoverDrive', 'HoverSensor']) {
      registerCapabilities(type, { ui: { tooltip: type, priority: 3 } });
      tooltipRegistry.registerDataResolver(type, () => ({ type }));
      tooltipRegistry.register({ contentType: type, component: () => <div>{type} details</div> });
    }
    f.hover(f.child); render(f.view(true));
    expect(screen.getByRole('button', { name: 'Edit parameters' })).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toContain('HoverDrive details'), budgeted());
    expect(screen.getByRole('tooltip').textContent).toContain('HoverSensor details');
    expect(tooltipStore.getSnapshot().visible.flatMap(b => b.contentEntries.map(e => e.data.type)))
      .toEqual(expect.arrayContaining(['HoverDrive', 'HoverSensor']));
  });

  it('preserves keyboard focus through the grace period and Escape dismisses without reopening or closing a panel', () => {
    vi.useFakeTimers(); const f = fixture(); f.hover(f.family); const rendered = render(f.view());
    const button = screen.getByRole('button', { name: 'Edit parameters' });
    act(() => button.focus()); f.hover(null); rendered.rerender(f.view());
    act(() => { vi.advanceTimersByTime(1000); }); expect(document.activeElement).toBe(button);
    // The window stack closes the menu and consumes the key: a listener after it
    // sees a claimed (defaultPrevented) Escape, so no panel closes with it.
    const seen: boolean[] = [];
    const escaped = (e: KeyboardEvent) => { seen.push(e.defaultPrevented); };
    window.addEventListener('keydown', escaped);
    try { fireEvent.keyDown(button, { key: 'Escape' }); expect(seen).toEqual([true]); }
    finally { window.removeEventListener('keydown', escaped); }
    expect(screen.queryByRole('toolbar')).toBeNull(); expect(document.activeElement).toBe(f.canvas);
    act(() => f.bus.emit('layout-content-added')); expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it.each(['{Enter}', ' '])('invokes the native toolbar button once with %s', async key => {
    const f = fixture(); f.hover(f.family); const execute = vi.spyOn(commandRegistry, 'execute');
    render(f.view(false, true));
    act(() => screen.getByRole('button', { name: 'Edit parameters' }).focus());
    await userEvent.keyboard(key);
    // Native command completion and lazy-module resolution replace the dialog polling deadline.
    expect(execute).toHaveBeenCalledOnce();
    await finishOpeningParametricWindow(execute.mock.results[0].value);
    expect(screen.getByRole('dialog', { name: 'LoadingFrame_1' })).toBeTruthy();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('keeps Escape dismissed for the current object until it is left and entered again', () => {
    const f = fixture(); f.hover(f.family); const rendered = render(f.view());
    fireEvent.keyDown(window, { key: 'Escape' });
    f.hover(f.family, 300, 250); rendered.rerender(f.view()); expect(screen.queryByRole('toolbar')).toBeNull();
    f.hover(null); rendered.rerender(f.view());
    f.hover(f.family); rendered.rerender(f.view()); expect(screen.getByRole('toolbar')).toBeTruthy();
  });

  it('an Escape typed in an editable field leaves the hover menu and the field alone (W8, Codex P2-2)', () => {
    const f = fixture(); f.hover(f.family); render(f.view());
    const field = document.createElement('input'); document.body.append(field);
    releases.push(() => field.remove());
    const fieldSaw = vi.fn((e: KeyboardEvent) => e.defaultPrevented);
    field.addEventListener('keydown', fieldSaw);
    act(() => field.focus());
    fireEvent.keyDown(field, { key: 'Escape' });
    // The field got the key first and unconsumed; nothing closed the menu.
    expect(fieldSaw).toHaveReturnedWith(false);
    expect(screen.getByRole('toolbar', { name: 'Object actions' })).toBeTruthy();
    expect(stackEntries().map(e => e.id)).toEqual(['object-hover-menu']);
  });

  it('beneath a forced MUI dialog the hover menu stays and the dialog stays (W8, Codex P2-2)', () => {
    const f = fixture(); f.hover(f.family);
    const dialogClose = vi.fn();
    render(<>{f.view()}<ThemeProvider theme={rvDarkTheme}>
      <Dialog open disableEscapeKeyDown onClose={dialogClose} aria-labelledby="forced-title">
        <DialogTitle id="forced-title">Forced</DialogTitle>
        <DialogContent><button type="button">Inside</button></DialogContent>
      </Dialog>
    </ThemeProvider></>);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Inside' }), { key: 'Escape' });
    expect(dialogClose).not.toHaveBeenCalled();
    expect(screen.getByRole('toolbar', { name: 'Object actions', hidden: true })).toBeTruthy();
  });

  it('releases its stack entry when the menu closes and when the layer unmounts (ui-surfaces 6)', () => {
    const f = fixture(); f.hover(f.family); const rendered = render(f.view());
    expect(stackEntries().map(e => e.id)).toEqual(['object-hover-menu']);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(stackEntries()).toEqual([]);
    f.hover(null); rendered.rerender(f.view()); f.hover(f.family); rendered.rerender(f.view());
    expect(stackEntries().map(e => e.id)).toEqual(['object-hover-menu']);
    rendered.unmount();
    expect(stackEntries()).toEqual([]);
  });

  it('resolves a regenerated, renamed family on the next hover using the same occurrence address', () => {
    const f = fixture(); f.hover(f.family); const rendered = render(f.view());
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    act(() => f.bus.emit('layout-content-removed')); expect(screen.queryByRole('toolbar')).toBeNull();
    const replacement = f.family.clone(); replacement.name = 'Renamed family';
    f.placement.remove(f.family); f.placement.add(replacement);
    f.addresses.delete(f.family); f.addresses.set(replacement, f.address); f.nodes.set(f.address, replacement);
    act(() => f.bus.emit('layout-content-added'));
    f.hover(replacement); rendered.rerender(f.view());
    fireEvent.click(screen.getByRole('button', { name: 'Edit parameters' }));
    expect(execute).toHaveBeenCalledExactlyOnceWith('ui.panel.toggle',
      { panelId: PARAMETRIC_PANEL, target: f.address }, expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
  });

  it('does not forward pointer or mouse presses into viewport interactions', () => {
    const f = fixture(); f.hover(f.family); render(f.view()); const pointer = vi.fn(); const mouse = vi.fn();
    document.addEventListener('pointerdown', pointer); document.addEventListener('mousedown', mouse);
    try {
      const button = screen.getByRole('button', { name: 'Edit parameters' });
      fireEvent.pointerDown(button); fireEvent.mouseDown(button);
      expect(pointer).not.toHaveBeenCalled(); expect(mouse).not.toHaveBeenCalled();
    } finally { document.removeEventListener('pointerdown', pointer); document.removeEventListener('mousedown', mouse); }
  });

  it('hides an entry whose registered command refuses, and never dispatches it', () => {
    const f = fixture(false); f.hover(f.family);
    const run = vi.fn();
    const impl = { enabled: () => ({ reason: 'Action unavailable' }), run };
    releases.push(commandRegistry.register({ id: 'hover-menu.test-refusal', label: 'Unavailable action', readOnly: true,
      scope: 'none', available: true, unavailableReason: 'Action unavailable', argsSchema: {},
      eagerImpl: impl, impl: async () => impl }));
    const args = {};
    registerHoverMenu(f.viewer, 'outside', [{ ...externalEntry('Unavailable action'),
      command: { id: 'hover-menu.test-refusal', args: () => args } }]);
    const execute = vi.spyOn(commandRegistry, 'execute'); render(f.view());
    expect(screen.queryByRole('button', { name: 'Unavailable action' })).toBeNull();
    expect(execute).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(commandRegistry.enabled('hover-menu.test-refusal', args, f.viewer)).not.toBe(true);
  });

  it('uses visibility rules without unregistering providers', () => {
    const f = fixture(false); f.hover(f.family);
    registerHoverMenu(f.viewer, 'outside', [{ ...externalEntry('Planner action'), visibilityRule: { shownOnlyIn: ['mode:planner'] } }]);
    render(f.view()); expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => activateContext('mode:planner')); expect(screen.getByRole('button', { name: 'Planner action' })).toBeTruthy();
    act(() => deactivateContext('mode:planner')); expect(screen.queryByRole('toolbar')).toBeNull();
    expect(hoverMenuFor(f.viewer).size).toBe(1);
    act(() => activateContext('mode:planner'));
    act(() => activateContext('xr')); expect(screen.queryByRole('toolbar')).toBeNull();
    expect(hoverMenuFor(f.viewer).size).toBe(1);
  });

  it('hides during signal linking and when tooltip overlays are switched off', () => {
    const f = fixture(); f.hover(f.family); render(f.view());
    act(() => setSignalLinkModeExplicit(true)); expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => setSignalLinkModeExplicit(false)); expect(screen.getByRole('toolbar')).toBeTruthy();
    act(() => setOverlayVisible('tooltips', false)); expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => setOverlayVisible('tooltips', true)); expect(screen.getByRole('toolbar')).toBeTruthy();
    expect(hoverMenuFor(f.viewer).size).toBe(1);
  });

  it.each(['model-cleared', 'model-loaded', 'layout-content-removed', 'editor-structure-changed'])('releases stale targets on %s', event => {
    const f = fixture(); f.hover(f.family); render(f.view());
    act(() => f.bus.emit(event)); expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => f.bus.emit('layout-content-added')); expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('dismisses on asset document changes without redirecting the captured action', () => {
    const f = fixture(); f.hover(f.family); render(f.view());
    act(() => setActiveAssetContext({ viewer: f.viewer, doc: {} as never }));
    expect(screen.queryByRole('toolbar')).toBeNull();
  });

  it('uses occurrence addresses across renames and resolves the first family while excluding nested placements', () => {
    const f = fixture(); const original = parametricTarget(f.viewer, f.family)!;
    f.family.name = 'Renamed'; expect(parametricTarget(f.viewer, f.family)?.key).toBe(original.key);
    const other = f.family.clone(); setNodeId(other, 'other-id'); f.placement.add(other);
    const nested = new Object3D(); nested.userData._layoutNestedOf = 'placement-a';
    const nestedFamily = f.family.clone(); setNodeId(nestedFamily, 'nested-id'); nested.add(nestedFamily);
    f.placement.remove(f.family, other); f.placement.add(nested, f.family, other);
    expect(resolveParametricFamily(f.placement)).toEqual({ root: f.family, moreFamilies: 1, isChild: false });
    f.placement.remove(other);
    expect(resolveParametricFamily(f.placement)).toEqual({ root: f.family, moreFamilies: 0, isChild: false });
    f.placement.remove(f.family);
    expect(resolveParametricFamily(f.placement)).toBeNull();
    f.placement.add(f.family, other);
    expect(parametricFamilyOf(f.child)).toBe(f.family);
    expect(parametricFamilyOf(nested)).toBe(nestedFamily);
    expect(parametricFamilyOf(null)).toBeNull();
    const copy = f.family.clone(); f.addresses.set(copy, 'placement-b#family-id');
    expect(parametricTarget(f.viewer, copy)?.key).not.toBe(original.key);
    Object.assign(f.viewer, { currentModelRoot: new Object3D() });
    expect(parametricTarget(f.viewer, f.family)?.key).not.toBe(original.key);
  });
});
