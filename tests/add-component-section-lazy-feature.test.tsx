// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Group } from 'three';
import { AddComponentSection } from '../src/core/hmi/rv-add-component-section';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { getDisplayName, getSchemaDefaults, registerComponent } from '../src/core/engine/rv-component-registry';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { registerDesFeature } from '../src/features/des.register';
import { defineMUDataFeature } from '../src/features/mu-data.register';

const TYPE = 'LazyMenuProbe';

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  setActiveEditTarget(null);
});

describe('Add Component pending feature menu (plan-2361 L1)', () => {
  it('offers a pending type once, blocks repeat clicks, and dispatches editor.addComponent only after activation', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const node = new Group();
    const viewer = {
      modes: { subscribe: () => () => {}, getSnapshot: () => 0 },
      registry: { getNode: () => node, getByPath: () => undefined },
    } as unknown as RVViewer;
    const features = new FeatureLoader(viewer);
    features.define({
      id: 'lazy-menu-probe', label: 'Lazy menu probe', origin: 'core', activation: [`component:${TYPE}`],
      authorableComponents: [TYPE],
      load: async () => {
        await gate;
        return { activate() {
          registerComponent({
            type: TYPE, schema: { Value: { type: 'number', default: 42 } },
            capabilities: { authorable: true }, create: (node) => ({ node, isOwner: true, init() {} }),
          });
        } };
      },
    });
    Object.assign(viewer, { features });
    const addComponent = vi.fn(() => TYPE);
    // commands-mcp 1+2 (plan-2554): the entry is a view of `editor.addComponent`; the command reads
    // the schema defaults itself (covered with the real command in editor-add-component-lazy-feature).
    const defaultsAtDispatch: unknown[] = [];
    const execute = vi.spyOn(commandRegistry, 'execute').mockImplementation(async () => {
      defaultsAtDispatch.push(getSchemaDefaults(TYPE));
      return { ok: true, value: undefined } as never;
    });
    setActiveEditTarget({ available: true, addComponent } as unknown as EditTarget);
    render(<AddComponentSection viewer={viewer} nodePath="Asset/Empty" />);
    fireEvent.click(screen.getByRole('button', { name: 'Add Component' }));
    const items = screen.getAllByRole('menuitem', { name: TYPE });
    expect(items).toHaveLength(1);
    expect(features.isActive('lazy-menu-probe')).toBe(false);
    fireEvent.click(items[0]);
    fireEvent.click(items[0]);
    expect(execute).not.toHaveBeenCalledWith('editor.addComponent', expect.anything(), expect.anything());
    expect((screen.getByRole('button', { name: 'Add Component' }) as HTMLButtonElement).disabled).toBe(true);
    release();
    await waitFor(() => expect(execute.mock.calls.filter(([id]) => id === 'editor.addComponent')).toEqual([[
      'editor.addComponent', { path: 'Asset/Empty', type: TYPE, propsJson: null }, { origin: 'ui', viewer },
    ]]));
    // Dispatched once, after activation: the type's schema defaults exist by then.
    expect(defaultsAtDispatch).toEqual([{ Value: 42 }]);
    expect(addComponent).not.toHaveBeenCalled();
    expect(features.isActive('lazy-menu-probe')).toBe(true);
    await waitFor(() => expect((screen.getByRole('button', { name: 'Add Component' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Add Component' }));
    expect(screen.getAllByRole('menuitem', { name: TYPE })).toHaveLength(1);
  });

  it('offers MUData, Station and Storage before activation but excludes DES attachments', () => {
    const viewer = {
      modes: { subscribe: () => () => {}, getSnapshot: () => 0 },
    } as unknown as RVViewer;
    const features = new FeatureLoader(viewer);
    Object.assign(viewer, { features });
    defineMUDataFeature(features);
    registerDesFeature(viewer);
    setActiveEditTarget({ available: true, addComponent: vi.fn() } as unknown as EditTarget);
    render(<AddComponentSection viewer={viewer} nodePath="Asset/Empty" />);
    fireEvent.click(screen.getByRole('button', { name: 'Add Component' }));
    expect(screen.getByRole('menuitem', { name: getDisplayName('MUData') })).toBeTruthy();
    for (const type of ['Station', 'Storage']) {
      expect(screen.getAllByRole('menuitem', { name: getDisplayName(type) })).toHaveLength(1);
    }
    for (const type of ['Processing', 'Downtime']) {
      expect(screen.queryByRole('menuitem', { name: getDisplayName(type) })).toBeNull();
    }
    expect(features.isActive('mu-data')).toBe(false);
    expect(features.isActive('des')).toBe(false);
  });

  it.each(['deleted', 'replaced'] as const)('abandons a click when the target is %s during activation', async (change) => {
    let node: Group | undefined = new Group();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const viewer = {
      modes: { subscribe: () => () => {}, getSnapshot: () => 0 },
      registry: { getNode: () => node, getByPath: () => undefined },
    } as unknown as RVViewer;
    const features = new FeatureLoader(viewer);
    Object.assign(viewer, { features });
    defineMUDataFeature(features);
    vi.spyOn(features, 'ensureForComponentTypes').mockImplementation(async () => {
      await gate;
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const addComponent = vi.fn();
    setActiveEditTarget({ available: true, addComponent } as unknown as EditTarget);
    render(<AddComponentSection viewer={viewer} nodePath="Asset/Empty" />);
    fireEvent.click(screen.getByRole('button', { name: 'Add Component' }));
    fireEvent.click(screen.getByRole('menuitem', { name: getDisplayName('MUData') }));
    node = change === 'replaced' ? new Group() : undefined;
    release();
    await waitFor(() => expect(warning).toHaveBeenCalledWith(
      '[AddComponent] Target node changed while the component feature was loading', 'Asset/Empty',
    ));
    expect(addComponent).not.toHaveBeenCalled();
  });

  it('memoizes candidates across search renders and refreshes on feature changes', () => {
    const viewer = {
      modes: { subscribe: () => () => {}, getSnapshot: () => 0 },
    } as unknown as RVViewer;
    const features = new FeatureLoader(viewer);
    Object.assign(viewer, { features });
    setActiveEditTarget({ available: true, addComponent: vi.fn() } as unknown as EditTarget);
    const pendingTypes = vi.spyOn(features, 'pendingAuthorableComponentTypes');
    render(<AddComponentSection viewer={viewer} nodePath="Asset/Empty" />);
    fireEvent.click(screen.getByRole('button', { name: 'Add Component' }));
    pendingTypes.mockClear();
    fireEvent.change(screen.getByPlaceholderText('Search components…'), { target: { value: 'MenuRefreshProbe' } });
    expect(pendingTypes).not.toHaveBeenCalled();
    act(() => features.define({
      id: 'menu-refresh-probe', label: 'Menu refresh probe', origin: 'core',
      activation: ['component:MenuRefreshProbe'], authorableComponents: ['MenuRefreshProbe'],
      load: async () => ({ activate() {} }),
    }));
    expect(screen.getByRole('menuitem', { name: 'MenuRefreshProbe' })).toBeTruthy();
    expect(pendingTypes).toHaveBeenCalled();
  });

  it('builds no candidates while component authoring is unavailable', () => {
    const viewer = {
      modes: { subscribe: () => () => {}, getSnapshot: () => 0 },
    } as unknown as RVViewer;
    const features = new FeatureLoader(viewer);
    Object.assign(viewer, { features });
    const pendingTypes = vi.spyOn(features, 'pendingAuthorableComponentTypes');
    setActiveEditTarget(null);
    render(<AddComponentSection viewer={viewer} nodePath="Asset/Empty" />);
    expect(pendingTypes).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Add Component' })).toBeNull();
  });
});
