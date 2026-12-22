// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ reload: vi.fn() }));
vi.mock('../src/core/hmi/viewer-reload', () => ({
  reloadLabel: () => 'Reload', reloadViewer: mocks.reload,
}));
import { HelpDiagnosticsTab } from '../src/core/hmi/settings/HelpDiagnosticsTab';

afterEach(() => { cleanup(); mocks.reload.mockReset(); });

it('the existing Help settings surface invokes page reload', () => {
  render(<HelpDiagnosticsTab stages={{}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
  expect(mocks.reload).toHaveBeenCalledOnce();
});
