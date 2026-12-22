// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2625 — one OPFS blob, three indices, one reference check.
 *
 * A browser project keeps document files and scene drafts in the same
 * content-addressed store `rv-blobs/<sha256>`. Three localStorage indices name
 * blobs in it:
 *
 *  - the scene pointers `rv-scene-glb/<slot>` (drafts, set-aside drafts and the
 *    plan-2492 base slots `draft/~base/…`),
 *  - the retired pointers `rv-scenes-retired/glb/<id>` of the workspace
 *    migration (plan-716, the downgrade path),
 *  - the path index `rv-project/browser/<id>/blobs` of every browser project.
 *
 * The delete check used to know only the first, so dropping a draft whose bytes
 * equal the saved file deleted the FILE (finding B of plan-2624: save reports
 * `saved:true`, the next open says "could not be read from this project").
 *
 * Everything here is real: the browser localStorage, the OPFS blob store, the
 * pointer store and the `BrowserBackend`. No fakes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BrowserBackend, browserBlobIndexKey } from '../src/core/project/backends/browser-backend';
import { clearAllSceneOwners } from '../src/core/project/rv-scene-owner';
import { clearAllScenes } from '../src/core/hmi/scene/rv-scene-storage';
import { clearAllBlobs, getBlob, sha256OfBlob } from '../src/core/storage/rv-opfs-blobs';
import {
  deleteSceneGlb,
  LS_KEY_SCENE_GLB_PREFIX,
  writeSceneGlb,
} from '../src/core/storage/rv-scene-glb-store';
import { isBlobReferenced } from '../src/core/storage/rv-blob-references';
import { baseSlotFor, dropSceneGlbBody } from '../src/core/hmi/scene/rv-scene-glb-io';
import { retiredGlbKey } from '../src/core/project/rv-workspace-migration';

// ─── Fixtures ───────────────────────────────────────────────────────────

const PA = 'prj_2625_a';
const PB = 'prj_2625_b';
const DOC_PATH = 'docs/d.glb';
const DRAFT = 'draft/doc_d';

/** Distinct, deterministic bytes per marker. Opaque to the store. */
function bytesOf(marker: string): Uint8Array {
  return new TextEncoder().encode(`glb-body:${marker}`);
}

async function shaOf(bytes: Uint8Array): Promise<string> {
  return sha256OfBlob(new Blob([bytes as unknown as BlobPart]));
}

async function open(projectId: string): Promise<BrowserBackend> {
  const backend = new BrowserBackend(projectId, { requestPersistence: false });
  await backend.activate();
  return backend;
}

async function saveFile(backend: BrowserBackend, path: string, bytes: Uint8Array): Promise<string> {
  const { revision } = await backend.writeDocument(path, bytes, { expectedRevision: 'any' });
  return revision;
}

async function blobExists(sha: string): Promise<boolean> {
  return (await getBlob(sha)) !== null;
}

async function readsBack(backend: BrowserBackend, path: string, bytes: Uint8Array): Promise<boolean> {
  const record = await backend.readDocument(path);
  if (!record) return false;
  return new TextDecoder().decode(record.bytes) === new TextDecoder().decode(bytes);
}

beforeEach(async () => {
  localStorage.clear();
  clearAllScenes();
  clearAllSceneOwners();
  await clearAllBlobs();
});

afterEach(async () => {
  vi.restoreAllMocks();
  localStorage.clear();
  await clearAllBlobs();
});

// ─── T1–T3: the losses of finding B ─────────────────────────────────────

describe('plan-2625 — a blob a document file names survives every scene-pointer delete', () => {
  it('T1 save-shaped drop: dropping a draft with the bytes of the saved file keeps the file', async () => {
    const a = await open(PA);
    const x = bytesOf('X');
    const sha = await saveFile(a, DOC_PATH, x);
    expect(await writeSceneGlb(DRAFT, x)).toBe(sha);

    await deleteSceneGlb(DRAFT);

    expect(await blobExists(sha)).toBe(true);
    expect(await a.readDocument(DOC_PATH)).not.toBeNull();
    expect(await readsBack(a, DOC_PATH, x)).toBe(true);
  });

  it('T2 overwrite: moving a draft off the file bytes keeps the file', async () => {
    const a = await open(PA);
    const x = bytesOf('X');
    const shaX = await writeSceneGlb(DRAFT, x);
    expect(await saveFile(a, DOC_PATH, x)).toBe(shaX);

    const shaY = await writeSceneGlb(DRAFT, bytesOf('Y'));

    expect(shaY).not.toBe(shaX);
    expect(await blobExists(shaX)).toBe(true);
    expect(await readsBack(a, DOC_PATH, x)).toBe(true);
  });

  it('T3 deleteDocument in project A keeps the same bytes project B still names', async () => {
    const a = await open(PA);
    const b = await open(PB);
    const x = bytesOf('X');
    const sha = await saveFile(a, DOC_PATH, x);
    expect(await saveFile(b, 'other/e.glb', x)).toBe(sha);

    await a.deleteDocument(DOC_PATH);

    expect(await a.readDocument(DOC_PATH)).toBeNull();
    expect(await blobExists(sha)).toBe(true);
    expect(await readsBack(b, 'other/e.glb', x)).toBe(true);
  });

  it('T3 deleteDocument keeps the bytes a draft pointer still names', async () => {
    const a = await open(PA);
    const x = bytesOf('X');
    const sha = await saveFile(a, DOC_PATH, x);
    expect(await writeSceneGlb(DRAFT, x)).toBe(sha);

    await a.deleteDocument(DOC_PATH);

    expect(await blobExists(sha)).toBe(true);
  });
});

// ─── T4: no leak ────────────────────────────────────────────────────────

describe('plan-2625 — a blob nothing names is still deleted (T4)', () => {
  it('deleteSceneGlb deletes an unreferenced body', async () => {
    const sha = await writeSceneGlb(DRAFT, bytesOf('lonely-draft'));
    expect(await blobExists(sha)).toBe(true);

    await deleteSceneGlb(DRAFT);

    expect(await blobExists(sha)).toBe(false);
  });

  it('writeSceneGlb deletes the unreferenced previous body', async () => {
    const shaOld = await writeSceneGlb(DRAFT, bytesOf('old'));
    await writeSceneGlb(DRAFT, bytesOf('new'));

    expect(await blobExists(shaOld)).toBe(false);
  });

  it('deleteDocument deletes an unreferenced file body', async () => {
    const a = await open(PA);
    const sha = await saveFile(a, DOC_PATH, bytesOf('lonely-file'));
    expect(await blobExists(sha)).toBe(true);

    await a.deleteDocument(DOC_PATH);

    expect(await blobExists(sha)).toBe(false);
  });
});

// ─── T7: retired pointers of the workspace migration ────────────────────

describe('plan-2625 — a retired pointer of the workspace migration is a reference (T7)', () => {
  it('file X, draft X, retired pointer X; file overwritten, draft dropped: blob X stays', async () => {
    const a = await open(PA);
    const x = bytesOf('X');
    const shaX = await saveFile(a, DOC_PATH, x);
    expect(await writeSceneGlb(DRAFT, x)).toBe(shaX);
    // What `retireBodyPointer` leaves behind: the former pointer, verbatim.
    localStorage.setItem(
      retiredGlbKey('scn_retired_1'),
      JSON.stringify({ sha: shaX, size: x.byteLength, updatedAt: '2026-01-01T00:00:00.000Z' }),
    );

    await saveFile(a, DOC_PATH, bytesOf('Y'));
    await deleteSceneGlb(DRAFT);

    expect(await blobExists(shaX)).toBe(true);
  });
});

// ─── T9: plan-2492 base slots ───────────────────────────────────────────

describe('plan-2625 — plan-2492 base slots (T9)', () => {
  it('(a) dropping a draft with its base entries keeps the file whose bytes a base entry shares', async () => {
    const a = await open(PA);
    const x = bytesOf('X');
    const shaX = await saveFile(a, DOC_PATH, x);
    const base = baseSlotFor(DRAFT, 'op_marker_1');
    expect(await writeSceneGlb(base, x)).toBe(shaX);
    // The draft itself is a small record naming the base entry.
    await writeSceneGlb(DRAFT, new TextEncoder().encode(JSON.stringify({ base: { slot: base } })));

    await dropSceneGlbBody(DRAFT);

    expect(await blobExists(shaX)).toBe(true);
    expect(await readsBack(a, DOC_PATH, x)).toBe(true);
  });

  it('(b) a remaining base slot keeps its bytes when the document is deleted', async () => {
    const a = await open(PA);
    const x = bytesOf('X');
    const shaX = await saveFile(a, DOC_PATH, x);
    const base = baseSlotFor(DRAFT, 'op_marker_1');
    expect(await writeSceneGlb(base, x)).toBe(shaX);

    await a.deleteDocument(DOC_PATH);

    expect(await blobExists(shaX)).toBe(true);
  });

  it('(b) a remaining base slot keeps its bytes when an ordinary scene pointer is deleted', async () => {
    const x = bytesOf('X');
    const base = baseSlotFor(DRAFT, 'op_marker_1');
    const shaX = await writeSceneGlb(base, x);
    expect(await writeSceneGlb('scn_plain', x)).toBe(shaX);

    await deleteSceneGlb('scn_plain');

    expect(await blobExists(shaX)).toBe(true);
    expect(await shaOf(x)).toBe(shaX);
  });
});

// ─── T5: conservative on anything it cannot read ───────────────────────

describe('plan-2625 — an uncertain scan keeps the blob (T5)', () => {
  /** A draft whose blob nothing else names, plus one unrelated key so the store is never empty. */
  async function lonelyDraft(): Promise<string> {
    localStorage.setItem('unrelated-key', '1');
    return writeSceneGlb(DRAFT, bytesOf('lonely'));
  }

  it('control: the same setup without a fault deletes the blob', async () => {
    const sha = await lonelyDraft();
    localStorage.setItem(browserBlobIndexKey('p_other'), JSON.stringify({ 'a.glb': 'f'.repeat(64) }));
    await deleteSceneGlb(DRAFT);
    expect(await blobExists(sha)).toBe(false);
  });

  it('an incomplete key snapshot (key() fails) counts as referenced', async () => {
    const sha = await lonelyDraft();
    vi.spyOn(Storage.prototype, 'key').mockImplementation(() => null);
    await deleteSceneGlb(DRAFT);
    vi.restoreAllMocks();
    expect(await blobExists(sha)).toBe(true);
  });

  it.each([
    ['a browser blob index', () => browserBlobIndexKey('p_other')],
    ['a scene pointer', () => `${LS_KEY_SCENE_GLB_PREFIX}scn_other`],
    ['a retired pointer', () => retiredGlbKey('scn_other')],
  ])('getItem throwing for %s counts as referenced', async (_label, keyOf) => {
    const sha = await lonelyDraft();
    const faulty = keyOf();
    localStorage.setItem(faulty, JSON.stringify({ sha: 'f'.repeat(64) }));
    const original = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (key === faulty) throw new Error('SecurityError: simulated');
      return original.call(this, key);
    });
    await deleteSceneGlb(DRAFT);
    vi.restoreAllMocks();
    expect(await blobExists(sha)).toBe(true);
  });

  it.each([
    ['index: invalid JSON', () => browserBlobIndexKey('p_other'), '{not json'],
    ['index: array', () => browserBlobIndexKey('p_other'), '["a", "b"]'],
    ['index: number', () => browserBlobIndexKey('p_other'), '42'],
    ['index: non-string value', () => browserBlobIndexKey('p_other'), '{"a.glb": 5}'],
    ['pointer: invalid JSON', () => `${LS_KEY_SCENE_GLB_PREFIX}scn_other`, '{"sha": '],
    ['pointer: no sha', () => `${LS_KEY_SCENE_GLB_PREFIX}scn_other`, '{"size": 3}'],
    ['pointer: array', () => `${LS_KEY_SCENE_GLB_PREFIX}scn_other`, '[]'],
    ['retired: number', () => retiredGlbKey('scn_other'), '7'],
  ])('%s counts as referenced', async (_label, keyOf, raw) => {
    const sha = await lonelyDraft();
    localStorage.setItem(keyOf(), raw);
    await deleteSceneGlb(DRAFT);
    expect(await blobExists(sha)).toBe(true);
  });
});

// ─── T6: the literals are bound to the key builders ─────────────────────

describe('plan-2625 — isBlobReferenced knows every index by its owner\'s key builder (T6)', () => {
  const SHA = 'a'.repeat(64);

  it('nothing names the sha: unreferenced', () => {
    localStorage.setItem('unrelated-key', '1');
    expect(isBlobReferenced(SHA)).toBe(false);
  });

  it('browserBlobIndexKey(p)', () => {
    localStorage.setItem(browserBlobIndexKey('p'), JSON.stringify({ 'x/y.glb': SHA }));
    expect(isBlobReferenced(SHA)).toBe(true);
  });

  it('retiredGlbKey(s)', () => {
    localStorage.setItem(retiredGlbKey('s'), JSON.stringify({ sha: SHA, size: 1, updatedAt: '' }));
    expect(isBlobReferenced(SHA)).toBe(true);
  });

  it('LS_KEY_SCENE_GLB_PREFIX + slot (also a plan-2492 base slot)', () => {
    localStorage.setItem(`${LS_KEY_SCENE_GLB_PREFIX}draft/doc_x`, JSON.stringify({ sha: SHA, size: 1, updatedAt: '' }));
    expect(isBlobReferenced(SHA)).toBe(true);
    localStorage.clear();
    localStorage.setItem(`${LS_KEY_SCENE_GLB_PREFIX}${baseSlotFor(DRAFT, 'm')}`, JSON.stringify({ sha: SHA, size: 1, updatedAt: '' }));
    expect(isBlobReferenced(SHA)).toBe(true);
  });

  it('a browser manifest key is not an index (no false hit on its contents)', () => {
    localStorage.setItem('rv-project/browser/p', JSON.stringify({ documents: [{ sha256: SHA }] }));
    expect(isBlobReferenced(SHA)).toBe(false);
  });
});

// ─── T6b: non-canonical reference values (Codex review) ────────────────

describe('plan-2625 — a reference written with spaces or upper case still protects the blob (T6b)', () => {
  /** The blob store resolves this too: `getBlob` keys by `trim().toLowerCase()`. */
  const sloppy = (sha: string) => `  ${sha.toUpperCase()} `;

  it.each([
    ['a browser blob index', (sha: string) => [browserBlobIndexKey('p_other'), JSON.stringify({ 'a.glb': sloppy(sha) })]],
    ['a scene pointer', (sha: string) => [`${LS_KEY_SCENE_GLB_PREFIX}scn_other`, JSON.stringify({ sha: sloppy(sha), size: 1, updatedAt: '' })]],
    ['a retired pointer', (sha: string) => [retiredGlbKey('scn_other'), JSON.stringify({ sha: sloppy(sha), size: 1, updatedAt: '' })]],
  ])('%s naming the sha non-canonically keeps the blob on deleteSceneGlb', async (_label, entryOf) => {
    const sha = await writeSceneGlb(DRAFT, bytesOf('shared'));
    const [key, value] = entryOf(sha);
    localStorage.setItem(key, value);
    expect(isBlobReferenced(sha)).toBe(true);
    expect(isBlobReferenced(sloppy(sha))).toBe(true);

    await deleteSceneGlb(DRAFT);

    expect(await blobExists(sha)).toBe(true);
  });
});

// ─── T10: scan cost ─────────────────────────────────────────────────────

describe('plan-2625 — scan cost (T10, soft)', () => {
  it('500 keys and a 500-path index: median isBlobReferenced under the 5 ms budget (logged)', () => {
    const hex = (i: number) => i.toString(16).padStart(64, '0');
    for (let i = 0; i < 499; i++) {
      localStorage.setItem(`${LS_KEY_SCENE_GLB_PREFIX}scn_${i}`, JSON.stringify({ sha: hex(i + 1), size: 1, updatedAt: '' }));
    }
    const index: Record<string, string> = {};
    for (let i = 0; i < 500; i++) index[`docs/file-${i}.glb`] = hex(10_000 + i);
    localStorage.setItem(browserBlobIndexKey('p_big'), JSON.stringify(index));
    expect(localStorage.length).toBeGreaterThanOrEqual(500);

    const missing = 'e'.repeat(64);
    const samples: number[] = [];
    for (let run = 0; run < 20; run++) {
      const t0 = performance.now();
      expect(isBlobReferenced(missing)).toBe(false);
      samples.push(performance.now() - t0);
    }
    samples.sort((p, q) => p - q);
    const median = (samples[9] + samples[10]) / 2;
    // eslint-disable-next-line no-console
    console.log(`[plan-2625 T10] isBlobReferenced median ${median.toFixed(3)} ms over 20 runs (budget 5 ms)`);
    // Soft: a sanity ceiling only, the budget itself is reported, not gated.
    expect(median).toBeLessThan(50);
  });
});