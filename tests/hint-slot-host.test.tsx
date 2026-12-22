// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SlotRenderer } from '../src/core/hmi/HMIShell';
import { _resetStore, activateContext } from '../src/core/hmi/ui-context-store';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';

afterEach(() => { cleanup(); _resetStore(); });

describe('Hint slot order, visibility, keys and release', () => {
  it.each([false, true])('preserves state and mounts when a front entry registers and unregisters (hidden: %s)', async (hidden) => {
    const registry = new UIPluginRegistry();
    const viewer = {
      uiRegistry: registry,
      leftPanelManager: new LeftPanelManager(),
      getPlugin: () => undefined,
    } as unknown as RVViewer;
    let mounts = 0;
    function Counter() {
      const [count, setCount] = useState(0);
      useEffect(() => { mounts++; }, []);
      return <button onClick={() => setCount(value => value + 1)}>Count: {count}</button>;
    }
    function FrontEntry() { return <button>Front entry</button>; }

    registry.register({ id: 'persistent', slots: [{ slot: 'hint', component: Counter, order: 100 }] });
    if (hidden) activateContext('hide-front');
    render(<RVViewerProvider value={viewer}><SlotRenderer slot="hint" /></RVViewerProvider>);
    // Join the lazy host import started by render before findByRole starts its DOM timeout.
    await act(async () => { await vi.dynamicImportSettled(); });

    const counter = await screen.findByRole('button', { name: 'Count: 0' });
    fireEvent.click(counter);
    expect(screen.getByRole('button', { name: 'Count: 1' })).toBe(counter);
    expect(mounts).toBe(1);

    act(() => registry.register({
      id: 'front',
      slots: [{
        slot: 'hint', component: FrontEntry, order: 1,
        visibilityId: 'stable-keys-front', visibilityRule: { hiddenIn: ['hide-front'] },
      }],
    }));
    expect(registry.getSlotComponents('hint').map(entry => entry.pluginId)).toEqual(['front', 'persistent']);
    expect(screen.queryByRole('button', { name: 'Front entry' }) !== null).toBe(!hidden);
    expect(screen.getByRole('button', { name: 'Count: 1' })).toBe(counter);
    expect(mounts).toBe(1);

    act(() => registry.unregister('front'));
    expect(screen.queryByRole('button', { name: 'Front entry' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Count: 1' })).toBe(counter);
    expect(mounts).toBe(1);
  });
});
