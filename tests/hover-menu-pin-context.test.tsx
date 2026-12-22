// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { Public } from '@mui/icons-material';
import { BoxGeometry, EventDispatcher, Mesh, MeshBasicMaterial, Object3D, PerspectiveCamera } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import type { ObjectHoverState } from '../src/hooks/use-hover';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { SelectionManager } from '../src/core/engine/rv-selection-manager';
import { EventEmitter } from '../src/core/rv-events';
import { rvDarkTheme } from '../src/core/hmi/theme';
import ContextToolbar from '../src/core/hmi/ContextToolbar';
import HoverMenuLayer from '../src/core/hmi/HoverMenuLayer';
import { HoverMenuRegistry, hoverMenuFor, type HoverMenuContext, type HoverMenuEntry } from '../src/core/hmi/hover-menu-registry';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { resetDynamicContexts } from '../src/core/hmi/ui-context-store';
import { setOverlayVisible } from '../src/core/overlay-visibility-store';
import { setSignalLinkModeExplicit, setSignalLinkModeSuspended } from '../src/plugins/signal-bind/signal-link-mode-store';

let hovered: ObjectHoverState | null = null;
vi.mock('../src/hooks/use-hover', () => ({ useHoveredObject: () => hovered }));
vi.mock('../src/hooks/use-viewport-insets', () => ({ useViewportInsets: () => ({ left: 0, right: 0, top: 0 }) }));
const releases: Array<() => void> = [];
const ctx = (name: string, viewer = {} as RVViewer): HoverMenuContext => {
  const node = new Object3D(); node.name = name; node.userData._rvType = 'RobotIK';
  return { viewer, node, contentNode: node, mesh: node, nodePath: name, nodeType: 'RobotIK', pointer: { x: 200, y: 300 }, hitPoint: null };
};
const entry = (name: string): HoverMenuEntry => ({ id: name, label: name, icon: Public, appliesTo: () => true,
  valueLabel: c => c.node.name, command: { id: 'pin-context.test', args: c => ({ target: c.node.name }) } });

beforeEach(() => {
  hovered = null; resetDynamicContexts(); setOverlayVisible('tooltips', true);
  setSignalLinkModeExplicit(false); setSignalLinkModeSuspended(false);
});
afterEach(() => { cleanup(); releases.splice(0).reverse().forEach(fn => fn()); vi.restoreAllMocks(); });

describe('registry context pins', () => {
  it('uses the latest owner, restores its predecessor and guards replacement disposers', () => {
    const registry = new HoverMenuRegistry(), a = {}, b = {}, first = ctx('first'), second = ctx('second');
    registry.register('robot', [entry('normal')]); registry.register('jog', [entry('jog')]);
    const changed = vi.fn(); registry.subscribe(changed);
    const old = registry.pinContext(a, first, { providers: ['jog'] });
    expect(registry.effectiveContext()).toEqual({ ctx: first, providers: ['jog'] });
    expect(registry.applicable(second).map(e => e.id)).toEqual(['jog:jog']);
    const releaseSecond = registry.pinContext(b, second);
    expect(registry.effectiveContext()?.ctx).toBe(second);
    expect(registry.applicable(first).map(e => e.valueLabel!(registry.effectiveContext()!.ctx))).toEqual(['second', 'second']);
    releaseSecond(); expect(registry.effectiveContext()?.ctx).toBe(first);
    const replacement = registry.pinContext(a, second, { providers: [] });
    old(); expect(registry.effectiveContext()?.ctx).toBe(second); expect(registry.applicable(first)).toEqual([]);
    replacement(); expect(registry.effectiveContext()).toBeNull();
    expect(registry.applicable(first)).toHaveLength(2);
    expect(changed).toHaveBeenCalledTimes(5);
  });

  it('releasing a covered pin preserves the active owner and suppression hides all pinned metadata', () => {
    const registry = new HoverMenuRegistry(), first = ctx('first'), second = ctx('second'), gesture = {};
    registry.register('normal', [entry('normal')], { title: () => 'wrong', anchor: () => first.node });
    registry.register('jog', [entry('jog')], { title: c => c.node.name, anchor: c => c.node,
      identity: c => ({ name: c.node.name, kind: 'Jog' }) });
    const a = registry.pinContext({}, first), b = registry.pinContext({}, second, { providers: ['jog'] });
    const revision = registry.getSnapshot(); a(); expect(registry.getSnapshot()).toBe(revision);
    expect(registry.titleFor(first)).toBe('second'); expect(registry.anchorFor(first)).toBe(second.node);
    expect(registry.identityFor(first)).toEqual({ name: 'second', kind: 'Jog' });
    registry.suppress(gesture, true);
    expect(registry.applicable(first)).toEqual([]); expect(registry.titleFor(first)).toBeUndefined();
    expect(registry.anchorFor(first)).toBeUndefined(); expect(registry.identityFor(first)).toBeUndefined();
    expect(registry.effectiveContext()?.ctx).toBe(second);
    registry.suppress(gesture, false); expect(registry.applicable(first).map(e => e.id)).toEqual(['jog:jog']);
    b(); b(); expect(registry.effectiveContext()).toBeNull();
  });
});

describe.each([['bottom', ContextToolbar], ['anchored', HoverMenuLayer]] as const)('%s pinned display', (_placement, Host) => {
  function fixture() {
    const bus = new EventEmitter(), selectionManager = new SelectionManager(), camera = new PerspectiveCamera(45, 1, .1, 100);
    camera.position.set(0, 0, 5); camera.updateMatrixWorld(true);
    const canvas = document.createElement('canvas'); document.body.append(canvas); releases.push(() => canvas.remove());
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 800, height: 600 } as DOMRect);
    const nodes: Object3D[] = [];
    const controls = new EventDispatcher<{ change: {} }>();
    const viewer = { camera, controls, renderer: { domElement: canvas }, selectionManager, on: bus.on.bind(bus), emit: bus.emit.bind(bus),
      registry: { getNode: (path: string) => nodes.find(n => n.name === path), getPathForNode: (node: Object3D) => node.name },
      highlighter: { highlightSelection() {}, clearSelection() {} } } as unknown as RVViewer;
    selectionManager.init(viewer as never); releases.push(() => selectionManager.dispose());
    const first = ctx('World', viewer), second = ctx('Tool', viewer), normal = ctx('normal', viewer);
    nodes.push(first.node, second.node, normal.node);
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()); first.node.add(mesh); first.node.updateMatrixWorld(true);
    releases.push(() => { mesh.geometry.dispose(); mesh.material.dispose(); });
    const registry = hoverMenuFor(viewer), impl = { enabled: () => true as const, run: vi.fn() };
    releases.push(commandRegistry.register({ id: 'pin-context.test', label: 'Test pin', scope: 'none', readOnly: true, available: true,
      unavailableReason: 'Unavailable', argsSchema: {}, eagerImpl: impl, impl: async () => impl }));
    releases.push(registry.register('normal', [entry('Normal action')], { title: () => 'Normal' }));
    releases.push(registry.register('jog', [entry('Frame')], { title: c => c.node.name, anchor: c => c.node }));
    const view = () => <ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}><Host viewer={viewer} /></RVViewerProvider></ThemeProvider>;
    return { viewer, registry, first, second, normal, view, controls };
  }

  it('renders values with no hover/selection, survives leave, restores stacked pins, then the previous context', () => {
    const f = fixture();
    expect(f.viewer.selectionManager.getSnapshot().nodes).toEqual([]); expect(hovered).toBeNull();
    const releaseFirst = f.registry.pinContext({}, f.first, { providers: ['jog'] });
    const ui = render(f.view());
    expect(screen.getByRole('button', { name: 'Frame' }).textContent).toBe('World');
    expect(screen.queryByRole('button', { name: 'Normal action' })).toBeNull();
    if (Host === HoverMenuLayer) expect(screen.getByRole('toolbar').hasAttribute('data-anchored')).toBe(true);
    act(() => { hovered = f.normal; f.viewer.selectionManager.select('normal'); });
    ui.rerender(f.view());
    expect(screen.getByRole('button', { name: 'Frame' }).textContent).toBe('World');
    expect(screen.queryByRole('button', { name: 'Normal action' })).toBeNull();
    fireEvent.pointerLeave(screen.getByRole('toolbar'));
    let releaseSecond!: () => void;
    act(() => { releaseSecond = f.registry.pinContext({}, f.second, { providers: ['jog'] }); });
    expect(screen.getByRole('button', { name: 'Frame' }).textContent).toBe('Tool');
    act(() => releaseSecond()); expect(screen.getByRole('button', { name: 'Frame' }).textContent).toBe('World');
    const gesture = {};
    act(() => f.registry.suppress(gesture, true)); expect(screen.queryByRole('toolbar')).toBeNull();
    act(() => f.registry.suppress(gesture, false)); expect(screen.getByRole('button', { name: 'Frame' }).textContent).toBe('World');
    hovered = f.normal;
    act(() => { if (Host === ContextToolbar) f.viewer.selectionManager.select('normal'); releaseFirst(); });
    ui.rerender(f.view());
    expect(screen.getByRole('button', { name: 'Normal action' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Frame' }).textContent).toBe('normal');
    expect(f.registry.effectiveContext()).toBeNull();
  });

  it('follows camera changes while pinned, hides off-screen anchors only in the pill, and restores them on return', async () => {
    const f = fixture();
    const release = f.registry.pinContext({}, f.first, { providers: ['jog'] });
    const ui = render(f.view());
    const left = getComputedStyle(screen.getByRole('toolbar')).left;
    const revision = f.registry.getSnapshot();
    const cameraChange = async (x: number, z = 5) => {
      await act(async () => {
        f.viewer.camera.position.set(x, 0, z); f.viewer.camera.updateMatrixWorld(true);
        for (let i = 0; i < 3; i++) f.controls.dispatchEvent({ type: 'change' });
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      });
    };
    await cameraChange(.5);
    expect(f.registry.getSnapshot()).toBe(revision);
    if (Host === HoverMenuLayer) expect(getComputedStyle(screen.getByRole('toolbar')).left).not.toBe(left);
    else expect(screen.getByRole('button', { name: 'Frame' }).textContent).toBe('World');
    for (const [x, z] of [[100, 5], [0, -5]]) {
      await cameraChange(x, z);
      if (Host === HoverMenuLayer) expect(screen.queryByRole('toolbar')).toBeNull();
      else expect(screen.getByRole('button', { name: 'Frame' }).textContent).toBe('World');
      expect(f.registry.effectiveContext()?.ctx).toBe(f.first);
    }
    await cameraChange(0);
    expect(screen.getByRole('button', { name: 'Frame' }).textContent).toBe('World');
    if (Host === HoverMenuLayer) expect(getComputedStyle(screen.getByRole('toolbar')).left).toBe(left);
    const remove = vi.spyOn(f.controls, 'removeEventListener');
    act(() => release());
    if (Host === HoverMenuLayer) expect(remove).toHaveBeenCalledWith('change', expect.any(Function));
    ui.unmount();
  });
});
