// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SettingsSearchField } from '../src/core/hmi/settings/SettingsSearchField';
afterEach(cleanup);
it('contains a rejected index import and keeps navigation usable', async () => {
  const searching = vi.fn();
  const navigation = vi.fn();
  render(<><SettingsSearchField sections={[]} plugins={[]} onSelect={vi.fn()} onSearching={searching} loader={() => Promise.reject(new Error('offline'))} /><button onClick={navigation}>Visual</button></>);
  fireEvent.focus(screen.getByRole('textbox', { name: 'Search settings' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Search unavailable');
  expect(searching).toHaveBeenLastCalledWith(false);
  fireEvent.click(screen.getByRole('button', { name: 'Visual' }));
  expect(navigation).toHaveBeenCalledOnce();
});
