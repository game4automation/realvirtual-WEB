// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import { ShareDialogHost, SharePlugin } from '../src/core/share/share-plugin';
import { clearShareDialog, requestShareDialog, shareDialogRequested } from '../src/core/share/share-dialog-store';
import { setShareEnabled } from '../src/core/share/rv-share-setting';
import { setAppConfig } from '../src/core/rv-app-config';

const { dialogProps } = vi.hoisted(() => ({ dialogProps: vi.fn() }));
vi.mock('../src/core/share/ShareCurrentModelDialog', () => ({
  ShareCurrentModelDialog: (props: { viewer: RVViewer; onClose: () => void }) => {
    dialogProps(props);
    return <div role="dialog"><button onClick={props.onClose}>Close share</button></div>;
  },
}));

beforeEach(() => { setAppConfig({}); clearShareDialog(); setShareEnabled(true); dialogProps.mockClear(); });
afterEach(() => { cleanup(); clearShareDialog(); setAppConfig({}); localStorage.removeItem('rv-share-enabled'); });

it('contributes one lazy dialog host that uses the slot viewer and clears on close', async () => {
  expect(new SharePlugin().slots.filter(slot => slot.component === ShareDialogHost)).toHaveLength(1);
  const viewer = {} as RVViewer;
  render(<ShareDialogHost viewer={viewer} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  act(() => requestShareDialog());
  await screen.findByRole('dialog');
  expect(dialogProps.mock.calls.at(-1)?.[0].viewer).toBe(viewer);
  fireEvent.click(screen.getByRole('button', { name: 'Close share' }));
  expect(shareDialogRequested()).toBe(false);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('closes and clears the request when the setting is switched off', async () => {
  render(<ShareDialogHost viewer={{} as RVViewer} />);
  act(() => requestShareDialog());
  await screen.findByRole('dialog');
  act(() => setShareEnabled(false));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(shareDialogRequested()).toBe(false);
  act(() => setShareEnabled(true));
  expect(screen.queryByRole('dialog')).toBeNull();
});
