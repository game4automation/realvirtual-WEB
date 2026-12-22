// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
const storage = vi.hoisted(() => ({ bodies: new Map<string, { glb: Uint8Array; revision: string }>() }));
vi.mock('../src/core/hmi/scene/rv-scene-glb-io', async () => ({
  ...await import('../src/core/hmi/scene/scene-store-open-lifecycle'),
  readSceneGlbBody: async (slot: string) => storage.bodies.get(slot) ?? null,
  sceneGlbBodyPointer: (slot: string) => { const body = storage.bodies.get(slot); return body ? { sha: body.revision } : null; },
}));
import * as sceneGlbIo from '../src/core/hmi/scene/rv-scene-glb-io';
import { RV_SCENE_SCHEMA_VERSION, type RvScene } from '../src/core/hmi/scene/rv-scene-types';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { reprojectFromBaseBytes } from '../src/core/hmi/scene/scene-store-base-lifecycle';
import { applyBaseSwitchInverse } from '../src/core/hmi/scene/scene-base-switch-apply';
import type { SceneBaseSwitch } from '../src/core/hmi/scene/scene-base-switch';
import { encodeDraftDelta, type DraftDeltaRecord } from '../src/core/hmi/scene/scene-base-store';
import { rootFrame, toDocumentDraft } from '../src/core/ops/rv-document-drafts';
import type { RvIntegrateReferenceOp } from '../src/core/ops/rv-unified-ops';
import { byteOriginOf, markLocalInputBytes } from '../src/core/engine/rv-script-trust';
import { copyIntegrationInput, isIntegrationBase, recordIntegrationBase } from '../src/core/engine/rv-integration-base-origin';
import { fakeGlb } from './helpers/fake-document-project';

afterEach(() => { storage.bodies.clear(); vi.restoreAllMocks(); });
function resolver(documentId?: string) {
  const value = Object.assign(Object.create(SceneStore.prototype), {
    _workspace: { documentId }, _bodySlots: () => ({ draft: 'draft/legacy-test', saved: null }),
    _noteSlotRevision: vi.fn(), _installBodyUrl: () => 'blob:resolved-draft',
  }) as SceneStore;
  const scene = { schemaVersion: RV_SCENE_SCHEMA_VERSION, id: 'legacy-test', name: 'Document', base: { kind: 'builtin', url: 'https://foreign.test/model.glb', label: 'Remote' },
    createdAt: '', modifiedAt: '', edits: { ops: [], settings: {} } } as RvScene;
  const resolve = async () => {
    const loaded = await sceneGlbIo.resolveSceneOpen.call(value, scene, false, undefined, sceneGlbIo);
    if (!loaded.data) throw new Error('Stored draft resolution must supply loader bytes');
    return { ...loaded, data: loaded.data };
  };
  return { value, scene, resolve };
}

it('keeps the actual stored-open base intact when a loader double transfers its separate input', async () => {
  const original = fakeGlb('transfer-probe');
  storage.bodies.set('draft/legacy-test', { glb: original, revision: 'stored-revision' });
  const { value, resolve } = resolver('owned-document');
  const load = await resolve(); const base = value['_baseBytes']!.bytes;
  const before = [...new Uint8Array(base)];
  expect(load.data === base, `loader buffer length=${load.data.byteLength}, base length=${base.byteLength}`).toBe(false);
  expect(byteOriginOf(load.data).originClass, 'copy retains the own-document local read boundary').toBe('local-input');
  const loader = (data: ArrayBuffer) => structuredClone(data, { transfer: [data] });
  const received = loader(load.data);
  expect(load.data.byteLength, 'signature worker detached only its input').toBe(0);
  expect([...new Uint8Array(received)], 'worker received the complete input').toEqual(before);
  expect([...new Uint8Array(base)], `retained base length after transfer=${base.byteLength}`).toEqual(before);
});

it('copies provenance and an existing marker proof explicitly without sharing or inventing memory', () => {
  const base = recordIntegrationBase(markLocalInputBytes(new Uint8Array([1, 2, 3]).buffer));
  const input = copyIntegrationInput(base);
  expect(isIntegrationBase(input), 'copy of a proven marker carries its proof').toBe(true);
  expect(byteOriginOf(input), 'copy carries byte provenance').toEqual(byteOriginOf(base));
  structuredClone(input, { transfer: [input] });
  expect([...new Uint8Array(base)], 'transferred marker input leaves the base intact').toEqual([1, 2, 3]);
  expect(isIntegrationBase(copyIntegrationInput(new ArrayBuffer(3))), 'an arbitrary copy gains no proof').toBe(false);
});

it('does not promote a legacy URL draft root, including after an actual marker undo to that root', async () => {
  const slot = 'draft/legacy-test'; const baseSlot = 'draft/~base/legacy-test/marker'; const bytes = fakeGlb('legacy-root');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const base = { slot: baseSlot, sha256: sha, markerOpId: 'marker' };
  const record: DraftDeltaRecord = { format: 'rv-draft-delta', version: 1, base, baseline: 0,
    draft: toDocumentDraft({ frame: rootFrame(null, slot),
      shell: { id: slot, name: 'Legacy', base: { kind: 'sceneGlbSlot', slot: baseSlot, label: 'Legacy' }, createdAt: 0 },
      ops: [], bytesCache: { slot: baseSlot, revision: sha, floor: 0 } }) };
  storage.bodies.set(slot, { glb: encodeDraftDelta(record), revision: 'draft-revision' });
  storage.bodies.set(baseSlot, { glb: bytes, revision: sha });
  const { value, scene, resolve } = resolver(); const loaded = await resolve();
  const root = value['_baseBytes']!.bytes;
  expect(isIntegrationBase(root), 'hash-checked resumed root is not a session marker bake').toBe(false);
  expect(byteOriginOf(loaded.data).originClass, 'legacy draft without documentId stays untrusted on open').toBe('foreign-or-unknown');
  let undoOrigin: string | undefined;
  const workspace = { ...scene, transient: false };
  const reload = async (baseBytes: ArrayBuffer) => reprojectFromBaseBytes({
    loadScene: async (_scene: unknown, _progress: unknown, opts: { data: ArrayBuffer }) => { undoOrigin = byteOriginOf(opts.data).originClass; },
  } as never, { workspace: () => workspace, ensureBaseBytes: async () => root, settings: () => ({}), setLoading: () => {},
    installBodyUrl: () => 'blob:legacy-undo', adoptFromLoadedGlb: () => {} } as never, { bytes: baseBytes, ops: [] });
  const marker: RvIntegrateReferenceOp = { id: 'new-marker', kind: 'integrateReference', ts: 0, schemaV: 1, references: [], recursive: false, integratedAt: '' };
  const sw = { refusalError: () => null, document: { ops: [marker] }, effectiveBase: async () => root,
    host: { cancelAutosave: () => {} }, reproject: reload, held: new Map() } as unknown as SceneBaseSwitch;
  await applyBaseSwitchInverse(sw, marker);
  expect(undoOrigin, 'undo on legacy URL draft supplies no local mark').toBe('foreign-or-unknown');
  await reload(recordIntegrationBase(root));
  expect(undoOrigin, 'even a marker proof cannot replace the missing own documentId').toBe('foreign-or-unknown');
});
