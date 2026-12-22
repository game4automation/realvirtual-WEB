// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Document, NodeIO } from '@gltf-transform/core';
import { generateKeyPairSync } from 'node:crypto';
import { linkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compressGlbBytes, DEFAULT_DRACO_OPTIONS, getIO, hasDraco } from '../scripts/compress-glb.mjs';
import { sha256Buffer } from '../scripts/lib/rv-hash.mjs';
import { compressStagedGlbs, PUBLISH_DRACO_OPTIONS, reportPublishDraco, stampProjectDocumentRows } from '../scripts/lib/rv-publish-draco.mjs';
import type { PublishDracoChannelDefault } from '../scripts/lib/rv-publish-draco.mjs';
import { signGlbBytes } from '../scripts/rv-sign-glb.mjs';

vi.mock('../scripts/compress-glb.mjs', async importOriginal => {
  const original = await importOriginal<typeof import('../scripts/compress-glb.mjs')>();
  return {
    ...original,
    compressGlbBytes: vi.fn(original.compressGlbBytes),
    getIO: vi.fn(original.getIO),
  };
});

const THRESHOLD = 1024;
const ACCEPTED_CHANNEL_DEFAULT = Object.freeze({ demo: true, hosted: true, delivery: false });

function expectNoCompression() {
  expect(compressGlbBytes).not.toHaveBeenCalled();
  expect(getIO).not.toHaveBeenCalled();
}

let dir: string;
let rawFixture: Buffer;
let compressed: Buffer;
beforeAll(async () => {
  const document = new Document();
  const buffer = document.createBuffer();
  // The off-grid centre survives the publish profile but fails coarse quantisation.
  const position = document.createAccessor().setType('VEC3')
    .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0.37, 0.41, 0])).setBuffer(buffer);
  const normal = document.createAccessor().setType('VEC3')
    .setArray(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1])).setBuffer(buffer);
  const uv = document.createAccessor().setType('VEC2')
    .setArray(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1, 0.37, 0.41])).setBuffer(buffer);
  const indices = document.createAccessor().setType('SCALAR')
    .setArray(new Uint16Array([0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4])).setBuffer(buffer);
  const material = document.createMaterial('Synthetic material').setBaseColorFactor([0.2, 0.4, 0.6, 1]);
  const primitive = document.createPrimitive().setAttribute('POSITION', position).setAttribute('NORMAL', normal)
    .setAttribute('TEXCOORD_0', uv).setIndices(indices).setMaterial(material);
  const mesh = document.createMesh('Synthetic panel').addPrimitive(primitive);
  const node = document.createNode('Panel').setMesh(mesh).setExtras({ fixture: 'publish-draco' });
  document.createScene('Synthetic scene').addChild(node);
  rawFixture = Buffer.from(await new NodeIO().writeBinary(document));
  expect(rawFixture.length).toBeGreaterThan(THRESHOLD);
  expect(rawFixture.length).toBeLessThan(8 * 1024);
  compressed = (await compressGlbBytes(rawFixture, { dracoOptions: PUBLISH_DRACO_OPTIONS })).bytes;
});
beforeEach(() => {
  vi.mocked(compressGlbBytes).mockClear();
  vi.mocked(getIO).mockClear();
  dir = mkdtempSync(join(tmpdir(), 'rv-publish-draco-'));
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function stage(name: string, bytes: Uint8Array, projectCompress?: string, docCompress?: boolean) {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'model.glb'), bytes);
  const manifest = JSON.stringify({ settings: { compress: projectCompress }, documents: [
    { id: 'doc_model', path: 'model.glb', compress: docCompress, sha256: 'source-hash', sizeBytes: 1, custom: { keep: true } },
  ] }, null, 2) + '\n';
  writeFileSync(join(root, 'project.json'), manifest);
  return { root, glb: join(root, 'model.glb'), manifest: join(root, 'project.json'), manifestText: manifest };
}

describe('publish Draco core (plan-2469, 9.1)', () => {
  it('uses the publish profile without changing the manual CLI profile', () => {
    expect(DEFAULT_DRACO_OPTIONS.quantizeTexcoord).toBe(12);
    expect(PUBLISH_DRACO_OPTIONS).toEqual({ ...DEFAULT_DRACO_OPTIONS, quantizeTexcoord: 14 });
    expect(Object.isFrozen(PUBLISH_DRACO_OPTIONS)).toBe(true);
  });

  it('leaves small documents raw and reports the active setting and hashes', async () => {
    const staged = stage('small', rawFixture, 'on');
    const [report] = await compressStagedGlbs(staged.root, { channel: 'demo', thresholdBytes: rawFixture.length + 1 });
    expect(report).toMatchObject({ decision: 'raw', source: 'project', reason: 'below-threshold', rawBytes: rawFixture.length,
      dracoBytes: null, rawSha256: sha256Buffer(rawFixture), sha256: sha256Buffer(rawFixture), cacheHit: false });
    expect(report.settingsHash).toMatch(/^[a-f0-9]{64}$/);
    expect(readFileSync(staged.glb)).toEqual(rawFixture);
    expect(readFileSync(staged.manifest, 'utf8')).toBe(staged.manifestText);
    expectNoCompression();
  });

  it('compresses above-threshold staged documents and never stamps project rows', async () => {
    const raw = rawFixture;
    const staged = stage('large', raw);
    const cacheDir = join(dir, 'cache');
    const [report] = await compressStagedGlbs(staged.root, { channel: 'hosted', channelDefault: ACCEPTED_CHANNEL_DEFAULT, thresholdBytes: THRESHOLD, cacheDir });
    expect(compressGlbBytes).toHaveBeenCalledOnce();
    expect(getIO).toHaveBeenCalled();
    const bytes = readFileSync(staged.glb);
    expect(hasDraco(bytes)).toBe(true);
    expect(report).toMatchObject({ decision: 'draco', source: 'channel-default', rawBytes: raw.length,
      dracoBytes: bytes.length, rawSha256: sha256Buffer(raw), sha256: sha256Buffer(bytes), tolerance: { ok: true } });
    expect(report.reason).toBeUndefined();
    expect(readdirSync(cacheDir)).toEqual([`${report.rawSha256}-${report.settingsHash}.glb`]);
    expect(readFileSync(staged.manifest, 'utf8')).toBe(staged.manifestText);
  });

  it.each(['demo', 'hosted', 'delivery'] as const)('keeps above-threshold %s bytes raw with the shipped default and reports why', async channel => {
    const staged = stage(channel, rawFixture);
    const reports = await compressStagedGlbs(staged.root, { channel, thresholdBytes: THRESHOLD });
    expect(reports).toMatchObject([{ decision: 'raw', source: 'channel-default', reason: 'channel-default-off',
      rawBytes: rawFixture.length, dracoBytes: null, rawSha256: sha256Buffer(rawFixture), sha256: sha256Buffer(rawFixture), cacheHit: false }]);
    expect(readFileSync(staged.glb)).toEqual(rawFixture);
    expect(readFileSync(staged.manifest, 'utf8')).toBe(staged.manifestText);
    const log = vi.fn();
    reportPublishDraco(reports, log);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('raw | channel-default | channel-default-off'));
    expectNoCompression();
  });

  it('never re-encodes already-Draco input, even when on and above the threshold', async () => {
    const raw = compressed;
    const staged = stage('already', raw, 'on');
    const [report] = await compressStagedGlbs(staged.root, { channel: 'demo', cli: true, thresholdBytes: raw.length - 1 });
    expect(report).toMatchObject({ decision: 'raw', source: 'cli', reason: 'already-draco' });
    expect(readFileSync(staged.glb)).toEqual(raw);
    expectNoCompression();
  });

  it('keeps delivery bytes raw by default and honours a document opt-out over CLI', async () => {
    const raw = rawFixture;
    const delivery = stage('delivery', raw);
    expect((await compressStagedGlbs(delivery.root, { channel: 'delivery', thresholdBytes: THRESHOLD }))[0])
      .toMatchObject({ decision: 'raw', source: 'channel-default', reason: 'channel-default-off' });
    const optedOut = stage('opted-out', raw, 'on', false);
    expect((await compressStagedGlbs(optedOut.root, { channel: 'demo', cli: true, thresholdBytes: THRESHOLD }))[0])
      .toMatchObject({ decision: 'raw', source: 'document', reason: 'opt-out' });
    expect(readFileSync(delivery.glb)).toEqual(raw);
    expect(readFileSync(optedOut.glb)).toEqual(raw);
    expectNoCompression();
  });

  it('reuses verified cache bytes exactly for another staging copy of the same source', async () => {
    const raw = rawFixture;
    const first = stage('first', raw), second = stage('second', raw);
    const ctx = { channel: 'demo' as const, cli: true, thresholdBytes: THRESHOLD, cacheDir: join(dir, 'cache') };
    const [a] = await compressStagedGlbs(first.root, ctx);
    const [b] = await compressStagedGlbs(second.root, ctx);
    expect(compressGlbBytes).toHaveBeenCalledOnce();
    expect(a.cacheHit).toBe(false);
    expect(b.cacheHit).toBe(true);
    expect(b.settingsHash).toBe(a.settingsHash);
    expect(b.sha256).toBe(a.sha256);
    expect(readFileSync(second.glb)).toEqual(readFileSync(first.glb));
  });

  it('produces byte-identical output for two uncached encodes with the same profile', async () => {
    const first = await compressGlbBytes(rawFixture, { dracoOptions: PUBLISH_DRACO_OPTIONS });
    const second = await compressGlbBytes(rawFixture, { dracoOptions: PUBLISH_DRACO_OPTIONS });
    // If a future codec loses determinism, this fails visibly. The separate
    // cache test still pins byte stability for repeat publishing.
    expect(second.bytes).toEqual(first.bytes);
  });

  it('rejects corrupt cache bytes and regenerates the verified output', async () => {
    const raw = rawFixture;
    const first = stage('cached', raw), second = stage('retry', raw);
    const ctx = { channel: 'demo' as const, cli: true, thresholdBytes: THRESHOLD, cacheDir: join(dir, 'cache') };
    const [a] = await compressStagedGlbs(first.root, ctx);
    writeFileSync(join(ctx.cacheDir, `${a.rawSha256}-${a.settingsHash}.glb`), 'corrupted');
    const warnings: string[] = [];
    const [b] = await compressStagedGlbs(second.root, { ...ctx, warn: message => warnings.push(message) });
    expect(b).toMatchObject({ decision: 'draco', cacheHit: false, tolerance: { ok: true } });
    expect(warnings.join(';')).toMatch(/invalid Draco cache/);
    expect(readFileSync(second.glb)).toEqual(readFileSync(first.glb));
  });

  it('keeps raw bytes, warns, and does not cache when a coarse profile exceeds tolerance', async () => {
    const raw = rawFixture;
    const staged = stage('coarse', raw);
    const warnings: string[] = [];
    const cacheDir = join(dir, 'cache');
    mkdirSync(cacheDir);
    const [report] = await compressStagedGlbs(staged.root, { channel: 'demo', cli: true, thresholdBytes: THRESHOLD, cacheDir,
      dracoOptions: { quantizePosition: 4, quantizeNormal: 4, quantizeTexcoord: 4 }, warn: message => warnings.push(message) });
    expect(report).toMatchObject({ decision: 'raw', source: 'cli', reason: 'tolerance',
      sha256: sha256Buffer(raw), tolerance: { ok: false } });
    expect(warnings.join('\n')).toMatch(/tolerance failed.*keeping raw/i);
    expect(report.tolerance!.findings.length).toBeGreaterThan(0);
    expect(readFileSync(staged.glb)).toEqual(raw);
    expect(readdirSync(cacheDir)).toEqual([]);
  });

  it('refuses signed input before considering cached output', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    const signed = signGlbBytes(rawFixture, { privateKey, customerCert: null });
    const staged = stage('signed', signed);
    const ctx = { channel: 'demo' as const, cli: true, thresholdBytes: THRESHOLD, cacheDir: join(dir, 'cache') };
    const [rawReport] = await compressStagedGlbs(staged.root, { ...ctx, thresholdBytes: signed.length + 1 });
    mkdirSync(ctx.cacheDir);
    writeFileSync(join(ctx.cacheDir, `${rawReport.rawSha256}-${rawReport.settingsHash}.glb`), compressed);
    await expect(compressStagedGlbs(staged.root, ctx)).rejects.toThrow(/signed GLB/);
    expect(readFileSync(staged.glb)).toEqual(signed);
    expectNoCompression();
  });

  it('never transforms unlisted GLBs and rejects rows escaping staging', async () => {
    const staged = stage('owned', rawFixture, undefined, false);
    const unlisted = rawFixture;
    const ctx = { channel: 'demo' as const, cli: true, thresholdBytes: THRESHOLD };
    writeFileSync(join(staged.root, 'unlisted.glb'), unlisted);
    expect(await compressStagedGlbs(staged.root, ctx))
      .toMatchObject([{ decision: 'raw', source: 'document', reason: 'opt-out' }]);
    expect(readFileSync(join(staged.root, 'unlisted.glb'))).toEqual(unlisted);
    const outside = join(dir, 'outside.glb');
    writeFileSync(outside, unlisted);
    writeFileSync(staged.manifest, JSON.stringify({ documents: [{ id: 'escape', path: '../outside.glb' }] }));
    await expect(compressStagedGlbs(staged.root, ctx)).rejects.toThrow(/leaves staging/);
    expect(readFileSync(outside)).toEqual(unlisted);
    expectNoCompression();
  });

  it('rejects invalid thresholds even when staging has no documents', async () => {
    for (const thresholdBytes of [-1, NaN, Infinity, -Infinity, null, '1024', true]) {
      await expect(compressStagedGlbs(dir, { channel: 'demo', thresholdBytes: thresholdBytes as number }))
        .rejects.toThrow(/thresholdBytes/);
    }
    expectNoCompression();
  });

  it('rejects an invalid channel map even when staging has no documents', async () => {
    await expect(compressStagedGlbs(dir, { channel: 'demo', channelDefault: { demo: true } as PublishDracoChannelDefault }))
      .rejects.toThrow(/channelDefault/);
    expectNoCompression();
  });
});

describe('tolerant staged document enumeration (plan-2469)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([undefined, null, {}, 'legacy'])('warns and skips a manifest without a documents array (%j)', async documents => {
    const legacy = stage('legacy', rawFixture);
    const text = JSON.stringify({ documents }) + '\n';
    writeFileSync(legacy.manifest, text);
    const valid = stage('valid', rawFixture);
    const warn = vi.fn();
    expect(await compressStagedGlbs(dir, { channel: 'demo', warn }))
      .toMatchObject([{ documentId: 'doc_model', path: 'valid/model.glb' }]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(`${legacy.manifest}: skipping (no-documents)`);
    const stampWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(stampProjectDocumentRows(dir)).toEqual([{ path: 'valid/model.glb', documentId: 'doc_model',
      sha256: sha256Buffer(readFileSync(valid.glb)), sizeBytes: rawFixture.length }]);
    expect(stampWarn).toHaveBeenCalledExactlyOnceWith(`${legacy.manifest}: skipping (no-documents)`);
    expect(readFileSync(legacy.manifest, 'utf8')).toBe(text);
    expect(readFileSync(legacy.glb)).toEqual(rawFixture);
    expectNoCompression();
  });

  it.each([
    null, {}, { path: 'model.glb' }, { id: '', path: 'model.glb' }, { id: 7, path: 'model.glb' },
    { id: 'legacy' }, { id: 'legacy', path: 7 }, { id: 'legacy', type: 'glb', path: 'models/model.bin' },
  ])('warns and skips a non-GLB row (%j), preserving it while stamping valid rows', async invalid => {
    const staged = stage('mixed', rawFixture);
    const project = JSON.parse(staged.manifestText);
    project.documents.unshift(invalid);
    const text = JSON.stringify(project) + '\n';
    writeFileSync(staged.manifest, text);
    const warn = vi.fn();
    expect(await compressStagedGlbs(staged.root, { channel: 'demo', warn }))
      .toMatchObject([{ documentId: 'doc_model', reason: 'channel-default-off' }]);
    const warning = `${staged.manifest} documents[0]: skipping (not-a-glb-row)`;
    expect(warn).toHaveBeenCalledExactlyOnceWith(warning);
    expect(readFileSync(staged.manifest, 'utf8')).toBe(text);
    const stampWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(stampProjectDocumentRows(staged.root)).toEqual([{ path: 'model.glb', documentId: 'doc_model',
      sha256: sha256Buffer(rawFixture), sizeBytes: rawFixture.length }]);
    expect(stampWarn).toHaveBeenCalledExactlyOnceWith(warning);
    const rows = JSON.parse(readFileSync(staged.manifest, 'utf8')).documents;
    expect(rows[0]).toEqual(invalid);
    expect(rows[1]).toMatchObject({ id: 'doc_model', sha256: sha256Buffer(rawFixture), sizeBytes: rawFixture.length });
    expect(readFileSync(staged.glb)).toEqual(rawFixture);
    expectNoCompression();
  });

  it('warns on duplicate IDs and uses only the first row for compression and stamping', async () => {
    const staged = stage('duplicates', rawFixture, 'on', false);
    const duplicate = { id: 'doc_model', path: 'other.glb', compress: true, sha256: 'duplicate-hash', sizeBytes: 1 };
    const otherBytes = Buffer.from('leave duplicate bytes alone');
    writeFileSync(join(staged.root, 'other.glb'), otherBytes);
    const project = JSON.parse(staged.manifestText);
    project.documents.push(duplicate);
    writeFileSync(staged.manifest, JSON.stringify(project));
    const before = readFileSync(staged.manifest, 'utf8');
    const warn = vi.fn();
    expect(await compressStagedGlbs(staged.root, { channel: 'demo', cli: true, thresholdBytes: THRESHOLD, warn }))
      .toMatchObject([{ documentId: 'doc_model', path: 'model.glb', reason: 'opt-out' }]);
    const warning = `${staged.manifest} documents[1]: skipping (duplicate-row)`;
    expect(warn).toHaveBeenCalledExactlyOnceWith(warning);
    expect(readFileSync(staged.manifest, 'utf8')).toBe(before);
    const stampWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(stampProjectDocumentRows(staged.root)).toEqual([{ path: 'model.glb', documentId: 'doc_model',
      sha256: sha256Buffer(rawFixture), sizeBytes: rawFixture.length }]);
    expect(stampWarn).toHaveBeenCalledExactlyOnceWith(warning);
    expect(JSON.parse(readFileSync(staged.manifest, 'utf8')).documents[1]).toEqual(duplicate);
    expect(readFileSync(staged.glb)).toEqual(rawFixture);
    expect(readFileSync(join(staged.root, 'other.glb'))).toEqual(otherBytes);
    expectNoCompression();
  });

  it.each(['legacy.bin', 'absent/model.glb'])('keeps an incomplete first row authoritative over a duplicate (%s)', async path => {
    const staged = stage('incomplete-first', rawFixture);
    const first = { id: 'doc_model', path, sha256: 'first-hash' };
    const project = JSON.parse(staged.manifestText);
    project.documents.unshift(first);
    const text = JSON.stringify(project);
    writeFileSync(staged.manifest, text);
    const warn = vi.fn();
    expect(await compressStagedGlbs(staged.root, { channel: 'demo', warn })).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenNthCalledWith(1, `${staged.manifest} documents[0]: skipping (${path.endsWith('.glb') ? 'missing-file' : 'not-a-glb-row'})`);
    expect(warn).toHaveBeenNthCalledWith(2, `${staged.manifest} documents[1]: skipping (duplicate-row)`);
    const stampWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(stampProjectDocumentRows(staged.root)).toEqual([]);
    expect(stampWarn.mock.calls).toEqual(warn.mock.calls);
    expect(readFileSync(staged.manifest, 'utf8')).toBe(text);
    expect(readFileSync(staged.glb)).toEqual(rawFixture);
    expectNoCompression();
  });

  it('warns and skips a missing GLB while continuing with existing documents', async () => {
    const staged = stage('missing', rawFixture);
    const missing = { id: 'missing', path: 'absent/model.glb', sha256: 'missing-hash', sizeBytes: 7 };
    const project = JSON.parse(staged.manifestText);
    project.documents.unshift(missing);
    const text = JSON.stringify(project);
    writeFileSync(staged.manifest, text);
    const warn = vi.fn();
    expect(await compressStagedGlbs(staged.root, { channel: 'demo', warn }))
      .toMatchObject([{ documentId: 'doc_model', reason: 'channel-default-off' }]);
    const warning = `${staged.manifest} documents[0]: skipping (missing-file)`;
    expect(warn).toHaveBeenCalledExactlyOnceWith(warning);
    expect(readFileSync(staged.manifest, 'utf8')).toBe(text);
    const stampWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(stampProjectDocumentRows(staged.root)).toEqual([{ path: 'model.glb', documentId: 'doc_model',
      sha256: sha256Buffer(rawFixture), sizeBytes: rawFixture.length }]);
    expect(stampWarn).toHaveBeenCalledExactlyOnceWith(warning);
    expect(JSON.parse(readFileSync(staged.manifest, 'utf8')).documents[0]).toEqual(missing);
    expect(readFileSync(staged.glb)).toEqual(rawFixture);
    expectNoCompression();
  });

  it.each(['escape', 'missing-escape', 'root-symlink', 'nested-symlink', 'glb-hardlink', 'manifest-hardlink'])
    ('still rejects unsafe staging (%s) before compression or stamping, even with defaults off', async kind => {
      const staged = stage('unsafe', rawFixture);
      let stagingRoot = staged.root;
      let error: RegExp;
      if (kind === 'escape' || kind === 'missing-escape') {
        if (kind === 'escape') writeFileSync(join(dir, 'outside.glb'), rawFixture);
        writeFileSync(staged.manifest, JSON.stringify({ documents: [{ id: 'escape', path: '../outside.glb' }] }));
        error = /leaves staging/;
      } else if (kind === 'root-symlink' || kind === 'nested-symlink') {
        const target = kind === 'root-symlink' ? staged.root : join(staged.root, 'target');
        if (kind === 'nested-symlink') mkdirSync(target);
        const link = kind === 'root-symlink' ? join(dir, 'alias') : join(staged.root, 'linked');
        symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
        if (kind === 'root-symlink') stagingRoot = link;
        error = /symlink/i;
      } else {
        const target = kind === 'glb-hardlink' ? staged.glb : staged.manifest;
        linkSync(target, join(dir, 'hardlink'));
        error = kind === 'glb-hardlink' ? /Hard-linked staging GLB/ : /Hard-linked staging manifest/;
      }
      const before = readFileSync(staged.manifest, 'utf8');
      await expect(compressStagedGlbs(stagingRoot, { channel: 'demo' })).rejects.toThrow(error);
      expect(() => stampProjectDocumentRows(stagingRoot)).toThrow(error);
      expect(readFileSync(staged.manifest, 'utf8')).toBe(before);
      expect(readFileSync(staged.glb)).toEqual(rawFixture);
      expectNoCompression();
    });
});

describe('stamp project rows after signing (plan-2469)', () => {
  it('stamps signed plaintext in every staged project, including libraries, leaving the source untouched', () => {
    const source = stage('source', rawFixture);
    const staging = stage('staging', rawFixture);
    const library = stage('staging/library/components', rawFixture);
    const { privateKey } = generateKeyPairSync('ed25519');
    const signed = signGlbBytes(rawFixture, { privateKey, customerCert: null });
    writeFileSync(staging.glb, signed);
    writeFileSync(library.glb, signed);
    const beforeKeys = Object.keys(JSON.parse(staging.manifestText).documents[0]);
    const results = stampProjectDocumentRows(staging.root);
    expect(results).toHaveLength(2);
    for (const staged of [staging, library]) {
      const text = readFileSync(staged.manifest, 'utf8');
      const row = JSON.parse(text).documents[0];
      expect(row.sha256).toBe(sha256Buffer(readFileSync(staged.glb)));
      expect(row.sizeBytes).toBe(signed.length);
      expect(row.custom).toEqual({ keep: true });
      expect(Object.keys(row).filter(key => key !== 'mtimeMs')).toEqual(beforeKeys);
      expect(text.endsWith('\n')).toBe(true);
    }
    expect(readFileSync(source.glb)).toEqual(rawFixture);
    expect(readFileSync(source.manifest, 'utf8')).toBe(source.manifestText);
  });
});
