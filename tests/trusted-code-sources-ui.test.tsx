// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TrustedCodeSourcesEditor } from '../src/core/hmi/settings/TrustedCodeSourcesEditor';
import { ScriptConsentList } from '../src/core/hmi/settings/ScriptConsentList';
import { TRUSTED_CODE_SOURCES_KEY, setTrustedCodeSources, trustedCodeSources } from '../src/core/project/rv-trusted-code-sources';
beforeEach(() => { localStorage.removeItem(TRUSTED_CODE_SOURCES_KEY); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.removeItem(TRUSTED_CODE_SOURCES_KEY); });
it('adds and removes exact origins, reports duplicates and paths, and restores defaults', () => {
  render(<TrustedCodeSourcesEditor />);
  const input = screen.getByRole('textbox', { name: 'Origin' });
  fireEvent.change(input, { target: { value: 'https://customer.test/path' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  expect(screen.getByRole('alert').textContent).toContain('without a path');
  fireEvent.change(input, { target: { value: 'https://customer.test:8443' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  expect(trustedCodeSources()).toContain('https://customer.test:8443');
  fireEvent.change(input, { target: { value: 'https://customer.test:8443/' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  expect(screen.getByRole('alert').textContent).toContain('already listed');
  fireEvent.click(screen.getByRole('button', { name: 'Remove trusted source https://customer.test:8443' }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove trusted source https://library.realvirtual.io' }));
  expect(trustedCodeSources()).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Restore defaults' }));
  expect(trustedCodeSources()).toEqual(['https://library.realvirtual.io']);
});
it('shows a failed removal and keeps the source visible when storage rejects writes', () => {
  render(<TrustedCodeSourcesEditor />);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage blocked'); });
  fireEvent.click(screen.getByRole('button', { name: 'Remove trusted source https://library.realvirtual.io' }));
  expect(screen.getByRole('alert').textContent).toContain('could not be saved');
  expect(screen.getByRole('button', { name: 'Remove trusted source https://library.realvirtual.io' })).toBeTruthy();
  expect(trustedCodeSources()).toEqual(['https://library.realvirtual.io']);
});
it('distinguishes implicit trusted sources from explicit script grants', () => {
  setTrustedCodeSources(['https://library.realvirtual.io']); render(<ScriptConsentList />);
  expect(screen.getByText('Trusted sources (no prompt)')).toBeTruthy();
  expect(screen.getByText('https://library.realvirtual.io')).toBeTruthy();
  expect(screen.getByText('Explicit script consent')).toBeTruthy();
});
