// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BunnyClient, collectLocalFiles, selectFilesToUpload } from '../scripts/_bunny-lib.mjs';
import { catalogHashDiff, deployPrivate, publishPrivateBuild, uploadDirectory } from '../scripts/bunny-deploy.mjs';
import { main as publishProject } from '../scripts/publish-project.mjs';
import { ONLINE_LIBRARY, trimProjectLibraries } from '../scripts/lib/rv-library-trim.mjs';
import { glbWithNodeExtras } from './fixtures/library-trim/library-trim-fixture';
// @ts-expect-error - the staging entry is intentionally outside the declared CLI surface.
import { deployPublic } from '../scripts/bunny-deploy.mjs';
import { reportHashPreview, verifyPublishedDocuments } from '../scripts/lib/deploy-document-integrity.mjs';
import { newProject } from '../src/core/project/rv-project-types';

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const next = Buffer.from('new model'), old = Buffer.from('old model');
const manifest = (hash = sha(next)) => JSON.stringify({ schemaVersion: 2, id: 'prj_sample', code: 'sample', name: 'Sample',
  documents: [{ id: 'doc_model', type: 'glb', path: 'models/model.bin', sha256: hash }] });
const cfg = { region: 'storage.invalid', storageZone: 'zone', storageKey: 'key', accountKey: '', pullZoneId: '',
  remotePath: 'dev', googleAnalyticsId: '', newsApiUrl: '' };
let root: string;
const put = (rel: string, bytes: string | Buffer) => {
  const path = join(root, rel); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rv-deploy-integrity-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubEnv('RV_SIGN_PRIVATE_KEY', ''); vi.stubEnv('RV_SEO', '0');
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('manifest hash upload selection', () => {
  it.each(['p', 'projects/sample', 'demo-realvirtual', 'library', 'p/libraries/shared'])('forces equal-size changed documents at %s', async (prefix) => {
    put(`${prefix}/project.json`, manifest()); put(`${prefix}/models/model.bin`, next);
    put('assets/plain.bin', next);
    const getFileIfExists = vi.fn(async () => Buffer.from(manifest(sha(old))));
    const forced = await catalogHashDiff({ getFileIfExists }, root, 'dev');
    const client = { listRecursive: async () => collectLocalFiles(root).map((file) => ({ rel: file.rel, size: file.size })),
      putFile: vi.fn(async () => {}), deleteFile: async () => {} };
    await uploadDirectory(client, root, 'dev', { force: false, dryRun: false, alwaysUploadGlbs: false, alwaysUploadRel: forced });
    expect(getFileIfExists).toHaveBeenCalledExactlyOnceWith(`dev/${prefix}/project.json`);
    expect(client.putFile.mock.calls.map((call: unknown[]) => call[1])).toContain(`dev/${prefix}/models/model.bin`);
    expect(client.putFile.mock.calls.map((call: unknown[]) => call[1])).not.toContain('dev/assets/plain.bin');
  });
  it('skips equal-size documents with the same live hash and retains the size rule for assets', async () => {
    put('p/project.json', manifest()); put('p/models/model.bin', next); put('assets/plain.bin', next);
    const forced = await catalogHashDiff({ getFileIfExists: async () => Buffer.from(manifest()) }, root, 'dev');
    const files = collectLocalFiles(root);
    const selected = selectFilesToUpload(files, new Map(files.map((file) => [file.rel, file.size])), { alwaysUploadRel: forced });
    expect([...forced]).toEqual([]);
    expect(selected.map((file) => file.rel)).toEqual(['p/project.json']);
    expect(selectFilesToUpload(files, new Map(), { force: true })).toEqual(files);
  });
  it.each(['missing', 'unreadable', 'invalid JSON', 'no hash'])('forces documents when the live manifest is %s', async (mode) => {
    put('p/project.json', manifest()); put('p/models/model.bin', next);
    const forced = await catalogHashDiff({ getFileIfExists: async () => {
      if (mode === 'unreadable') throw new Error('unavailable');
      if (mode === 'missing') return null;
      return Buffer.from(mode === 'invalid JSON' ? 'broken' : manifest().replace(/,"sha256":"[^"]+"/, ''));
    } }, root, 'dev');
    expect([...forced]).toEqual(['p/models/model.bin']);
  });
  it('reports exact forced paths in a dry-run preview without writing source files', async () => {
    put('public/demo-realvirtual/project.json', manifest()); put('public/demo-realvirtual/models/model.bin', next);
    const before = readFileSync(join(root, 'public/demo-realvirtual/project.json'));
    const report = vi.fn();
    await reportHashPreview({ getFileIfExists: async () => Buffer.from(manifest(sha(old))) },
      { coreRoot: root, distDir: join(root, 'dist') }, 'dev', { report });
    expect(report).toHaveBeenCalledWith(expect.stringContaining('would force demo-realvirtual/models/model.bin'));
    expect(readFileSync(join(root, 'public/demo-realvirtual/project.json'))).toEqual(before);
  });
});

describe('live staged-document verification', () => {
  it('streams every document and retries stale bytes before accepting the staged hash', async () => {
    put('p/project.json', manifest()); put('p/models/model.bin', next);
    let requests = 0;
    const sleep = vi.fn(async () => {});
    const fetchImpl: typeof fetch = async () => {
      const bytes = requests++ === 0 ? old : next;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(bytes.subarray(0, 3)); controller.enqueue(bytes.subarray(3)); controller.close();
      } }));
    };
    expect(await verifyPublishedDocuments({ distDir: root, baseUrl: 'https://site.invalid/dev/', fetchImpl, sleep }))
      .toEqual(['p/models/model.bin']);
    expect(requests).toBe(2); expect(sleep).toHaveBeenCalledWith(2000);
  });
  it('hashes staged encrypted bytes rather than the plaintext manifest hash', async () => {
    put('p/project.json', manifest(sha('plaintext'))); put('p/models/model.bin', next);
    await expect(verifyPublishedDocuments({ distDir: root, baseUrl: 'https://site.invalid/',
      fetchImpl: async () => new Response(next), sleep: async () => {} })).resolves.toEqual(['p/models/model.bin']);
  });
  it('fails with the file, expected hash and received hash after a bounded retry', async () => {
    put('p/project.json', manifest()); put('p/models/model.bin', next);
    const fetchImpl = vi.fn(async () => new Response(old));
    await expect(verifyPublishedDocuments({ distDir: root, baseUrl: 'https://site.invalid/', fetchImpl, sleep: async () => {} }))
      .rejects.toThrow(`p/models/model.bin: expected SHA-256 ${sha(next)}, received ${sha(old)}`);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });
  it.each([true, false])('public deploy verifies live document bytes; equal=%s', async (equal) => {
    put('workspace/core/dist/index.html', '<html></html>');
    put('workspace/core/dist/demo-realvirtual/project.json', manifest());
    put('workspace/core/dist/demo-realvirtual/models/model.bin', next);
    const distDir = join(root, 'workspace/core/dist');
    vi.spyOn(BunnyClient.prototype, 'listRecursive').mockResolvedValue([]);
    vi.spyOn(BunnyClient.prototype, 'getFileIfExists').mockResolvedValue(null);
    vi.spyOn(BunnyClient.prototype, 'putFile').mockResolvedValue();
    const runSmoke = vi.fn(async () => ({ status: 'ok' }));
    const operation = deployPublic(cfg, { path: 'dev', skipProbe: true, noSmoke: false }, {
      releaseMarker: null, stageAndBuild: () => ({ workspaceRoot: join(root, 'workspace'), distDir }),
      acquireLock: async () => ({ release: async () => {} }), sleep: async () => {}, reportPhase: () => {}, runSmoke,
      fetchImpl: async () => new Response(equal ? next : old),
    });
    if (equal) { await operation; expect(runSmoke).toHaveBeenCalledOnce(); }
    else { await expect(operation).rejects.toThrow(/demo-realvirtual\/models\/model.bin: expected SHA-256/); expect(runSmoke).not.toHaveBeenCalled(); }
  });
  it.each(['publish:project', 'deploy:private'])('%s republishes a delivered library using its generated local hint', async channel => {
    const code = 'a'.repeat(32);
    const id = ONLINE_LIBRARY.id;
    const projectDir = join(root, 'projects/source');
    put('projects/source/project.json', JSON.stringify({ ...newProject('Source'), kind: 'customer', code,
      documents: [{ id: 'scene', path: 'scene.glb' }] }));
    put('projects/source/scene.glb', Buffer.from(glbWithNodeExtras([{
      AssetReference: { providerId: 'library-projects', sourceId: id, assetId: 'robot' },
    }])));
    put('library/project.json', JSON.stringify({ id, kind: 'library', documents: [{ id: 'robot', path: 'robot.glb' }] }));
    put('library/robot.glb', Buffer.from(glbWithNodeExtras([])));
    trimProjectLibraries(projectDir, { libraries: { [id]: join(root, 'library') } });
    put('dist/index.html', '<html><head></head></html>');
    const uploads = new Map<string, Buffer>();
    const client = { listRecursive: async () => [], getFileIfExists: async () => null, purge: async () => true,
      deleteFile: vi.fn(), putFile: async (bytes: Uint8Array, path: string) => { uploads.set(path, Buffer.from(bytes)); } };
    const fetchImpl: typeof fetch = async url => new Response(new Uint8Array(uploads.get(new URL(String(url)).pathname.slice(1))!));
    if (channel === 'publish:project') {
      await publishProject(['--project', 'Source', '--no-build', '--force'], { root, client, fetchImpl,
        env: { PROJECTS_DIR: dirname(projectDir), BUNNY_STORAGE_ZONE: 'fixture', BUNNY_STORAGE_KEY: 'test' } });
    } else {
      await deployPrivate(cfg, { project: 'Source', projectsDir: dirname(projectDir), force: true, skipProbe: true }, {
        client, fetchImpl, releaseMarker: null, writeLastPublished: vi.fn(),
        prepareHostedDeployment: async () => ({ encryption: null, fragmentB64: null, fragmentInRegister: false, customer: {}, hosted: { mode: 'none' } }),
        stageAndBuild: options => {
          expect(options.onlinePublish).toBe(true);
          const workspaceRoot = join(root, 'workspace');
          cpSync(projectDir, join(workspaceRoot, 'projects/source'), { recursive: true });
          return { workspaceRoot, coreRoot: root, distDir: join(root, 'dist'), dryRun: false, manifest: {} };
        },
      });
    }
    const manifest = JSON.parse(uploads.get(`${code}/p/project.json`)!.toString());
    expect(manifest.libraries).toContainEqual(expect.objectContaining({ projectId: id, hint: `libraries/${id}/project.json` }));
    expect(uploads.has(`${code}/p/libraries/${id}/robot.glb`)).toBe(true);
  });

  it.each(['InitechCollege', 'festo', 'packaging-line', 'demorobotics', 'UR10e-Workcell', 'LaserWelding'])('uploads the hosted project under %s', async code => {
    const kind = ['InitechCollege', 'festo'].includes(code) ? 'customer' : 'demo';
    const project = { ...newProject('Sample'), code, kind };
    put('workspace/projects/source/project.json', JSON.stringify(project));
    put('workspace/core/dist/index.html', '<html><head></head></html>');
    const uploaded: string[] = [];
    const client = { listRecursive: async () => [], purge: async () => true,
      putFile: async (_bytes: Uint8Array, path: string) => { uploaded.push(path); } };
    await publishPrivateBuild(cfg, { force: true, skipProbe: true }, {
      project, projectDir: join(root, 'source'),
      filtered: { workspaceRoot: join(root, 'workspace'), distDir: join(root, 'workspace/core/dist') },
      prepared: { encryption: null, fragmentB64: null, fragmentInRegister: false, customer: {}, hosted: { mode: 'none' } },
    }, { releaseMarker: null, client, sleep: async () => {}, writeLastPublished: vi.fn(),
      fetchImpl: async () => { throw new Error('unexpected fetch'); } });
    expect(uploaded).toContain(`${code}/p/project.json`);
  });

  it.each([true, false])('hosted deploy writes provenance only after purge and live equality=%s', async (equal) => {
    put('source/project.json', manifest());
    put('workspace/projects/source/project.json', manifest());
    put('workspace/core/dist/index.html', '<html></html>');
    put('staged/index.html', '<html></html>'); put('staged/p/project.json', manifest()); put('staged/p/models/model.bin', next);
    const projectDir = join(root, 'source'), before = readFileSync(join(projectDir, 'project.json'));
    const order: string[] = [];
    const writeLastPublished = vi.fn(() => {
      order.push('provenance'); put('source/project.json', JSON.stringify({ provenance: 'verified' }));
    });
    const client = { getFileIfExists: async () => Buffer.from(manifest(sha(old))),
      listRecursive: async () => [], putFile: async () => {}, deleteFile: async () => {},
      purge: async () => { order.push('purge'); return true; } };
    const operation = publishPrivateBuild(cfg, { force: false, noPurge: false, skipProbe: true }, {
      project: { code: 'sample', name: 'Sample' }, projectDir,
      filtered: { workspaceRoot: join(root, 'workspace'), distDir: join(root, 'workspace/core/dist') },
      prepared: { encryption: null, fragmentB64: null, fragmentInRegister: false, customer: {}, hosted: { mode: 'none' } },
    }, { releaseMarker: null, client, stageHostedProject: async () => join(root, 'staged'), sleep: async () => {}, writeLastPublished,
      fetchImpl: async () => { order.push('verify'); return new Response(equal ? next : old); } });
    if (equal) {
      await operation; expect(writeLastPublished).toHaveBeenCalledOnce(); expect(order).toEqual(['purge', 'verify', 'provenance']);
    } else {
      await expect(operation).rejects.toThrow(`p/models/model.bin: expected SHA-256 ${sha(next)}, received ${sha(old)}`);
      expect(writeLastPublished).not.toHaveBeenCalled(); expect(readFileSync(join(projectDir, 'project.json'))).toEqual(before);
      expect(order[0]).toBe('purge');
    }
    expect(existsSync(join(root, 'staged'))).toBe(false);
  });
});
