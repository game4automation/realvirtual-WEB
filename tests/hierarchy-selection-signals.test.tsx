// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { ForceConfirmDialog } from '../src/core/hmi/ForceConfirmDialog';
import { resetForceConfirm } from '../src/core/hmi/force-confirm-store';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { Scene, type Object3D } from 'three';
import { nodeSignalsFixture } from './helpers/node-signals-fixture';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { PluginContext } from '../src/core/rv-plugin-context';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { SelectionManager } from '../src/core/engine/rv-selection-manager';
import { HierarchyBrowser } from '../src/core/hmi/rv-hierarchy-browser';
import { hierarchySections } from '../src/core/hmi/hierarchy-sections';
import { SelectionSignalsPlugin, activate } from '../src/features/selection-signals.body';
import { SelectionSignalsHierarchySettings } from '../src/features/selection-signals-hierarchy-settings';

import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';

const key = 'rv-hierarchy-signals-mode';
const releases: Array<() => void> = [];
beforeAll(async () => { await page.viewport(1280, 800); });
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal', 'hierarchy.selectionSignals']);
});
afterEach(() => {
  cleanup();
  resetForceConfirm();
  releases.splice(0).reverse().forEach(fn => fn());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function fixture(count = 3) {
  const f = nodeSignalsFixture();
  const events = new EventEmitter<ViewerEvents>();
  const scene = new Scene();
  scene.add(f.root);
  const selection = new SelectionManager();
  const editor = new RvExtrasEditorPlugin();
  const highlighter = { clear: vi.fn(), highlight: vi.fn(), clearSelection: vi.fn(), highlightSelection: vi.fn() };
  const open = vi.fn();
  const { viewer } = f;
  Object.assign(viewer, {
    scene, selectionManager: selection, on: events.on.bind(events), emit: events.emit.bind(events),
    modes: { activeMode: 'hmi', subscribe: () => () => {}, getSnapshot: () => 0 },
    getPlugin: (id: string) => id === 'rv-extras-editor' ? editor : undefined,
    highlighter, leftPanelManager: new LeftPanelManager(), contextMenu: { open, register() {} }, documentOpenId: 1, fitToNodes: vi.fn(),
  });
  selection.init(viewer);
  editor.onModelLoaded({} as LoadResult, viewer);
  if (!editor.panelOpen) editor.togglePanel();
  const station = f.add('Station1', f.root, { LayoutObject: {} });
  const winder = f.add('Winder', station);
  const other = f.add('Station2');
  const signals = Array.from({ length: count }, (_, i) => f.signal('Run' + i, winder, 'Station1.Run' + i));
  const plugin = new SelectionSignalsPlugin();
  plugin.init(viewer, { events: viewer } as unknown as PluginContext);
  releases.push(() => { plugin.dispose(); editor.dispose(); selection.dispose(); f.signalUsage.dispose(); });
  const select = (...nodes: Object3D[]) => act(() => selection.selectNodes(nodes));
  const hover = (node: Object3D | null) => act(() => events.emit('object-hover', node ? { node } as ViewerEvents['object-hover'] : null));
  const mount = (width = 320) => {
    editor.setPanelWidth(width);
    return render(<RVViewerProvider value={viewer}>
      <ThemeProvider theme={rvDarkTheme}><HierarchyBrowser viewer={viewer} /></ThemeProvider>
    </RVViewerProvider>);
  };
  return { ...f, station, winder, signals, other, events, plugin, selection, select, hover, mount, open, highlighter };
}

const list = () => screen.getByRole('tree', { name: 'Signals' });
const heading = () => screen.getByTestId('selection-signals-heading');
const row = (node: Object3D, tree = list()) => tree.querySelector<HTMLElement>(`[data-row-key$="${node.uuid}"]`)!;
async function ready() {
  await screen.findByTestId('selection-signals-heading');
  await waitFor(() => expect(list().querySelector('[role=treeitem]')).toBeTruthy());
}

describe('Signals below the hierarchy', () => {
  it.each(['click', '{Enter}', ' '])('restores Selection from the Off strip with %s', async input => {
    const f = fixture();
    f.select(f.station);
    f.mount(280);
    await ready();
    render(<RVViewerProvider value={f.viewer}><SelectionSignalsHierarchySettings /></RVViewerProvider>);
    const execute = vi.spyOn(commandRegistry, 'execute');
    fireEvent.mouseDown(screen.getAllByRole('combobox', { name: 'Signals mode' })[0]);
    fireEvent.click(await screen.findByRole('option', { name: 'Off' }));
    const button = await screen.findByRole('button', { name: 'Show signals of the selection' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('Signals · off')).toBeTruthy();
    expect(screen.queryByRole('tree', { name: 'Signals' })).toBeNull();
    expect(screen.getByRole('combobox').textContent).toBe('Off');
    expect(document.activeElement).toBe(button);
    if (input === 'click') await userEvent.click(button);
    else await userEvent.keyboard(input);
    await ready();
    expect(localStorage.getItem(key)).toBe('Selection');
    const selects = screen.getAllByRole('combobox', { name: 'Signals mode' });
    expect(selects.map(control => control.textContent)).toEqual(['Selection', 'Selection']);
    expect(document.activeElement).toBe(selects[0]);
    for (const mode of ['Off', 'Selection']) {
      expect(execute).toHaveBeenCalledWith('ui.hierarchy.setSignalsMode', { mode }, { viewer: f.viewer, origin: 'ui' });
    }
  });

  it('accepts the same mode command from MCP and refuses an unknown mode', async () => {
    const f = fixture();
    const set = (mode: string) => commandRegistry.execute('ui.hierarchy.setSignalsMode', { mode }, { viewer: f.viewer, origin: 'mcp' });
    expect((await set('Off')).ok).toBe(true);
    expect((await set('other')).ok).toBe(false);
    expect(localStorage.getItem(key)).toBe('Off');
    f.mount();
    const button = await screen.findByRole('button', { name: 'Show signals of the selection' });
    await userEvent.click(button);
    expect(document.activeElement).toBe(screen.getByRole('tree', { name: 'Scene hierarchy' }));
    f.select(f.station);
    await ready();
  });

  it('resizes both virtual viewports, remembers the split and resets to automatic height', async () => {
    const f = fixture(80);
    f.select(f.station);
    const ui = f.mount(280);
    await ready();
    f.select(f.signals[0]);
    const tree = screen.getByRole('tree', { name: 'Scene hierarchy' });
    await waitFor(() => expect(tree.scrollHeight).toBeGreaterThan(tree.clientHeight));
    const grip = () => screen.getByRole('separator', { name: 'Signals height' });
    const value = (attr = 'now') => Number(grip().getAttribute('aria-value' + attr));
    const step = (key: string) => fireEvent.keyDown(grip(), { key });
    const saved = 'rv-hierarchy-signals-height';
    expect(grip().getAttribute('aria-orientation')).toBe('horizontal');
    const initial = value();
    const initialRows = list().querySelectorAll('[role=treeitem]').length;
    const initialNodes = tree.querySelectorAll('[role=treeitem]').length;
    for (const region of [tree, list()]) {
      expect(region.scrollHeight).toBeGreaterThan(region.clientHeight);
      expect(getComputedStyle(region).overflowY).toMatch(/auto|scroll/);
      expect(getComputedStyle(region).scrollbarWidth).not.toBe('none');
      expect(region.classList.contains('rv-scroll')).toBe(true);
      region.scrollTop = 42;
      expect(region.scrollTop).toBe(42);
      region.scrollTop = 0;
    }
    grip().focus();
    step('ArrowUp');
    expect(value()).toBe(initial + 20);
    step('ArrowDown');
    expect(value()).toBe(initial);
    step('End');
    step('ArrowUp');
    expect(value()).toBe(value('max'));
    expect(tree.clientHeight).toBeGreaterThanOrEqual(120);
    await waitFor(() => {
      expect(list().querySelectorAll('[role=treeitem]').length).toBeGreaterThan(initialRows);
      expect(tree.querySelectorAll('[role=treeitem]').length).toBeLessThan(initialNodes);
    });
    // Send the next key after both virtualizers finish this resize delivery.
    await new Promise(requestAnimationFrame);
    step('Home');
    step('ArrowDown');
    expect(value()).toBe(value('min'));
    expect(list().clientHeight).toBeGreaterThanOrEqual(40);
    expect(document.activeElement).toBe(grip());
    const min = value();
    const capture = vi.spyOn(grip(), 'setPointerCapture').mockImplementation(() => {});
    fireEvent.pointerDown(grip(), { pointerId: 7, clientY: 400, button: 0 });
    expect(capture).toHaveBeenCalledWith(7);
    fireEvent.pointerMove(grip(), { pointerId: 7, clientY: 300 });
    await waitFor(() => expect(value()).toBe(min + 100));
    fireEvent.pointerUp(grip(), { pointerId: 7, clientY: 300 });
    expect(localStorage.getItem(saved)).toBe(String(min + 100));
    fireEvent.pointerDown(grip(), { pointerId: 8, clientY: 300, button: 0 });
    fireEvent.pointerMove(grip(), { pointerId: 8, clientY: 1000 });
    await waitFor(() => expect(value()).toBe(min));
    fireEvent.pointerCancel(grip(), { pointerId: 8 });
    expect(value()).toBe(min + 100);
    expect(localStorage.getItem(saved)).toBe(String(min + 100));
    // Remount with the original 80-row anchor.
    f.select(f.station);
    ui.unmount();
    f.mount(280);
    await ready();
    await waitFor(() => expect(value()).toBe(min + 100));
    fireEvent.doubleClick(grip());
    expect(value()).toBe(initial);
    expect(localStorage.getItem(saved)).toBeNull();
    step('End');
    const preferred = value();
    try {
      await page.viewport(1280, 480);
      await waitFor(() => expect(value()).toBeLessThan(preferred));
      expect(value()).toBe(value('max'));
      expect(screen.getByRole('tree', { name: 'Scene hierarchy' }).clientHeight).toBeGreaterThanOrEqual(120);
      expect(localStorage.getItem(saved)).toBe(String(preferred));
    } finally {
      await page.viewport(1280, 800);
    }
    await waitFor(() => expect(value()).toBe(preferred));
  });

  it.each([360, 320, 280])('uses the deep primary, steps up without selecting and keeps an independent Shift range at %i', async width => {
    const f = fixture();
    f.signal('Spare', f.station, 'Station1.Spare');
    f.select(f.other, f.winder);
    f.mount(width);
    await ready();
    expect(heading().textContent).toContain('Signals · Station1 › Winder · 3');
    expect(document.querySelector('[data-left-panel]')!.clientWidth).toBe(width);
    expect(heading().scrollWidth).toBeLessThanOrEqual(width);
    expect(list().getBoundingClientRect().height).toBeLessThanOrEqual(160);
    fireEvent.click(screen.getByRole('button', { name: 'Show Station1 signals' }));
    expect(f.selection.primaryNode).toBe(f.winder);
    expect(heading().textContent).toContain('Signals · Station1 · 4');
    const tree = screen.getByRole('tree', { name: 'Scene hierarchy' });
    const [a, b, c] = f.signals;
    expect(within(row(a)).getByText('Run0').getBoundingClientRect().width).toBeGreaterThan(0);
    expect(row(a).getBoundingClientRect().height).toBe(20);
    expect(row(a).querySelector('.MuiChip-root')!.getBoundingClientRect().height).toBe(16);
    expect(getComputedStyle(list()).paddingBottom).toBe('8px');
    fireEvent.click(row(a));
    expect(f.selection.primaryNode).toBe(a);
    expect(heading().textContent).toContain('Station1 · 4');
    await waitFor(() => expect(row(a, tree)?.getAttribute('aria-selected')).toBe('true'));
    expect(row(a).getAttribute('aria-selected')).toBe('true');
    expect(row(a).id).toBe('hsec-selection-signals-' + a.uuid);
    expect(row(a).id).not.toBe(row(a, tree).id);
    expect(list().getAttribute('aria-activedescendant')).toBe(row(a).id);
    expect(tree.getAttribute('aria-activedescendant')).toBe(row(a, tree).id);
    fireEvent.click(row(b, tree));
    fireEvent.click(row(c), { shiftKey: true });
    expect(f.selection.getSnapshot().nodes).toEqual([a, b, c]);
    fireEvent.click(row(c, tree), { shiftKey: true });
    expect(f.selection.getSnapshot().nodes).toEqual([b, c]);
    fireEvent.mouseEnter(row(b));
    await waitFor(() => expect(f.highlighter.highlight).toHaveBeenCalledWith(b, true, { includeChildDrives: false }));
    fireEvent.mouseLeave(row(b));
    fireEvent.contextMenu(row(c));
    expect(f.open).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ node: c }));
    f.select(a, f.other);
    expect(screen.getByText('No signals for selection')).toBeTruthy();
    f.select();
    expect(screen.queryByTestId('selection-signals-heading')).toBeNull();
  });

  it.each([280, 360])('keeps the deep path accessible and links the visible ancestors at %i', async width => {
    const f = fixture(0);
    const lamp = f.add('ReadyLamp', f.winder);
    f.signal('Ready', lamp, 'Station1.Ready');
    f.select(lamp);
    f.mount(width);
    await ready();
    const path = 'Station1 › Winder › ReadyLamp';
    expect(heading().title).toBe(path);
    expect(screen.getByRole('heading', { name: 'Signals · ' + path + ' · 1' })).toBe(heading());
    const links = within(heading()).getAllByRole('button');
    expect(links).toHaveLength(width === 280 ? 1 : 2);
    expect(heading().innerText).toContain('ReadyLamp');
    if (width === 280) expect(heading().innerText).not.toContain('Winder');
    fireEvent.click(links.at(-1)!);
    expect(f.selection.primaryNode).toBe(lamp);
    expect(heading().textContent).toContain('Winder · 1');
  });

  it.each([280, 360])('uses the tree leaf layout and tooltip for signals at %i px', async width => {
    const f = fixture(0);
    f.winder.userData.realvirtual = { AssetReference: { path: 'library/Winder.glb' } };
    const group = f.add('Signals', f.winder);
    const start = f.signal('Start', group, 'Station1.Start', 'PLCInputBool');
    const readyNode = f.signal('Ready', group, 'Station1.Ready');
    f.select(f.station);
    f.mount(width);
    await ready();
    f.select(start);
    const tree = screen.getByRole('tree', { name: 'Scene hierarchy' });
    await waitFor(() => expect(row(readyNode, tree)).toBeTruthy());
    await userEvent.hover(heading());
    for (const signal of [start, readyNode]) {
      const upper = row(signal, tree);
      const lower = row(signal);
      const name = within(lower).getByText(signal.name);
      const original = within(upper).getByText(signal.name);
      expect(name.className).toBe(original.className);
      expect(name.getAttribute('aria-label')).toBe('Scene/Station1/Winder/Signals/' + signal.name);
      expect(lower.getAttribute('aria-level')).toBe('1');
      expect(lower.getAttribute('data-selectable')).toBe('true');
      expect(lower.getAttribute('aria-selected')).toBe(upper.getAttribute('aria-selected'));
      expect(lower.firstElementChild!.className).toBe(upper.firstElementChild!.className);
      expect(lower.firstElementChild!.getBoundingClientRect().width).toBe(16);
      expect(lower.getBoundingClientRect().height).toBe(upper.getBoundingClientRect().height);
      expect(getComputedStyle(lower).backgroundColor).toBe(getComputedStyle(upper).backgroundColor);
      expect(getComputedStyle(name).opacity).toBe('0.45');
      expect(getComputedStyle(name).fontWeight).toBe(signal === start ? '600' : '400');
      const badge = lower.querySelector<HTMLElement>('.MuiChip-root')!;
      expect(badge.textContent).toContain('Station1.' + signal.name);
      expect(badge.parentElement!.className).toBe(upper.querySelector('.MuiChip-root')!.parentElement!.className);
      expect(getComputedStyle(badge.parentElement!).flexShrink).toBe('0');
      expect(getComputedStyle(badge.querySelector('.MuiChip-label')!).display)
        .toBe(getComputedStyle(upper.querySelector('.MuiChip-label')!).display);
    }
    await userEvent.hover(within(row(readyNode)).getByText('Ready'));
    const hover = getComputedStyle(row(readyNode)).backgroundColor;
    expect(hover).not.toBe('rgba(0, 0, 0, 0)');
    expect((await screen.findByRole('tooltip')).textContent).toBe('Scene/Station1/Winder/Signals/Ready');
    await userEvent.hover(within(row(readyNode, tree)).getByText('Ready'));
    expect(getComputedStyle(row(readyNode, tree)).backgroundColor).toBe(hover);
  });

  it('qualifies only ambiguous labels across the entire list, including virtualized rows', async () => {
    const f = fixture(0);
    const first = f.signal('Start', f.winder, 'Station1.Start');
    const unique = f.signal('Stop', f.station, 'Station1.Stop');
    for (let i = 0; i < 50; i++) f.signal('Run' + i, f.station, 'Station1.Run' + i);
    const last = f.signal('Start', f.other, 'Station2.Start');
    f.select(f.root);
    f.mount(360);
    await ready();
    const label = (object: Object3D) => row(object).querySelector('.MuiTypography-root')!;
    expect(row(last)).toBeNull();
    expect(label(first).textContent).toBe('Station1.Start');
    expect(label(first).getAttribute('aria-label')).toBe('Scene/Station1/Winder/Start');
    expect(label(unique).textContent).toBe('Stop');
    fireEvent.keyDown(list(), { key: 'End' });
    await waitFor(() => expect(row(last)).toBeTruthy());
    expect(label(last).textContent).toBe('Station2.Start');
    f.select(f.station);
    await waitFor(() => expect(row(first)).toBeTruthy());
    expect(label(first).textContent).toBe('Start');
  });

  it('keeps the tree chip width and scrolls to the release control at 280 px', async () => {
    const f = fixture(0);
    const name = 'ConveyorDriveWithAVeryLongSignalName';
    const signal = f.signal(name, f.winder, 'Station1.' + name);
    f.signalStore.forceSignal('Station1.' + name, true);
    f.select(f.winder);
    f.mount(280);
    await ready();
    const item = row(signal);
    const owner = within(item).getByText(name);
    const tail = within(item).getByText('OutBool ●');
    const release = item.querySelector('.MuiChip-deleteIcon')!;
    expect(owner.clientWidth).toBeGreaterThan(0);
    expect(owner.scrollWidth).toBeGreaterThan(owner.clientWidth);
    expect(getComputedStyle(owner).textOverflow).toBe('ellipsis');
    expect(tail.getBoundingClientRect().right).toBeLessThanOrEqual(release.getBoundingClientRect().left + 1);
    f.select(signal);
    const tree = screen.getByRole('tree', { name: 'Scene hierarchy' });
    await waitFor(() => expect(row(signal, tree)).toBeTruthy());
    const chip = (element: HTMLElement) => element.querySelector('.MuiChip-root')!;
    expect(chip(item).getBoundingClientRect().width).toBe(chip(row(signal, tree)).getBoundingClientRect().width);
    expect(list().scrollWidth).toBeGreaterThan(list().clientWidth);
    list().scrollLeft = list().scrollWidth;
    expect(release.getBoundingClientRect().right).toBeLessThanOrEqual(list().getBoundingClientRect().right);
  });

  it('synchronizes both controls and both viewers, persists Off and restores from options', async () => {
    const a = fixture(), b = fixture();
    a.select(a.station); b.select(b.winder);
    a.mount(); b.mount();
    render(<RVViewerProvider value={a.viewer}><SelectionSignalsHierarchySettings /></RVViewerProvider>);
    await waitFor(() => expect(screen.getAllByRole('combobox', { name: 'Signals mode' })).toHaveLength(3));
    const set = async (choice: string) => {
      fireEvent.mouseDown(screen.getAllByRole('combobox', { name: 'Signals mode' })[0]);
      fireEvent.click(await screen.findByRole('option', { name: choice }));
      await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
      expect(localStorage.getItem(key)).toBe(choice);
    };
    await set('Hover');
    expect(screen.getAllByRole('combobox').map(c => c.textContent)).toEqual(['Hover', 'Hover', 'Hover']);
    await set('Off');
    expect(screen.queryAllByTestId('selection-signals-heading')).toHaveLength(0);
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    await set('Selection');
    expect(screen.getAllByTestId('selection-signals-heading')).toHaveLength(2);
  });

  it('debounces hover, holds over the panel and cancels work at document change and clear', async () => {
    localStorage.setItem(key, 'Hover');
    const f = fixture();
    f.select(f.station); f.mount();
    await ready();
    const panel = document.querySelector('[data-left-panel]')!;
    vi.useFakeTimers();
    const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
    f.hover(f.other); tick(149);
    expect(heading().textContent).toContain('Station1 · 3');
    f.hover(f.winder); tick(149);
    expect(heading().textContent).toContain('Station1 · 3');
    tick(1);
    expect(heading().textContent).toContain('Winder');
    f.hover(null);
    fireEvent.pointerEnter(panel);
    tick(200);
    expect(heading().textContent).toContain('Winder');
    fireEvent.pointerLeave(panel);
    tick(200);
    expect(heading().textContent).toContain('Winder');
    f.hover(null); tick(149);
    expect(heading().textContent).toContain('Winder');
    tick(1);
    expect(heading().textContent).toContain('Station1 · 3');
    f.hover(f.winder);
    Object.assign(f.viewer, { documentOpenId: 2 });
    act(() => f.events.emit('document-opened', { openId: 2 }));
    tick(200);
    expect(heading().textContent).toContain('Station1 · 3');
    f.select();
    expect(screen.queryByTestId('selection-signals-heading')).toBeNull();
    f.hover(f.other); tick(150);
    expect(screen.getByText('No signals for selection')).toBeTruthy();
    f.hover(null); tick(150);
    expect(screen.queryByTestId('selection-signals-heading')).toBeNull();
    f.hover(f.station);
    act(() => f.events.emit('model-cleared', undefined));
    tick(200);
    expect(screen.queryByTestId('selection-signals-heading')).toBeNull();
    expect(hierarchySections(f.viewer)).toHaveLength(1);
  });

  it('keeps the hovered list and force target when the confirmation dialog takes the pointer', async () => {
    localStorage.setItem(key, 'Hover');
    const f = fixture();
    f.select(f.station);
    f.mount();
    render(<ForceConfirmDialog />);
    const panel = document.querySelector('[data-left-panel]')!;
    await ready();
    vi.useFakeTimers();
    f.hover(f.winder);
    act(() => vi.advanceTimersByTime(150));
    expect(heading().textContent).toContain('Winder');
    const tree = list();
    const chip = tree.querySelector('.MuiChip-root')!;
    f.hover(null);
    fireEvent.pointerEnter(panel);
    act(() => vi.advanceTimersByTime(150));
    vi.useRealTimers();
    fireEvent.click(chip);
    const confirm = await screen.findByRole('button', { name: 'Enable forcing' });
    fireEvent.pointerLeave(panel);
    expect(tree.isConnected).toBe(true);
    expect(chip.isConnected).toBe(true);
    fireEvent.click(confirm);
    await waitFor(() => expect(f.signalStore.getForcedValue('Station1.Run0')).toBe(true));
  });

  it('cancels a pending hover on disable and reads the saved mode again on remount', async () => {
    localStorage.setItem(key, 'Hover');
    const f = fixture();
    f.select(f.station);
    const ui = f.mount();
    await ready();
    vi.useFakeTimers();
    f.hover(f.winder);
    act(() => f.plugin.onDeactivate());
    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByTestId('selection-signals-heading')).toBeNull();
    vi.useRealTimers();
    act(() => f.plugin.onActivate());
    await ready();
    expect(heading().textContent).toContain('Station1 · 3');
    ui.unmount();
    localStorage.setItem(key, 'Off');
    f.mount();
    render(<SelectionSignalsHierarchySettings />);
    expect(screen.getByRole('combobox', { name: 'Signals mode' }).textContent).toBe('Off');
    expect(screen.queryByTestId('selection-signals-heading')).toBeNull();
  });

  it('drops held anchors on deletion and reload, preserves registration, releases on disable and disposal', async () => {
    const f = fixture();
    f.select(f.station); f.mount();
    await ready();
    const [entry] = hierarchySections(f.viewer);
    f.select(f.signals[0]);
    expect(heading().textContent).toContain('Station1 · 3');
    act(() => {
      f.registry.unregisterNode('Scene/Station1', f.station);
      f.signalUsage.invalidate();
    });
    await waitFor(() => expect(heading().textContent).toContain('Run0 · 1'));
    act(() => f.events.emit('model-cleared', undefined));
    expect(screen.queryByTestId('selection-signals-heading')).toBeNull();
    expect(hierarchySections(f.viewer)[0]).toBe(entry);
    const replacement = f.add('Station1');
    f.select(replacement);
    act(() => f.events.emit('model-loaded', {} as ViewerEvents['model-loaded']));
    expect(screen.getByText('No signals for selection')).toBeTruthy();
    act(() => f.plugin.onDeactivate());
    expect(hierarchySections(f.viewer)).toHaveLength(0);
    act(() => { f.plugin.onActivate(); f.plugin.onDeactivate(); });
    await act(async () => { await import('../src/core/hmi/hierarchy-sections'); });
    expect(hierarchySections(f.viewer)).toHaveLength(0);
    act(() => f.plugin.onActivate());
    expect(await screen.findByText('No signals for selection')).toBeTruthy();
    act(() => f.plugin.dispose());
    expect(hierarchySections(f.viewer)).toHaveLength(0);
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect(activate(f.viewer)).toBe(false);
  });

  it('virtualizes all 500 entries and moves the active descendant to an offscreen signal', async () => {
    const f = fixture(500);
    f.select(f.station);
    f.mount(280);
    await ready();
    const tree = list();
    expect(heading().textContent).toContain('Station1 · 500');
    expect(within(tree).getAllByRole('treeitem').length).toBeLessThan(50);
    expect(row(f.signals[499])).toBeNull();
    tree.focus();
    fireEvent.keyDown(tree, { key: 'End' });
    await waitFor(() => expect(tree.getAttribute('aria-activedescendant')).toBe('hsec-selection-signals-' + f.signals[499].uuid));
    fireEvent.keyDown(tree, { key: 'ArrowUp', shiftKey: true });
    expect(f.selection.getSnapshot().nodes).toEqual(f.signals.slice(498));
    fireEvent.keyDown(tree, { key: 'Home' });
    await waitFor(() => expect(tree.getAttribute('aria-activedescendant')).toBe('hsec-selection-signals-' + f.signals[0].uuid));
    expect(tree.scrollTop).toBe(0);
  });

  it('uses the carrier namespace at depth and falls back to chips for stale paths and interface signals', async () => {
    const f = fixture(0);
    const local = f.signal('Start', f.station, 'Station1.Start');
    const global = f.signal('Start', f.root);
    f.signalStore.register('PLC.Run', '__iface__/PLC.Run', false, 'PLCOutputBool');
    f.winder.userData.realvirtual = { WebSensor: { SignalBool: 'Start' } };
    f.signalUsage.registerProvider('external', { collect: sink => {
      sink.add({ kind: 'binding', signal: 'PLC.Run', byName: true, resolved: true, label: 'external', nodePath: 'Scene/Station1/Winder' });
      sink.add({ kind: 'component-field', signal: 'Missing', signalPath: 'Scene/Station1/Missing', resolved: false,
        label: 'missing', nodePath: 'Scene/Station1/Winder' });
    } });
    f.select(f.winder); f.mount();
    await ready();
    expect(heading().textContent).toContain('Winder · 2 · 1 unresolved');
    expect(row(local)).toBeTruthy();
    expect(row(global)).toBeNull();
    const iface = within(list()).getByRole('treeitem', { name: 'PLC.Run' });
    expect(iface.querySelector('.MuiChip-root')).toBeTruthy();
    const short = within(iface).getByText('Run');
    expect(short.getAttribute('aria-label')).toBe('__iface__/PLC.Run');
    expect(short.className).toBe(within(row(local)).getByText('Start').className);
    expect(iface.firstElementChild!.className).toBe(row(local).firstElementChild!.className);
    expect(iface.className).toBe(row(local).className);
    expect(iface.querySelector('.MuiChip-root')!.textContent).toContain('PLC.Run');
    const path = f.signalStore.getPath.bind(f.signalStore);
    vi.spyOn(f.signalStore, 'getPath').mockImplementation(name => name === 'Station1.Start' ? 'Scene/Start' : path(name));
    act(() => f.signalUsage.invalidate());
    await waitFor(() => expect(row(local)).toBeNull());
    expect(row(global)).toBeNull();
    const fallback = within(list()).getByRole('treeitem', { name: 'Station1.Start' });
    expect(within(fallback).getByText('Start').className).toBe(short.className);
    expect(fallback.className).toBe(iface.className);
    fireEvent.click(fallback);
    fireEvent.contextMenu(fallback);
    expect(f.open).not.toHaveBeenCalled();
    expect(f.selection.primaryNode).toBe(f.winder);
  });
});
