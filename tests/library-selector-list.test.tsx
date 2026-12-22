// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Object3D } from 'three';
import { PartSelectionList } from '../src/core/hmi/PartSelectionList';
import { LibrarySelectorCollectionEditor, LibrarySelectorSearchEditor, LibrarySelectorSourceEditor } from '../src/core/hmi/rv-library-selector-field-renderer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { registerLibrarySourceProvider, type LibrarySource } from '../src/core/library/library-source-registry';
import { LIBRARY_SELECTOR_SOURCE, LIBRARY_SELECTOR_SOURCE_ID, LIBRARY_SELECTOR_PROVIDER, librarySelectorOptions } from '../src/core/library/library-selector-source';
import { nodeRegistryDouble } from './fixtures/node-registry-double';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { FieldRendererProps } from '../src/core/hmi/rv-field-renderer-registry';

vi.mock('../src/core/library/library-selector-source', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/library/library-selector-source')>();
  return { ...actual, librarySelectorOptions: vi.fn(actual.librarySelectorOptions) };
});
vi.mock('../src/core/library/hosted-library-index', () => ({ listHostedLibraryCandidates: async () => [] }));
let off: (() => void) | undefined;
const config = { Source: LIBRARY_SELECTOR_SOURCE, Collection: '', Search: '' };
beforeEach(() => {
  const entries = [{ id: 'a', name: 'UR10e', category: 'robot' as const, collections: ['Robots'], tags: ['cobot'], thumbnailUrl: 'https://example.test/a.webp' },
    { id: 'b', name: 'Gripper', category: 'custom' as const, collections: ['Tools'], tags: ['vacuum'] }];
  // LibraryProjectsProvider keeps source identity stable between changes.
  const source: LibrarySource = {
    id: LIBRARY_SELECTOR_SOURCE_ID, label: 'Online', kind: 'project', loaded: true, writable: false, listEntries: () => entries,
    getEntry: id => entries.find(e => e.id === id) ?? null, resolveAsset: async () => ({ url: '' }),
  };
  off = registerLibrarySourceProvider({ id: LIBRARY_SELECTOR_PROVIDER, subscribe: () => () => {}, listSources: () => [source] });
});
afterEach(() => { cleanup(); off?.(); vi.restoreAllMocks(); });
function props(onEdit: FieldRendererProps['onEdit'] = vi.fn()): FieldRendererProps {
  const node = new Object3D(); node.name = 'Mount'; setNodeId(node, 'nid-selector');
  node.userData.realvirtual.LibrarySelector = config; node.userData.realvirtual.AssetSocket = {};
  node.userData.realvirtual.AssetReference = { assetId: 'a', providerId: LIBRARY_SELECTOR_PROVIDER, sourceId: LIBRARY_SELECTOR_SOURCE_ID };
  return { componentType: 'LibrarySelector', fieldName: 'Search', nodePath: 'Mount', data: config, value: '', signalStore: null,
    viewer: { registry: nodeRegistryDouble({ nodes: { Mount: node } }), on: () => () => {} } as unknown as FieldRendererProps['viewer'], onEdit };
}

describe('LibrarySelector inspector and shared part list', () => {
  it.each([undefined, null, ''])('uses the same standard editors for unset/null/empty values (%s)', async value => {
    const p = props();
    render(<><LibrarySelectorSourceEditor {...p} value={value} /><LibrarySelectorCollectionEditor {...p} value={value} />
      <LibrarySelectorSearchEditor {...p} value={value} /></>);
    expect(screen.getByRole('combobox', { name: 'Source' })).toHaveValue(value === '' ? '' : LIBRARY_SELECTOR_SOURCE);
    expect(screen.getByRole('textbox', { name: 'Search' })).toHaveValue('');
    expect(screen.getByRole('combobox', { name: 'Collection' })).toHaveValue('');
    await screen.findByRole('option', { name: 'UR10e' });
    expect(p.onEdit).not.toHaveBeenCalled();
  });
  it('filters collection/tags, shows thumbnails, and follows the socket after external edits', async () => {
    const p = props();
    const view = render(<LibrarySelectorSearchEditor {...p} data={{ ...config, Collection: 'Robots', Search: 'COBOT' }} />);
    expect(await screen.findByRole('option', { name: 'UR10e' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('option', { name: 'Gripper' })).toBeNull();
    expect(view.container.querySelector('img')?.src).toBe('https://example.test/a.webp');
    p.viewer!.registry!.getNode('Mount')!.userData.realvirtual.AssetReference = {
      assetId: 'b', providerId: LIBRARY_SELECTOR_PROVIDER, sourceId: LIBRARY_SELECTOR_SOURCE_ID,
    };
    view.rerender(<LibrarySelectorSearchEditor {...p} data={{ ...config }} />);
    await waitFor(() => expect(screen.getByRole('option', { name: 'Gripper' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByRole('option', { name: 'UR10e' })).toHaveAttribute('aria-selected', 'false');
  });
  it('keeps a stored collection outside the current candidates visible without rewriting it', async () => {
    const p = props();
    render(<LibrarySelectorCollectionEditor {...p} value="Unavailable collection" />);
    expect(screen.getByRole('combobox', { name: 'Collection' })).toHaveValue('Unavailable collection');
    expect(p.onEdit).not.toHaveBeenCalled();
  });
  it('dispatches exactly one qualified socket command on click and displays command refusal', async () => {
    const p = props(); const edit = p.onEdit as ReturnType<typeof vi.fn>;
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: false, kind: 'disabled', reason: 'Read-only document' });
    render(<LibrarySelectorSearchEditor {...p} />);
    fireEvent.click(await screen.findByRole('option', { name: 'Gripper' }));
    await screen.findByRole('alert');
    expect(execute).toHaveBeenCalledExactlyOnceWith('layout.socketReplace', { socketAddress: '#nid-selector', catalogId: 'b',
      providerId: LIBRARY_SELECTOR_PROVIDER, sourceId: LIBRARY_SELECTOR_SOURCE_ID }, { origin: 'ui', viewer: p.viewer });
    expect(edit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Read-only document');
    expect(screen.getByRole('option', { name: 'Gripper' })).not.toHaveAttribute('aria-disabled');
  });
  it('keeps superseded options loading', async () => {
    vi.mocked(librarySelectorOptions).mockResolvedValueOnce({ state: 'superseded', collections: [], options: [] });
    render(<LibrarySelectorSearchEditor {...props()} />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Loading parts'));
    expect(screen.queryByText(/Online library unavailable/)).toBeNull();
  });
  it('shares a catalog request between Collection and Search', async () => {
    const p = props(); vi.mocked(librarySelectorOptions).mockClear();
    render(<><LibrarySelectorCollectionEditor {...p} /><LibrarySelectorSearchEditor {...p} /></>);
    await screen.findByRole('option', { name: 'UR10e' });
    expect(librarySelectorOptions).toHaveBeenCalledTimes(1);
  });
  it('keeps focus and refuses a second Enter while replacement is pending', async () => {
    const p = props();
    let finish!: () => void;
    const execute = vi.spyOn(commandRegistry, 'execute').mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, value: undefined });
    }));
    render(<LibrarySelectorSearchEditor {...p} />);
    const option = await screen.findByRole('option', { name: 'Gripper' });
    option.focus();
    const { userEvent } = await import('@vitest/browser/context');
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement).toBe(option);
    expect(option).toHaveAttribute('aria-disabled', 'true');
    expect(option).not.toHaveAttribute('disabled');
    await userEvent.keyboard('{Enter}');
    expect(execute).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    expect(option).not.toHaveAttribute('aria-disabled');
  });
  it('accepts a typed collection outside the suggestion list', () => {
    const p = props(); render(<LibrarySelectorCollectionEditor {...p} />);
    const input = screen.getByRole('combobox', { name: 'Collection' });
    expect(input).toHaveAttribute('placeholder', 'All collections');
    fireEvent.change(input, { target: { value: 'Offline collection' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(p.onEdit).toHaveBeenCalledExactlyOnceWith('Offline collection');
  });
  it('refreshes socket selection on a scene history event without changing the authored filters', async () => {
    const p = props();
    const listeners = new Map<string, (value: unknown) => void>();
    vi.spyOn(p.viewer!, 'on').mockImplementation(((event: string, callback: (value: unknown) => void) => {
      listeners.set(event, callback); return () => { listeners.delete(event); };
    }) as never);
    render(<LibrarySelectorSearchEditor {...p} />);
    expect(await screen.findByRole('option', { name: 'UR10e' })).toHaveAttribute('aria-selected', 'true');
    delete p.viewer!.registry!.getNode('Mount')!.userData.realvirtual.AssetReference;
    vi.mocked(librarySelectorOptions).mockClear();
    act(() => {
      listeners.get('component-field-changed')?.({ componentType: 'AssetReference' });
      listeners.get('layout-content-added')?.({});
      listeners.get('layout-content-added')?.({});
    });
    await waitFor(() => expect(screen.getByRole('option', { name: 'UR10e' })).toHaveAttribute('aria-selected', 'false'));
    expect(p.onEdit).not.toHaveBeenCalled();
    expect(librarySelectorOptions).toHaveBeenCalledTimes(1);
  });
  it('has keyboard focus navigation and native Enter/Space activation through the same list action', async () => {
    const choose = vi.fn();
    render(<PartSelectionList items={['A', 'B', 'C'].map(id => ({ id, name: id, selected: id === 'B' }))}
      onChoose={choose} ariaLabel="Parts" />);
    const a = screen.getByRole('option', { name: 'A' }), c = screen.getByRole('option', { name: 'C' });
    a.focus(); fireEvent.keyDown(a, { key: 'End' }); expect(document.activeElement).toBe(c);
    fireEvent.keyDown(c, { key: 'Home' }); expect(document.activeElement).toBe(a);
    fireEvent.keyDown(a, { key: 'ArrowDown' }); expect(document.activeElement).toBe(screen.getByRole('option', { name: 'B' }));
    // Native button activation is exercised with a real browser keyboard, rather than synthetic key events.
    const { userEvent } = await import('@vitest/browser/context');
    await userEvent.keyboard('{Enter}'); await userEvent.keyboard(' ');
    expect(choose.mock.calls).toEqual([['B'], ['B']]);
    expect(screen.getByRole('option', { name: 'B' })).toHaveAttribute('aria-selected', 'true');
  });
  it('read-only rows refuse mouse and keyboard selection and keep Source/Collection/Search disabled', async () => {
    const p = props(); p.onEdit = undefined;
    const execute = vi.spyOn(commandRegistry, 'execute');
    render(<><LibrarySelectorSourceEditor {...p} value={config.Source} /><LibrarySelectorCollectionEditor {...p} />
      <LibrarySelectorSearchEditor {...p} /></>);
    const option = await screen.findByRole('option', { name: 'Gripper' });
    fireEvent.click(option); fireEvent.keyDown(option, { key: 'Enter' }); fireEvent.keyUp(option, { key: ' ' });
    expect(option).toBeDisabled(); expect(execute).not.toHaveBeenCalled();
    expect(screen.getByRole('combobox', { name: 'Source' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Search' })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Collection' })).toBeDisabled();
  });
  it('validates Source and commits authored filters through their row callback', async () => {
    const p = props();
    render(<LibrarySelectorSourceEditor {...p} value={config.Source} />);
    const input = screen.getByRole('combobox', { name: 'Source' });
    fireEvent.change(input, { target: { value: 'http://invalid.test/project.json' } }); fireEvent.blur(input);
    expect(p.onEdit).not.toHaveBeenCalled(); expect(screen.getByRole('alert')).toHaveTextContent('HTTPS');
    fireEvent.change(input, { target: { value: 'https://other.test/project.json' } }); fireEvent.keyDown(input, { key: 'Enter' });
    expect(p.onEdit).toHaveBeenCalledExactlyOnceWith('https://other.test/project.json');
  });
});
