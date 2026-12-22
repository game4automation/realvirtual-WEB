// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineLibrarySelectorFeature } from '../src/features/library-selector.register';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { SlotRenderer } from '../src/core/hmi/HMIShell';
import { commandRegistry, type CommandImpl } from '../src/core/hmi/rv-command-registry';
import { ensureLibrarySelectorCommandsRegistered } from '../src/core/hmi/library-selector-command-descriptors';
import { librarySelectorDialogFor } from '../src/core/library/library-selector-dialog-store';
import { LibrarySelectorDialogHost } from '../src/core/library/LibrarySelectorDialogHost';
import { LIBRARY_SELECTOR_PROVIDER, LIBRARY_SELECTOR_SOURCE_ID } from '../src/core/library/library-selector-source';
import { hoverMenuFor, type HoverMenuContext } from '../src/core/hmi/hover-menu-registry';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { robotHoverWorld } from './helpers/robot-hover-world';

const node = 'cell#socket';
const option = { id: 'tool-b', name: 'Tool B', selected: false };
const choices = { state: 'ready', options: [option], collections: [] };
let viewer: RVViewer;
let socket: Object3D;
const off: Array<() => void> = [];

function fake(id: string, impl: CommandImpl) {
  off.push(commandRegistry.register({
    id, label: id, scope: 'none', available: true, unavailableReason: 'unavailable',
    readOnly: id === 'librarySelector.options', argsSchema: {}, eagerImpl: impl, impl: async () => impl,
  }));
}

beforeEach(async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['library.selector', 'socket.replace']);
  setActiveEditTarget({ available: true } as EditTarget);
  socket = new Object3D();
  socket.userData.realvirtual = { AssetSocket: {}, LibrarySelector: {} };
  viewer = {
    loadGeneration: 1, documentOpenId: 1,
    registry: {
      getNodeByAddress: (id: string, occurrence: string) => id === 'socket' && occurrence === 'cell' ? socket : null,
      componentOn: () => undefined,
    },
    features: { ensure: vi.fn().mockResolvedValue(undefined) },
  } as unknown as RVViewer;
  ensureLibrarySelectorCommandsRegistered();
  await commandRegistry.preload(['librarySelector.open'], viewer);
});

afterEach(() => {
  cleanup();
  off.splice(0).reverse().forEach(dispose => dispose());
  setActiveEditTarget(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const open = () => commandRegistry.execute('librarySelector.open', { node }, { viewer, origin: 'mcp' });

function installFeature() {
  const features = new FeatureLoader(viewer);
  defineLibrarySelectorFeature(features);
  const uiRegistry = new UIPluginRegistry();
  const use = vi.fn((plugin: Parameters<UIPluginRegistry['register']>[0] & { onModelCleared?: () => void }) => {
    uiRegistry.register(plugin);
  });
  Object.assign(viewer, { features, uiRegistry, use, getPlugin: () => undefined });
  return use;
}

describe('library selector opener', () => {
  it('requires an addressed socket with a selector and gives every caller the same reason', async () => {
    expect(commandRegistry.get('librarySelector.open')).toMatchObject({
      argsSchema: { node: 'string' }, toolClass: 'edit', scope: 'none', readOnly: false, macro: false,
    });
    const enabled = (address = node) => commandRegistry.enabled('librarySelector.open', { node: address }, viewer);
    expect(enabled()).toBe(true);
    expect(enabled('socket')).toHaveProperty('reason');
    expect(enabled('other#socket')).toHaveProperty('reason');
    socket.userData.realvirtual = { LibrarySelector: {} };
    expect(enabled()).toHaveProperty('reason');
    socket.userData.realvirtual = { AssetSocket: {} };
    const refusal = { reason: 'This node has no library selector on an asset socket.' };
    expect(enabled()).toEqual(refusal);
    expect(await open()).toMatchObject({ ok: false, ...refusal });
    expect(librarySelectorDialogFor(viewer).getSnapshot().open).toBe(false);
  });

  it('rejects a viewer without a host after ensuring the feature and leaves the dialog closed', async () => {
    expect(await open()).toMatchObject({ ok: false, reason: 'The library selector dialog is not available in this view.' });
    expect(viewer.features.ensure).toHaveBeenCalledWith('library-selector', 'command:librarySelector.open');
    expect(librarySelectorDialogFor(viewer).getSnapshot()).toMatchObject({ open: false, node: null });
  });

  it('activates the feature on first open and displays the actual overlay host', async () => {
    installFeature();
    fake('librarySelector.options', { enabled: () => true, run: () => choices });
    const view = render(<RVViewerProvider value={viewer}><SlotRenderer slot="overlay" /></RVViewerProvider>);
    expect(viewer.uiRegistry.getSlotComponents('overlay')).toHaveLength(0);
    expect(await open()).toEqual({ ok: true, value: { opened: true, node } });
    expect(await screen.findByRole('dialog', { name: 'Choose from library' })).toBeTruthy();
    expect(await screen.findByText(option.name)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    view.unmount();
    expect(await open()).toMatchObject({ ok: false, reason: 'The library selector dialog is not available in this view.' });
  });

  it('checks both releases, socket content and document locks before opening', async () => {
    const enabled = () => commandRegistry.enabled('librarySelector.open', { node }, viewer);
    for (const gate of ['library.selector', 'socket.replace']) {
      vi.stubGlobal('__RV_RELEASED_GATES__', [gate]);
      expect(enabled()).toHaveProperty('reason');
      expect(await open()).toMatchObject({ ok: false });
    }
    vi.stubGlobal('__RV_RELEASED_GATES__', ['library.selector', 'socket.replace']);
    socket.userData.realvirtual.AssetReference = { assetId: 'old', embedded: true };
    expect(enabled()).toEqual({ reason: 'An embedded socket tool cannot be replaced' });
    socket.userData.realvirtual.AssetReference = { assetId: 'old', enabled: false };
    expect(enabled()).toEqual({ reason: 'Enable the socket before replacing its tool' });
    delete socket.userData.realvirtual.AssetReference;
    const lock = (kind: string) => setActiveEditTarget({ available: true, assetDocument: { lockOwner: { kind } } } as unknown as EditTarget);
    lock('replace');
    expect(enabled()).toEqual({ reason: 'The document is locked for editing' });
    lock('test-run');
    expect(enabled()).toBe(true);
    expect(viewer.features.ensure).not.toHaveBeenCalled();
  });

  it('opens via MCP, reads the offers and sends exactly one UI swap through the registry', async () => {
    off.push(librarySelectorDialogFor(viewer).mountHost());
    fake('librarySelector.options', { enabled: () => true, run: () => choices });
    const value = { assetId: option.id };
    fake('layout.socketReplace', { enabled: () => true, run: () => value });
    const execute = vi.spyOn(commandRegistry, 'execute');
    expect(await open()).toEqual({ ok: true, value: { opened: true, node } });
    const dialog = librarySelectorDialogFor(viewer);
    await waitFor(() => expect(dialog.getSnapshot()).toMatchObject({ open: true, node, options: choices, openedBy: 'mcp' }));
    expect(execute).toHaveBeenCalledWith('librarySelector.options', { node }, { viewer, origin: 'ui' });
    await Promise.all([dialog.choose(option), dialog.choose(option)]);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenCalledWith('layout.socketReplace', {
      socketAddress: node, catalogId: option.id, providerId: LIBRARY_SELECTOR_PROVIDER, sourceId: LIBRARY_SELECTOR_SOURCE_ID,
    }, { viewer, origin: 'ui' });
    expect(dialog.getSnapshot()).toMatchObject({ open: false, busy: false, lastSwap: { node, value } });
  });

  it('shows a refusal verbatim and keeps the dialog open until cancelled', async () => {
    fake('librarySelector.options', { enabled: () => true, run: () => choices });
    const run = vi.fn();
    fake('layout.socketReplace', { enabled: () => ({ reason: 'The project source is read-only' }), run });
    render(<LibrarySelectorDialogHost viewer={viewer} />);
    await open();
    expect(await screen.findByRole('dialog', { name: 'Choose from library' })).toBeTruthy();
    expect(screen.queryByText('Your points are kept')).toBeNull();
    fireEvent.click(await screen.findByText(option.name));
    expect((await screen.findByTestId('library-selector-refusal')).textContent).toBe('The project source is read-only');
    expect(run).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(librarySelectorDialogFor(viewer).getSnapshot()).toMatchObject({ open: false, lastSwap: null });
  });

  it('blocks Cancel and Escape until the pending swap finishes', async () => {
    fake('librarySelector.options', { enabled: () => true, run: () => choices });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    fake('layout.socketReplace', { enabled: () => true, run: () => pending });
    render(<LibrarySelectorDialogHost viewer={viewer} />);
    await open();
    fireEvent.click(await screen.findByText(option.name));
    const cancel = screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(true);
    fireEvent.click(cancel);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    const dialog = librarySelectorDialogFor(viewer);
    dialog.close();
    expect(dialog.getSnapshot()).toMatchObject({ open: true, busy: true });
    await act(async () => { finish(); await pending; });
    await waitFor(() => expect(dialog.getSnapshot().open).toBe(false));
  });

  it('invalidates a pending swap on model clear, even when the command later refuses', async () => {
    const use = installFeature();
    await viewer.features.ensure('library-selector', 'command:librarySelector.open');
    const dialog = librarySelectorDialogFor(viewer);
    off.push(dialog.mountHost());
    fake('librarySelector.options', { enabled: () => true, run: () => choices });
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_, fail) => { reject = fail; });
    const run = vi.fn(() => pending);
    fake('layout.socketReplace', { enabled: () => true, run });
    await open();
    await waitFor(() => expect(dialog.getSnapshot().options).toEqual(choices));
    const swap = dialog.choose(option);
    expect(dialog.getSnapshot().busy).toBe(true);
    use.mock.calls[0][0].onModelCleared!();
    const cleared = dialog.getSnapshot();
    expect(cleared).toMatchObject({ open: false, node: null, options: null, busy: false, session: null });
    reject(new Error('The document changed.'));
    await swap;
    await dialog.choose(option);
    expect(dialog.getSnapshot()).toBe(cleared);
    expect(run).toHaveBeenCalledOnce();
  });

  it.each(['loadGeneration', 'documentOpenId'])('rejects stale cards when %s changes without a clear event', async key => {
    fake('librarySelector.options', { enabled: () => true, run: () => choices });
    const run = vi.fn();
    fake('layout.socketReplace', { enabled: () => true, run });
    render(<LibrarySelectorDialogHost viewer={viewer} />);
    await open();
    const card = await screen.findByText(option.name);
    Object.assign(viewer, { [key]: 2 });
    fireEvent.click(card);
    expect((await screen.findByTestId('library-selector-refusal')).textContent).toContain('The document changed');
    expect(librarySelectorDialogFor(viewer).getSnapshot()).toMatchObject({ open: true, node: null, options: null });
    expect(run).not.toHaveBeenCalled();
  });

  it('ignores a late options reply from an earlier opening of the same socket', async () => {
    let first!: (value: typeof choices) => void, second!: (value: typeof choices) => void;
    const oldReply = new Promise<typeof choices>(resolve => { first = resolve; });
    const newReply = new Promise<typeof choices>(resolve => { second = resolve; });
    const run = vi.fn().mockReturnValueOnce(oldReply).mockReturnValueOnce(newReply);
    fake('librarySelector.options', { enabled: () => true, run });
    const dialog = librarySelectorDialogFor(viewer);
    off.push(dialog.mountHost());
    await open();
    dialog.close();
    await open();
    expect(run).toHaveBeenCalledTimes(2);
    second(choices);
    await waitFor(() => expect(dialog.getSnapshot().options).toEqual(choices));
    const accepted = dialog.getSnapshot();
    await act(async () => { first({ ...choices, options: [] }); await oldReply; });
    expect(dialog.getSnapshot()).toBe(accepted);
  });
});

it('offers Change robot… only for the nearest selector socket and passes its full address', async () => {
  const world = await robotHoverWorld('planner');
  off.push(world.h.dispose);
  const { viewer, robots } = world;
  const robot = robots[0].node;
  const socket = robot.parent!;
  const registry = viewer.registry!;
  const menu = hoverMenuFor(viewer);
  const ctx = { viewer, node: robot, contentNode: robot, nodeType: 'RobotIK' } as HoverMenuContext;
  const entry = () => {
    menu.changed();
    return menu.applicable(ctx).find(item => item.command.id === 'librarySelector.open');
  };
  setActiveEditTarget({ available: true } as EditTarget);
  expect(entry()).toBeUndefined();
  socket.userData.realvirtual = { ...socket.userData.realvirtual, AssetSocket: {} };
  expect(entry()).toBeUndefined();
  socket.userData.realvirtual.LibrarySelector = { Search: '6-axis' };
  const address = registry.getAddressForNode(socket);
  expect(address).toBeTruthy();
  expect(entry()?.label).toBe('Change robot…');
  expect(entry()?.command.args(ctx)).toEqual({ node: address });
  vi.stubGlobal('__RV_RELEASED_GATES__', ['library.selector']);
  expect(entry()).toBeUndefined();
  vi.stubGlobal('__RV_RELEASED_GATES__', ['library.selector', 'socket.replace']);
  socket.userData.realvirtual.AssetReference = { assetId: 'old', embedded: true };
  expect(entry()).toBeUndefined();
  socket.userData.realvirtual.AssetReference = { assetId: 'old', enabled: false };
  expect(entry()).toBeUndefined();
  delete socket.userData.realvirtual.AssetReference;
  expect(entry()?.label).toBe('Change robot…');
  setActiveEditTarget({ available: false } as EditTarget);
  expect(entry()).toBeUndefined();
}, 180_000);
