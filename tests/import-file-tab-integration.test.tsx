// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { UnifiedImportDialog } from '../src/plugins/unified-import/UnifiedImportDialog';
import { importProviderRegistry } from '../src/core/import/rv-import-provider';
import { importFormatRegistry } from '../src/core/import/rv-import-formats';
import { createGlbFileProvider } from '../src/plugins/unified-import/glb-file-provider';
import { _resetImportJobForTests } from '../src/plugins/unified-import/import-job-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { register as registerXt } from '../../realvirtual-WebViewer-Private~/src/features/xt-import.register';
import { createXtImportProvider } from '../../realvirtual-WebViewer-Private~/src/plugins/import-providers/xt-import-provider';
import { runXtJob } from '../../realvirtual-WebViewer-Private~/src/plugins/import-providers/xt-import-run';
vi.mock('../src/core/import/rv-import-object', async importOriginal => ({ ...(await importOriginal<typeof import('../src/core/import/rv-import-object')>()), importObject: vi.fn(async () => ({ warnings: [], placedIds: [], persisted: true })) }));
beforeEach(() => {
  localStorage.clear(); _resetImportJobForTests();
  vi.stubGlobal('__RV_RELEASED_GATES__', ['import.fileTab']);
});
afterEach(() => {
  cleanup(); _resetImportJobForTests(); vi.unstubAllGlobals();
  for (const p of importProviderRegistry.list()) importProviderRegistry.unregister(p.id);
  for (const [owner] of importFormatRegistry.raw()) importFormatRegistry.removeOwner(owner);
  localStorage.clear();
});
function viewerFixture() {
  return { modes: { activeMode: 'hmi', register: vi.fn() }, features: {
    ensure: vi.fn(async (_id: string, _trigger: string) => {}),
    define: (d: { id: string; importFormats: Parameters<typeof importFormatRegistry.declare>[1] }) => importFormatRegistry.declare(d.id, d.importFormats),
  } } as unknown as RVViewer;
}
it('shows only GLB in Supported without Private declarations', async () => {
  importProviderRegistry.register(createGlbFileProvider());
  render(<UnifiedImportDialog viewer={viewerFixture()} open onClose={() => {}} />);
  const supported = await screen.findByText((_, element) => element?.tagName === 'P' && element.textContent === 'Supported: GLB');
  expect(supported.querySelector('span')?.title).toContain('.glb');
  expect(supported.querySelectorAll('span')).toHaveLength(1);
});
it('hides XT formats when its kill switch is off and keeps ZIP refusal neutral', async () => {
  localStorage.setItem('rv.import.xt', 'off');
  const viewer = viewerFixture(); await registerXt(viewer);
  importProviderRegistry.register(createGlbFileProvider());
  render(<UnifiedImportDialog viewer={viewer} open onClose={() => {}} />);
  await screen.findByText((_, element) => element?.tagName === 'P' && element.textContent === 'Supported: GLB');
  expect(screen.queryByRole('tab', { name: /SolidWorks/ })).toBeNull();
  expect(screen.queryByText('SolidWorks', { exact: true })).toBeNull();
  expect(screen.queryByText('Parasolid', { exact: true })).toBeNull();
  expect(screen.queryByText('NX', { exact: true })).toBeNull();
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['zip'], 'archive.zip')] } });
  expect(await screen.findByText('archive.zip: ZIP archives are only supported for SolidWorks/Parasolid/NX packs')).toBeTruthy();
  expect(screen.queryByText(/Please use the SolidWorks/)).toBeNull();
});
it('does not expose File to a customer audience with the gate closed', () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  importProviderRegistry.register(createGlbFileProvider());
  render(<UnifiedImportDialog viewer={viewerFixture()} open onClose={() => {}} />);
  expect(screen.queryByRole('tab', { name: 'File' })).toBeNull();
});
it('runs an X_T job from the dialog outside Editor and awaits STEP activation before the browser worker', async () => {
  const viewer = viewerFixture(); await registerXt(viewer);
  let release!: () => void;
  const activation = new Promise<void>(resolve => { release = resolve; });
  const worker = vi.fn(async () => { throw new Error('worker reached'); });
  const ensure = vi.mocked(viewer.features.ensure);
  ensure.mockImplementation(async id => { if (id === 'step-import') await activation; });
  const provider = createXtImportProvider(viewer);
  provider.hasCapability = () => false;
  provider.analyze = async () => [];
  // Exercise the real browser runner through the real dialog and serial job store;
  // replace only the converter boundary so this test needs no WASM.
  provider.resolve = vi.fn(async input => {
    const files = input.kind === 'files' ? input.files : (input.kind === 'custom' ? (input.data as { files: File[] }).files : []);
    await runXtJob({ root: files[0], files, format: 'x_t', module: 'sw' }, {
      viewer, route: 'browser', quality: 'standard', upAxis: 'z', registry: importProviderRegistry, runWorker: worker,
    });
    return { ok: [], failed: [] };
  });
  importProviderRegistry.register(provider);
  render(<UnifiedImportDialog viewer={viewer} open onClose={() => {}} />);
  await screen.findByText('Drop files or folders here');
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['part'], 'part.x_t')] } });
  await waitFor(() => expect(screen.getByText('Import files').closest('button')?.disabled).toBe(false));
  fireEvent.click(screen.getByText('Import files'));
  await waitFor(() => expect(ensure).toHaveBeenCalledWith('step-import', 'command:import.open'));
  expect(worker).not.toHaveBeenCalled(); release();
  await waitFor(() => expect(worker).toHaveBeenCalledOnce());
  expect(viewer.modes.activeMode).toBe('hmi');
});
