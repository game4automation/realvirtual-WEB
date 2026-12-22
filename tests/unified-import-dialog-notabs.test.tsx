// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { UnifiedImportDialog } from '../src/plugins/unified-import/UnifiedImportDialog';
import { ImportSources } from '../src/plugins/unified-import/import-sources';
import { importProviderRegistry, type CadImportProvider } from '../src/core/import/rv-import-provider';
import { startImportJob, _resetImportJobForTests } from '../src/plugins/unified-import/import-job-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
vi.mock('../src/plugins/unified-import/import-job-store', async importOriginal => ({
  ...await importOriginal<typeof import('../src/plugins/unified-import/import-job-store')>(), startImportJob: vi.fn(),
}));
const viewer = { modes: { activeMode: 'editor' } } as unknown as RVViewer;
function provider(id: string, extra: Partial<CadImportProvider> = {}): CadImportProvider {
  return { id, label: id, availability: () => 'ready', onAvailabilityChange: () => () => {},
    renderConfigTab: ctx => <button onClick={() => ctx.setInput({ kind: 'custom', data: { id } })}>Select {id}</button>,
    resolve: async () => ({ ok: [], failed: [] }), ...extra };
}
beforeAll(async () => {
  await import('../src/plugins/unified-import/import-file-tab');
});
beforeEach(() => {
  localStorage.clear(); _resetImportJobForTests(); vi.mocked(startImportJob).mockClear();
  vi.stubGlobal('__RV_RELEASED_GATES__', ['import.fileTab']);
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); _resetImportJobForTests();
  for (const p of importProviderRegistry.list()) importProviderRegistry.unregister(p.id);
});
it('has no tabs, lists only sources in registry order, and hides the mesh footer before detection', async () => {
  importProviderRegistry.register(provider('Format', { formats: ['example'] }));
  importProviderRegistry.register(provider('Cloud', { kind: 'source', order: 10 }));
  importProviderRegistry.register(provider('Account', { order: 20 }));
  render(<UnifiedImportDialog viewer={viewer} open onClose={() => {}} />);
  await screen.findByText('Drop files or folders here', {}, { timeout: 10000 });
  expect(screen.queryAllByRole('tab')).toHaveLength(0);
  expect(screen.getByText('From:')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Format' })).toBeNull();
  const buttons = screen.getAllByRole('button').filter(b => ['Cloud', 'Account'].includes(b.textContent ?? ''));
  expect(buttons.map(b => b.textContent)).toEqual(['Cloud', 'Account']);
  expect(screen.queryByLabelText('Close meshes')).toBeNull();
  expect(screen.getAllByRole('button', { name: /Choose files/ })).toHaveLength(1);
});
it('opens a source UI, uses the existing import flow, and returns with Back', async () => {
  const source = provider('Cloud', { kind: 'source' }); importProviderRegistry.register(source);
  render(<UnifiedImportDialog viewer={viewer} open onClose={() => {}} />);
  await screen.findByText('From:'); fireEvent.click(screen.getByRole('button', { name: 'Cloud' }));
  expect(screen.queryByText('Drop files or folders here')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Select Cloud' }));
  fireEvent.click(screen.getByRole('button', { name: 'Import' }));
  expect(startImportJob).toHaveBeenCalledWith(viewer, source, { kind: 'custom', data: { id: 'Cloud' } }, expect.objectContaining({ isEditor: true }));
  fireEvent.click(screen.getByRole('button', { name: /Back/ }));
  await screen.findByText('Drop files or folders here', {}, { timeout: 10000 });
});
it('dispatches source command routes through the command registry', async () => {
  const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: false, kind: 'unavailable', reason: 'Command refused' });
  importProviderRegistry.register(provider('Cloud', { kind: 'source', command: () => ({ id: 'example.import', args: { value: 1 } }) }));
  render(<UnifiedImportDialog viewer={viewer} open onClose={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Cloud' })); fireEvent.click(screen.getByRole('button', { name: 'Select Cloud' }));
  fireEvent.click(screen.getByRole('button', { name: 'Import' }));
  await waitFor(() => expect(execute).toHaveBeenCalledWith('example.import', { value: 1 }, { origin: 'ui', viewer }));
  await screen.findByText('Command refused');
});
it('opens sources that need setup without checking availability in the source row', async () => {
  const source = provider('Cloud', { kind: 'source', availability: () => 'needs-setup', setupHint: 'Connect your account' });
  const availability = vi.spyOn(source, 'availability');
  importProviderRegistry.register(source);
  render(<UnifiedImportDialog viewer={viewer} open onClose={() => {}} />);
  const button = screen.getByRole('button', { name: 'Cloud' });
  expect(button.hasAttribute('disabled')).toBe(false);
  expect(availability).not.toHaveBeenCalled();
  fireEvent.click(button);
  const select = await screen.findByRole('button', { name: 'Select Cloud' });
  expect(screen.getByRole('alert').textContent).toContain('Connect your account');
  fireEvent.click(select);
  const importButton = screen.getByRole('button', { name: 'Import' });
  expect(importButton.hasAttribute('disabled')).toBe(true);
  fireEvent.click(importButton);
  expect(startImportJob).not.toHaveBeenCalled();
});
it('disables source buttons only while busy without checking availability', () => {
  const source = provider('Cloud', { kind: 'source', availability: () => 'connecting' });
  const availability = vi.spyOn(source, 'availability');
  const onSelect = vi.fn();
  const { rerender } = render(<ImportSources providers={[source]} onSelect={onSelect} busy={false} />);
  const button = screen.getByRole('button', { name: 'Cloud' });
  expect(button.hasAttribute('disabled')).toBe(false);
  fireEvent.click(button);
  expect(onSelect).toHaveBeenCalledWith('Cloud');
  onSelect.mockClear();
  rerender(<ImportSources providers={[source]} onSelect={onSelect} busy />);
  expect(button.hasAttribute('disabled')).toBe(true);
  fireEvent.click(button);
  expect(onSelect).not.toHaveBeenCalled();
  expect(availability).not.toHaveBeenCalled();
});
it('retains provider tabs and their config UI when the release gate is closed', () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  importProviderRegistry.register(provider('Format', { formats: ['example'] })); importProviderRegistry.register(provider('Cloud'));
  render(<UnifiedImportDialog viewer={viewer} open onClose={() => {}} />);
  expect(screen.getAllByRole('tab')).toHaveLength(2); expect(screen.queryByText('From:')).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: 'Format' })); expect(screen.getByRole('button', { name: 'Select Format' })).toBeTruthy();
  expect(screen.getByLabelText('Close meshes')).toBeTruthy();
  expect(screen.queryByText(/\(STEP\)/)).toBeNull(); // plan-2636 F5: neutral label for every B-Rep source
});
it('keeps the released mesh footer absent after STEP detection and other selections', async () => {
  importProviderRegistry.register(provider('step', { kind: 'format', formats: ['step'],
    importFormats: [{ id: 'step', label: 'STEP', extensions: ['step'] }] }));
  importProviderRegistry.register(provider('mesh', { kind: 'format', formats: ['mesh'],
    importFormats: [{ id: 'mesh', label: 'Mesh', extensions: ['mesh'] }] }));
  render(<UnifiedImportDialog viewer={viewer} open onClose={() => {}} />);
  await screen.findByText('Drop files or folders here', {}, { timeout: 10000 });
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['part'], 'part.step')] } });
  await screen.findByText('part.step: Ready');
  expect(screen.queryByLabelText('Close meshes')).toBeNull();
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['part'], 'part.mesh')] } });
  await screen.findByText('part.mesh: Ready');
  expect(screen.queryByLabelText('Close meshes')).toBeNull();
});
