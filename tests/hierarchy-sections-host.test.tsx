// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { lazy, type ComponentType, type ReactNode } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { HierarchyBrowser } from '../src/core/hmi/rv-hierarchy-browser';
import { HierarchySectionsHost } from '../src/core/hmi/HierarchySectionsHost';
import { LazyPanelBoundary } from '../src/core/hmi/LazyPanelBoundary';
import {
  registerHierarchySection, unregisterHierarchySections, type HierarchySectionProps,
} from '../src/core/hmi/hierarchy-sections';

// Keep the real panel and both virtualizers. Only the surrounding window and
// editor context need substitutes for a hierarchy with an empty scene.
vi.mock('../src/core/hmi/LeftPanel', () => ({
  LeftPanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('../src/hooks/use-editor-plugin', () => ({
  useEditorPluginInstance: () => ({}),
  useEditorPlugin: () => ({ state: { structureVersion: 0, overlay: null, panelWidth: 320 } }),
  // Reached through LazyPanelBoundary → diagnostics collector (TopBar/ActivityBar consumers).
  useEditorState: <T,>(selector: (state: Record<string, unknown>) => T): T =>
    selector({ panelOpen: true, settingsOpen: false, selectedNodePath: null, structureVersion: 0 }),
}));
vi.mock('../src/hooks/use-selection', () => ({
  useSelection: () => ({ nodes: [], selectedPaths: [] }),
}));

function makeViewer() {
  return {
    scene: new Scene(),
    currentModelRoot: null,
    modes: { activeMode: 'hmi', subscribe: () => () => {}, getSnapshot: () => 0 },
    on: () => () => {},
    getPlugin: () => undefined,
    highlighter: { clear() {} },
  } as unknown as RVViewer;
}

afterEach(cleanup);

describe('Hierarchy sections (plan-2741 P1)', () => {
  it('renders no wrapper, divider or spacing without registrations', () => {
    const { container } = render(<HierarchySectionsHost viewer={makeViewer()} />);
    expect(container.innerHTML).toBe('');
  });

  it('loads below the tree and leaves the same tree in place after release', async () => {
    const viewer = makeViewer();
    let finish!: (body: ComponentType<HierarchySectionProps>) => void;
    const pending = new Promise<ComponentType<HierarchySectionProps>>((resolve) => { finish = resolve; });
    const load = vi.fn(() => pending);
    const release = registerHierarchySection(viewer, { id: 'one', title: 'Loading one', load }, 'test');
    expect(load).not.toHaveBeenCalled();
    render(<HierarchyBrowser viewer={viewer} />);
    const tree = screen.getByRole('tree', { name: 'Scene hierarchy' });
    const placeholder = await screen.findByText('Loading one');
    expect(tree.nextElementSibling?.contains(placeholder)).toBe(true);
    const original = tree.innerHTML;
    await act(async () => {
      finish(({ viewer: current, sectionId }) => <span>{current === viewer && sectionId}</span>);
    });
    expect(tree.nextElementSibling?.contains(await screen.findByText('one'))).toBe(true);
    expect(screen.queryByText('Loading one')).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
    act(() => release());
    expect(tree.nextElementSibling).toBeNull();
    expect(screen.getByRole('tree')).toBe(tree);
    expect(tree.innerHTML).toBe(original);
  });

  it('logs a rejected host import and keeps the tree without an error notice', async () => {
    // Mirror HierarchyBrowser with a fresh lazy host because React caches the
    // real host after its first load, making a late browser mock unreliable.
    const failure = new Error('Host unavailable');
    const RejectedHost = lazy(() => Promise.reject(failure));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(
        <>
          <div role="tree" aria-label="Scene hierarchy" />
          <LazyPanelBoundary label="Hierarchy sections" visible={false}>
            <RejectedHost />
          </LazyPanelBoundary>
        </>,
      );
      const tree = screen.getByRole('tree', { name: 'Scene hierarchy' });
      await waitFor(() => {
        const call = log.mock.calls.find(([message]) =>
          message === "[LazyPanelBoundary] 'Hierarchy sections' failed to load:");
        expect(call?.[1]).toBe(failure);
      });
      expect(screen.getByRole('tree', { name: 'Scene hierarchy' })).toBe(tree);
      expect(screen.queryByTestId('lazy-panel-error')).toBeNull();
    } finally {
      log.mockRestore();
    }
  });

  it('shows a notice for a rejected section load and renders its sibling', async () => {
    const viewer = makeViewer();
    registerHierarchySection(viewer, {
      id: 'broken', title: 'Broken section', load: async () => { throw new Error('Section unavailable'); },
    }, 'test');
    registerHierarchySection(viewer, {
      id: 'other', title: 'Other section', load: async () => () => <span>Sibling content</span>,
    }, 'test');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<HierarchySectionsHost viewer={viewer} />);
      const notice = await screen.findByTestId('lazy-panel-error');
      expect(notice.textContent).toContain('Broken section could not be loaded');
      expect(screen.getByTestId('hierarchy-section-other').contains(await screen.findByText('Sibling content'))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it('sorts late entries without remounting siblings and discards a late body after release', async () => {
    const viewer = makeViewer();
    const { container } = render(<HierarchySectionsHost viewer={viewer} />);
    const Body = ({ sectionId }: HierarchySectionProps) => <span>{sectionId}</span>;
    const load = vi.fn(async () => Body);
    await act(async () => {
      registerHierarchySection(viewer, { id: 'b', title: 'B', load }, 'test');
      registerHierarchySection(viewer, { id: 'c', title: 'C', order: 100, load }, 'test');
    });
    const b = await screen.findByText('b');
    expect(container.textContent).toBe('bc');
    let finish!: (body: typeof Body) => void;
    const pending = new Promise<typeof Body>((resolve) => { finish = resolve; });
    act(() => {
      registerHierarchySection(viewer, { id: 'a', title: 'A', order: 1, load: () => pending }, 'early');
    });
    expect(container.textContent).toBe('Abc');
    expect(screen.getByText('b')).toBe(b);
    expect(load).toHaveBeenCalledTimes(2);
    act(() => unregisterHierarchySections(viewer, 'early'));
    const stale = vi.fn(Body);
    await act(async () => { finish(stale); });
    expect(stale).not.toHaveBeenCalled();
    expect(container.textContent).toBe('bc');
    act(() => unregisterHierarchySections(viewer, 'test'));
    expect(container.innerHTML).toBe('');
  });
});
