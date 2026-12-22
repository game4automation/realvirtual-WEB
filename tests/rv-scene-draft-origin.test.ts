// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { createTestViewer } from './helpers/create-test-viewer';
import { minimalBaseGlb } from './helpers/glb-fixture';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { readSceneGlbBody } from '../src/core/hmi/scene/rv-scene-glb-io';
import { bindDraftSource, resumeBodyOrigin } from '../src/core/hmi/scene/rv-scene-draft-origin';

// Deliberately supply only the open lifecycle and storage, with no origin helpers.
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: vi.fn(async () => null),
  sceneGlbBodyRevision: vi.fn(async () => null),
}));
vi.mock('../src/core/hmi/scene/rv-scene-draft-origin', { spy: true });

it('resumes a legacy URL draft through the real loader without granting local-input trust', async () => {
  const handle = await createTestViewer('webgl');
  const store = new SceneStore(handle.viewer);
  const url = `${location.origin}/legacy-draft.glb`;
  const slot = `draft/builtin:${encodeURIComponent(url)}`;
  const body = { glb: new Uint8Array(minimalBaseGlb('legacy')), revision: 'legacy', target: 'opfs' as const };
  vi.mocked(readSceneGlbBody).mockImplementation(async key => key === slot ? body : null);
  const fetch = globalThis.fetch.bind(globalThis);
  const probe = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
    input === url ? new Response(null, { status: 404 }) : fetch(input, init));
  try {
    await store.openBuiltin(url, 'Legacy', { updateUrl: false });
    expect(resumeBodyOrigin).toHaveBeenCalledWith(slot, body, expect.any(ArrayBuffer), undefined, url, expect.any(Function));
    expect(bindDraftSource).toHaveBeenCalledWith(expect.objectContaining({ originClass: 'foreign-or-unknown' }), expect.any(Function));
    expect(handle.viewer.modelProvenance).toMatchObject({ originClass: 'foreign-or-unknown', trusted: false });
    expect(store.isTransient()).toBe(true);
  } finally {
    probe.mockRestore();
    store.dispose();
    handle.dispose();
    setOpenDocumentBase(null);
  }
});
