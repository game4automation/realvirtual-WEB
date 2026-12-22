// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { importFormatRegistry } from '../src/core/import/rv-import-formats';
import { importProviderRegistry, type CadImportProvider } from '../src/core/import/rv-import-provider';
import { detectImportFile, resolveDetection, type Detection } from '../src/core/import/rv-import-detect';
import type { RVViewer } from '../src/core/rv-viewer';
import { createGlbFileProvider } from '../src/plugins/unified-import/glb-file-provider';
const file = new File(['unknown'], 'a.prt');
afterEach(() => { for (const id of ['fixture', 'startup', 'glb-file']) importProviderRegistry.unregister(id); importFormatRegistry.removeOwner('fixture'); });
const viewer = (ensure = vi.fn(async () => {})) => ({ features: { ensure } }) as unknown as RVViewer;
const declaration = { id: 'nx', label: 'NX', extensions: ['prt'], sniff: 'body' as const };
it('loads a feature and returns a sniff refusal', async () => {
  importFormatRegistry.declare('fixture', [declaration]);
  const ensure = vi.fn(async () => { importProviderRegistry.register({ id: 'fixture', formats: ['nx'], sniff: () => ({ refused: { label: 'Creo', refusal: 'Creo: please export STEP.' } }) } as unknown as CadImportProvider); });
  const initial = await detectImportFile(file);
  expect(initial.kind).toBe('ambiguous');
  expect(await resolveDetection(viewer(ensure), initial, file)).toMatchObject({ kind: 'refused', label: 'Creo' });
  expect(ensure).toHaveBeenCalledExactlyOnceWith('fixture', 'command:import.detect');
});
it('resolves a startup owner without ensuring a feature', async () => {
  importProviderRegistry.register({ id: 'startup', importFormats: [declaration], sniff: () => ({ formatId: 'nx' }) } as unknown as CadImportProvider);
  expect(importProviderRegistry.get('startup')?.formats).toBeUndefined();
  const v = viewer();
  expect(await resolveDetection(v, await detectImportFile(file), file)).toMatchObject({ kind: 'format', owner: 'provider:startup' });
  expect(v.features.ensure).not.toHaveBeenCalled();
});
it.each([false, true])('returns an explained unknown when sniff/provider is missing: %s', present => {
  if (present) importProviderRegistry.register({ id: 'fixture', formats: ['nx'], sniff: () => null } as unknown as CadImportProvider);
  const detection: Detection = { kind: 'ambiguous', candidates: [{ formatId: 'nx', owner: 'fixture' }] };
  return expect(resolveDetection(viewer(), detection, file)).resolves.toMatchObject({ kind: 'unknown', reason: expect.any(String) });
});
it('handles both owner kinds and keeps conflicting results unknown', async () => {
  importProviderRegistry.register({ id: 'fixture', formats: ['nx'], sniff: () => ({ formatId: 'nx' }) } as unknown as CadImportProvider);
  importProviderRegistry.register({ id: 'startup', formats: ['other'], sniff: () => ({ formatId: 'other' }) } as unknown as CadImportProvider);
  expect(await resolveDetection(viewer(), { kind: 'ambiguous', candidates: [{ formatId: 'nx', owner: 'fixture' }, { formatId: 'other', owner: 'provider:startup' }] }, file)).toMatchObject({ kind: 'unknown' });
});
it('the real GLB provider serves its declared format', async () => {
  const p = createGlbFileProvider(); importProviderRegistry.register(p);
  expect(p.formats).toEqual(['glb']);
  expect(await detectImportFile(new File(['glTF'], 'a.glb'))).toMatchObject({ kind: 'format', formatId: 'glb' });
});

it('uses explicit provider formats instead of deriving additional IDs', async () => {
  const sniff = vi.fn(() => ({ formatId: 'nx' }));
  importProviderRegistry.register({ id: 'startup', formats: ['other'], importFormats: [declaration], sniff } as unknown as CadImportProvider);
  const v = viewer();
  expect(await resolveDetection(v, await detectImportFile(file), file)).toMatchObject({ kind: 'unknown', reason: expect.any(String) });
  expect(sniff).not.toHaveBeenCalled();
  expect(v.features.ensure).not.toHaveBeenCalled();
});
