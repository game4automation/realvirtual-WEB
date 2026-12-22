// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { showProjectLinkError } from '../src/core/hmi/projects/project-link-error';
import { ProjectStore } from '../src/core/project/project-store';
import { documentsOf } from '../src/core/project/rv-project-documents';
import { resolveDeepLinkDocument } from '../src/core/project/rv-project-link';
import { resolveServedProjectUrl } from '../src/core/project/rv-project-open';

const examples = [
  { id: 'doc_mxkagt74_jxl9qz', name: 'Flip station', path: 'flip-station/flip-station.glb' },
  { id: 'doc_mxkagt74_eu2dti', name: 'SimReady Comau Palletizing', path: 'simready-comau/simready-comau-palletizing.glb' },
] as const;

// Serve the worktree copy through the existing dev asset route. No external host.
async function resolveLink(href: string) {
  const params = new URL(href).searchParams;
  const remoteBaseUrl = resolveServedProjectUrl(params.get('projectUrl'), null, href)!;
  const store = new ProjectStore();
  const { project, backend } = await store.resolveActiveProject({ remoteBaseUrl, remoteRequired: true });
  expect(project?.id).toBe('prj_mxkagt74_fx3icj');
  expect(backend.writable).toBe(false);
  const row = resolveDeepLinkDocument(params.get('doc')!, documentsOf(project), project!.id);
  return { row, backend };
}

const link = (id: string) => new URL('/demo/?projectUrl=/private-assets/Examples/&doc=' + id, location.href).href;

describe.runIf(__RV_HAS_PRIVATE__)('read-only public example links', () => {
  it.each(examples)('opens $name and resolves the same ID on a fresh boot', async example => {
    const href = link(example.id);
    const { row, backend } = await resolveLink(href);
    expect(row).toMatchObject(example);
    if (example.id === examples[0].id) {
      const record = await backend.readDocument({ path: row.path });
      expect(record?.bytes.byteLength).toBe(row.sizeBytes);
      expect(record?.meta.id).toBe(example.id);
    }
    expect((await resolveLink(href)).row).toMatchObject(example);
  }, 60_000);

  it('reports an unknown ID on the project link error card', async () => {
    const href = link('doc_missing');
    const error: unknown = await resolveLink(href).catch(reason => reason);
    expect(error).toMatchObject({ name: 'ProjectLinkError', reason: 'document-not-member' });
    const detail = document.createElement('div');
    showProjectLinkError(error, {
      loadingRetryBtn: document.createElement('button'), loadingReloadBtn: document.createElement('button'),
      loadingErrorDetail: detail, showLoadingError: message => { detail.textContent = String(message); },
      hideLoadingError() {}, hideLoadingOverlay() {},
    }, () => {}, new URL(href).search);
    expect(detail.textContent).toContain('doc_missing');
    expect(Array.from(detail.querySelectorAll('a'), a => new URL(a.href).searchParams.get('doc')))
      .toEqual(examples.map(example => example.id));
  });
});
