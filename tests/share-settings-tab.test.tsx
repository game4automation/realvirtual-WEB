// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { setAppConfig } from '../src/core/rv-app-config';
import { SharingSettingsTab } from '../src/core/share/SharingSettingsTab';
import { shareSettingState } from '../src/core/share/rv-share-setting';
import { SharePlugin } from '../src/core/share/share-plugin';

beforeEach(() => { setAppConfig({}); localStorage.removeItem('rv-share-enabled'); });
afterEach(() => { cleanup(); setAppConfig({}); localStorage.removeItem('rv-share-enabled'); });

it('contributes a Sharing settings tab and an off-by-default switch with the exact label', () => {
  expect(new SharePlugin().slots.find(slot => slot.slot === 'settings-tab')).toMatchObject({ label: 'Sharing', component: SharingSettingsTab });
  render(<SharingSettingsTab />);
  const toggle = screen.getByLabelText('Enable model sharing') as HTMLInputElement;
  expect(toggle.checked).toBe(false); expect(toggle.disabled).toBe(false);
  fireEvent.click(toggle);
  expect(shareSettingState().enabled).toBe(true);
  expect(toggle.checked).toBe(true);
  expect(screen.getByText("Shows the Share button. Shared models are uploaded to realvirtual's share service; you confirm the terms each time.")).toBeTruthy();
});

it('renders the administrator lock unchecked and disabled with its exact hint', () => {
  localStorage.setItem('rv-share-enabled', '1');
  setAppConfig({ share: { allowed: false } });
  render(<SharingSettingsTab />);
  const toggle = screen.getByLabelText('Enable model sharing') as HTMLInputElement;
  expect(toggle.checked).toBe(false); expect(toggle.disabled).toBe(true);
  expect(screen.getByText('Disabled by your administrator')).toBeTruthy();
});
