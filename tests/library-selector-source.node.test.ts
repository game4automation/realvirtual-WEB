// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { LIBRARY_SELECTOR_SOURCE, LIBRARY_SELECTOR_SOURCE_ID, LIBRARY_SELECTOR_PROVIDER, librarySelectorOptions,
  librarySelectorConfig, librarySelectorSourceRefusal } from '../src/core/library/library-selector-source';
import { registerLibrarySourceProvider, type LibrarySource } from '../src/core/library/library-source-registry';
import { RVLibrarySelector } from '../src/core/engine/rv-library-selector';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { CommandRegistry, type CommandContext } from '../src/core/hmi/rv-command-registry';
import { ensureLibrarySelectorCommandsRegistered } from '../src/core/hmi/library-selector-command-descriptors';
import { librarySelectorOptionsCommand } from '../src/core/hmi/library-selector-options-command';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineLibrarySelectorFeature } from '../src/features/library-selector.register';
import { nodeRegistryDouble } from './fixtures/node-registry-double';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import type { RVViewer } from '../src/core/rv-viewer';

const config = { Source: LIBRARY_SELECTOR_SOURCE, Collection: '', Search: '' };
const offs: Array<() => void> = [];
beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['socket.replace', 'library.selector']); });
afterEach(() => { offs.splice(0).forEach(off => off()); vi.unstubAllGlobals(); resetProblemsForTests(); });
function node() {
  const n = new Object3D(); n.name = 'Mount'; setNodeId(n, 'nid-selector');
  n.userData.realvirtual.LibrarySelector = {};
  n.userData.realvirtual.AssetSocket = { Accepts: ['robotmount'] };
  return n;
}
function source(): LibrarySource {
  const entries = [
    { id: 'a', name: 'UR10e', category: 'robot' as const, tags: ['cobot'], collections: ['Robots'], thumbnailUrl: 'https://example.test/a.webp' },
    { id: 'b', name: 'Gripper', category: 'custom' as const, tags: ['vacuum'], collections: ['Tools'] },
  ];
  const s: LibrarySource = { id: LIBRARY_SELECTOR_SOURCE_ID, label: 'Online', hint: LIBRARY_SELECTOR_SOURCE,
    kind: 'project', writable: false, loaded: true, listEntries: () => entries, getEntry: id => entries.find(e => e.id === id) ?? null,
    resolveAsset: vi.fn(async () => ({ url: 'https://example.test/a.glb' })) };
  offs.push(registerLibrarySourceProvider({ id: LIBRARY_SELECTOR_PROVIDER, listSources: () => [s], subscribe: () => () => {} }));
  return s;
}

describe('LibrarySelector source and lifecycle', () => {
  it('declares component/command activation lazily only when its release gate is on', () => {
    const features = new FeatureLoader(null); defineLibrarySelectorFeature(features);
    expect(features.statuses()).toMatchObject([{ id: 'library-selector', state: 'declared', origin: 'core',
      activation: ['component:LibrarySelector', 'command:librarySelector.options', 'command:librarySelector.open'] }]);
    expect([...features.pendingAuthorableComponentTypes()]).toContain('LibrarySelector');
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const withheld = new FeatureLoader(null); defineLibrarySelectorFeature(withheld);
    expect(withheld.isDeclared('library-selector')).toBe(false);
  });
  it('uses schema defaults, filters name/tags/collection, and derives qualified selection from the socket', async () => {
    source(); const n = node();
    expect(librarySelectorConfig(n)).toEqual(config);
    n.userData.realvirtual.AssetReference = { assetId: 'a', providerId: LIBRARY_SELECTOR_PROVIDER, sourceId: LIBRARY_SELECTOR_SOURCE_ID };
    expect(await librarySelectorOptions(n, { ...config, Collection: 'Robots', Search: 'COBOT' })).toEqual({ state: 'ready',
      collections: ['Robots', 'Tools'], options: [{ id: 'a', name: 'UR10e', selected: true, thumbnailUrl: 'https://example.test/a.webp' }] });
    n.userData.realvirtual.AssetReference.sourceId = 'another-project';
    expect((await librarySelectorOptions(n, config)).options.every(option => !option.selected)).toBe(true);
    expect((await librarySelectorOptions(n, { ...config, Search: 'grip' })).options.map(option => option.id)).toEqual(['b']);
  });
  it('demands only the supported, offered source; unsupported, hidden and offline sources never attach a library', async () => {
    const s = source(); const demand = vi.fn(); s.ensureLoaded = demand;
    const n = node();
    for (const Source of ['https://other.test/project.json', '', 'builtin']) {
      expect((await librarySelectorOptions(n, { ...config, Source })).state).toBe('unsupported');
    }
    expect(demand).not.toHaveBeenCalled();
    s.hidden = true;
    expect((await librarySelectorOptions(n, config)).state).toBe('unavailable');
    expect(demand).not.toHaveBeenCalled();
    s.hidden = false;
    await librarySelectorOptions(n, config);
    expect(demand).toHaveBeenCalledWith('browse');
    s.loaded = false; s.error = 'offline';
    expect((await librarySelectorOptions(n, config)).state).toBe('unavailable');
  });
  it('reports addressed no-socket/unsupported Problems and retires them on repair and disposal', () => {
    const n = node(); delete n.userData.realvirtual.AssetSocket;
    const registry = nodeRegistryDouble({ nodes: { Mount: n } });
    const selector = new RVLibrarySelector(n); selector.Source = 'https://other.test/project.json';
    selector.init({ registry } as unknown as ComponentContext);
    expect(getProblems().map(p => p.code).sort()).toEqual(['library-selector-no-socket', 'library-selector-source-unsupported']);
    n.userData.realvirtual.AssetSocket = {}; selector.Source = LIBRARY_SELECTOR_SOURCE; selector.reapplyConfig();
    expect(getProblems()).toEqual([]);
    selector.Source = 'builtin'; selector.reapplyConfig(); expect(getProblems()).toHaveLength(1);
    selector.dispose(); expect(getProblems()).toEqual([]);
  });
  it('validates HTTPS manifest input without silently changing the stored value', () => {
    expect(librarySelectorSourceRefusal(LIBRARY_SELECTOR_SOURCE)).toBeNull();
    expect(librarySelectorSourceRefusal('https://other.test/project.json')).toBeNull();
    for (const url of ['http://example.test/project.json', 'https://example.test/', 'https://example.test/project.json?q=1', 'bad']) {
      expect(librarySelectorSourceRefusal(url)).toBeTruthy();
    }
  });
  it('drops a source request superseded by a project or model change', async () => {
    const s = source(); let epoch = 0; s.demandEpoch = () => epoch;
    const result = librarySelectorOptions(node(), config);
    epoch++;
    expect(await result).toEqual({ state: 'superseded', collections: [], options: [] });
  });
  it('refuses a superseded command result as stale', async () => {
    const s = source(); let epoch = 0; s.demandEpoch = () => epoch;
    const n = node();
    const ctx = { viewer: { registry: nodeRegistryDouble({ nodes: { Mount: n } }),
      features: { ensure: async () => {} } } } as unknown as CommandContext;
    const pending = librarySelectorOptionsCommand.run(ctx, { node: 'Mount' });
    // Let feature activation finish and the catalog request capture its epoch.
    await Promise.resolve(); epoch++;
    await expect(pending).rejects.toMatchObject({ kind: 'stale' });
  });
  it('accepts exact input paths and addresses while refusing a suffix or malformed node argument', () => {
    const n = node(); const registry = nodeRegistryDouble({ nodes: { 'Cell/Mount': n } });
    const ctx = { viewer: { registry } } as unknown as CommandContext;
    expect(librarySelectorOptionsCommand.enabled(ctx, { node: 'Cell/Mount' })).toBe(true);
    expect(librarySelectorOptionsCommand.enabled(ctx, { node: '#nid-selector' })).toBe(true);
    expect(librarySelectorOptionsCommand.enabled(ctx, { node: 'Mount' })).toEqual({ reason: 'node must name a LibrarySelector' });
    expect(librarySelectorOptionsCommand.enabled(ctx, { node: 42 as unknown as string })).toEqual({ reason: 'node must name a LibrarySelector' });
  });
  it('reads through a descriptor without any planner, and withholds both commands at the release gate', async () => {
    source(); const n = node(); const registry = nodeRegistryDouble({ nodes: { Mount: n } });
    const viewer = { registry, getPlugin: vi.fn(() => { throw new Error('No planner needed'); }) } as unknown as RVViewer;
    // Match RVViewer: activation receives the viewer that owns the loader.
    const features = new FeatureLoader(viewer); defineLibrarySelectorFeature(features);
    Object.assign(viewer, { features });
    const ctx = { viewer } as CommandContext;
    expect(librarySelectorOptionsCommand.enabled(ctx, { node: 'Mount' })).toBe(true);
    expect(await librarySelectorOptionsCommand.run(ctx, { node: 'Mount' })).toMatchObject({ state: 'ready', options: [{ id: 'a' }, { id: 'b' }] });
    expect(viewer.getPlugin).not.toHaveBeenCalled();
    const commands = new CommandRegistry(); ensureLibrarySelectorCommandsRegistered(commands); ensureLibrarySelectorCommandsRegistered(commands);
    // plan-2807: the same registration also declares the gated layout.setDefaultTcp (robot.namedTcps).
    // plan-2824 D33: the opener of the selector dialog belongs to the same family.
    expect(commands.list().map(d => d.id).sort()).toEqual(['layout.setDefaultTcp', 'layout.socketReplace', 'librarySelector.open', 'librarySelector.options']);
    expect(commands.get('librarySelector.options')).toMatchObject({ readOnly: true, toolClass: 'read', macro: false });
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const withheld = new FeatureLoader(null); defineLibrarySelectorFeature(withheld);
    expect(withheld.statuses()).toEqual([]);
    const args: Record<string, Record<string, unknown>> = { 'librarySelector.options': { node: 'Mount' }, 'layout.setDefaultTcp': { path: 'Mount', value: true } };
    for (const id of ['layout.setDefaultTcp', 'layout.socketReplace', 'librarySelector.options']) {
      expect(await commands.execute(id, args[id] ?? {}, { viewer, origin: 'mcp' }))
        .toMatchObject({ ok: false, kind: 'unavailable', reason: 'development' });
    }
  });
});
