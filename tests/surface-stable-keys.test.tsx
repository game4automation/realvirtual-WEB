// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useState } from 'react';
import { Object3D } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { KpiBar } from '../src/core/hmi/KpiBar';
import { InspectorExtensionSections, registerInspectorSection } from '../src/core/hmi/rv-inspector-section-registry';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { RVViewerProvider } from '../src/hooks/use-viewer';

vi.mock('../src/hooks/use-mobile-layout', () => ({
  useMobileLayout: () => false,
  isMobileDevice: () => false,
}));
vi.mock('../src/hooks/use-viewport-insets', () => ({
  useViewportInsets: () => ({ top: 0, left: 0, right: 0 }),
}));

const releases: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const off of releases.splice(0).reverse()) off();
});

function counterFixture() {
  let mounts = 0;
  function Counter() {
    const [count, setCount] = useState(0);
    useEffect(() => { mounts++; }, []);
    return <button onClick={() => setCount(value => value + 1)}>Count: {count}</button>;
  }
  return { Counter, mounts: () => mounts };
}

function FrontEntry() { return <button>Front entry</button>; }

describe('Surface stable entry keys', () => {
  it('preserves KPI state and mounts when a front entry registers and unregisters', () => {
    const registry = new UIPluginRegistry();
    const viewer = { uiRegistry: registry } as RVViewer;
    const { Counter, mounts } = counterFixture();
    registry.register({ id: 'persistent', slots: [{ slot: 'kpi-bar', component: Counter, order: 100 }] });
    render(<RVViewerProvider value={viewer}><KpiBar /></RVViewerProvider>);

    const counter = screen.getByRole('button', { name: 'Count: 0' });
    fireEvent.click(counter);
    expect(screen.getByRole('button', { name: 'Count: 1' })).toBe(counter);
    expect(mounts()).toBe(1);

    act(() => registry.register({ id: 'front', slots: [{ slot: 'kpi-bar', component: FrontEntry, order: 1 }] }));
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Front entry', 'Count: 1']);
    expect(screen.getByRole('button', { name: 'Count: 1' })).toBe(counter);
    expect(mounts()).toBe(1);

    act(() => registry.unregister('front'));
    expect(screen.queryByRole('button', { name: 'Front entry' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Count: 1' })).toBe(counter);
    expect(mounts()).toBe(1);
  });

  it('preserves inspector section state and mounts when an earlier section unregisters', () => {
    const viewer = {} as RVViewer;
    const node = new Object3D();
    const { Counter, mounts } = counterFixture();
    const removeFront = registerInspectorSection(viewer, FrontEntry);
    releases.push(removeFront, registerInspectorSection(viewer, Counter));
    render(<InspectorExtensionSections viewer={viewer} node={node} />);

    const counter = screen.getByRole('button', { name: 'Count: 0' });
    fireEvent.click(counter);
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Front entry', 'Count: 1']);
    expect(screen.getByRole('button', { name: 'Count: 1' })).toBe(counter);
    expect(mounts()).toBe(1);

    act(() => removeFront());
    expect(screen.queryByRole('button', { name: 'Front entry' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Count: 1' })).toBe(counter);
    expect(mounts()).toBe(1);
  });
});
