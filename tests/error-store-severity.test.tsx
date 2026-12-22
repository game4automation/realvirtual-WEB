// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { Object3D } from 'three';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { ERROR, WARN } from '../src/core/hmi/shared-sx';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { RVViewer } from '../src/core/rv-viewer';
import { ErrorStore } from '../src/core/engine/rv-error-store';
import { WebErrorPanel } from '../src/plugins/web-error-plugin';

afterEach(cleanup);

describe('ErrorStore severity', () => {
  it('defaults existing callers to error and dirties its snapshot only when severity changes', () => {
    const store = new ErrorStore();
    const changed = vi.fn();
    store.subscribe(changed);
    store.setActive('Part', true, 'Condition');
    expect(store.getActive()[0].severity).toBe('error');
    const first = store.getActive();
    store.setActive('Part', true, 'Condition', 'warning');
    const second = store.getActive();
    expect(second).not.toBe(first);
    expect(second[0].severity).toBe('warning');
    expect(second[0].since).toBe(first[0].since);
    expect(changed).toHaveBeenCalledTimes(2);
    store.setActive('Part', true, 'Condition', 'warning');
    expect(store.getActive()).toBe(second);
    expect(changed).toHaveBeenCalledTimes(2);
    store.setActive('Part', true, 'Condition');
    expect(store.getActive()[0].severity).toBe('error');
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('renders warning/error colors with existing tokens and focuses a plugin message target', () => {
    const node = new Object3D(); node.name = 'Motor';
    const store = new ErrorStore();
    store.setActive('monitor:condition', true, 'Inspect motor', 'warning', node);
    store.setActive('Line/Alarm', true, 'Motor stopped');
    const viewer = {
      errorStore: store,
      registry: {
        getPathForNode: (target: Object3D) => target === node ? 'Line/Motor' : null,
        getNode: (path: string) => path === 'Line/Motor' || path === 'Line/Alarm' ? node : null,
      },
      highlighter: { flash: vi.fn() },
      fitToNodes: vi.fn(),
      highlightByPath: vi.fn(), clearHighlight: vi.fn(),
    } as unknown as RVViewer;
    render(
      <ThemeProvider theme={rvDarkTheme}>
        <RVViewerProvider value={viewer}><WebErrorPanel viewer={viewer} /></RVViewerProvider>
      </ThemeProvider>,
    );
    const iconColor = (text: string) => getComputedStyle(
      screen.getByText(text).closest('.MuiPaper-root')!.querySelector('[data-testid="WarningIcon"]')!,
    ).color;
    const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
    expect(iconColor('Inspect motor')).toBe(rgb(WARN));
    expect(iconColor('Motor stopped')).toBe(rgb(ERROR));
    fireEvent.click(screen.getByText('Inspect motor'));
    expect(viewer.fitToNodes).toHaveBeenCalledExactlyOnceWith([node]);
    expect(viewer.highlighter.flash).toHaveBeenCalledWith([node], expect.objectContaining({ color: parseInt(WARN.slice(1), 16) }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Focus related object' })[1]);
    expect(viewer.highlighter.flash).toHaveBeenLastCalledWith([node], expect.objectContaining({ color: parseInt(ERROR.slice(1), 16) }));
  });
});
