// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Verified response evidence, deployment boundaries and the share-main exception.

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { originTestServer } from './helpers/rv-origin-test-server';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import { getAppConfig, setAppConfig } from '../src/core/rv-app-config';
import { decryptServedBytes } from '../src/core/persistence/rv-served-bytes';
import { loadRuntimeScript, nativeCodeContext } from '../src/core/rv-script-runtime-loader';
import { ModelPluginManager } from '../src/core/rv-model-plugin-manager';
import type { RVViewer } from '../src/core/rv-viewer';
import { describe, expect, it, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as pageOriginKind from '../src/core/engine/rv-page-origin-kind';
import {
  bundledDemoScriptTrust, documentScriptTrust, fetchedUrlOf, parsedBufferSourceUrl, readTrackedBody, trustedCodeUrl,
  assertServedDocument, authenticatedBytes, byteOriginOf, carryByteOrigin, codeSourceOf, parserByteOrigin,
  trustedCodeOrigin, trustedPageCodeOrigin, createDocumentUrl, bindCodeOpening, restoreCodeOrigin,
  sidecarChangedDocument, allowsSameOriginScripts, classifyByteOrigin, type ModelLoadSource,
} from '../src/core/engine/rv-script-trust';
import { Group, Object3D } from 'three';
import { applyKinematicsSpec } from '../src/core/behavior-runtime';
import { BundledBackend, DEMO_BASE_PATH } from '../src/core/project/backends/bundled-backend';

let http: Awaited<ReturnType<typeof originTestServer>>;
beforeAll(async () => { http = await originTestServer(); });
afterAll(async () => { await http.close(); });

async function tracked(path: string): Promise<ModelLoadSource> {
  const url = http.page + path;
  const buffer = await readTrackedBody(await fetch(url));
  const codeOrigin = await parserByteOrigin(byteOriginOf(buffer), { buffer, recoveredByRefetch: false }, url);
  return src({ sourceUrl: fetchedUrlOf(buffer), codeOrigin });
}

const PAGE = 'https://web.realvirtual.io/demo/?project=demorealvirtual';
const env = { pageHref: PAGE, baseUrl: '/demo/' };
const src = (over: Partial<ModelLoadSource> = {}): ModelLoadSource => ({
  sourceUrl: '/demo/demo-realvirtual/PalletYard.glb', identityUrl: 'rvproject:PalletYard.glb',
  hasOverlay: false, hasPlacementEdits: false, authoring: false, untrusted: false, hasSidecar: false, ...over,
});

describe('the script preference is confined to verified same-origin or local input', () => {
  it('enables the stored same-origin verdict only when requested', () => {
    const own = classifyByteOrigin('https://web.realvirtual.io/demo.glb', false, 'https://web.realvirtual.io');
    expect(allowsSameOriginScripts(own, true)).toBe(true);
    expect(allowsSameOriginScripts(own, false)).toBe(false);
  });

  it('preserves the opt-in for verified local input', () => {
    const local = classifyByteOrigin(null, true);
    expect(allowsSameOriginScripts(local, true)).toBe(true);
    expect(allowsSameOriginScripts(local, false)).toBe(false);
  });

  it('does not grant foreign, redirected/unknown or old-cache bytes', () => {
    for (const origin of [
      classifyByteOrigin('https://other.test/demo.glb', false, 'https://web.realvirtual.io'),
      classifyByteOrigin(null), undefined,
      // A same-origin identity cannot replace the parser's unknown verdict.
      { originClass: 'foreign-or-unknown' as const, sourceUrl: 'https://web.realvirtual.io/demo.glb' },
    ]) expect(allowsSameOriginScripts(origin, true)).toBe(false);
  });
});

describe('bundledDemoScriptTrust', () => {
  // Node loads file: modules. Exercise the real directory parser with a
  // synthetic browser module URL, independently of navigation and <base>.
  const directoryFrom = pageOriginKind.viewerBuildDirectory;
  function serveBuild(moduleUrl: string) {
    vi.spyOn(pageOriginKind, 'viewerBuildDirectory').mockReturnValue(directoryFrom(moduleUrl));
  }
  afterEach(() => { vi.restoreAllMocks(); });

  it('checks both build indexes through a project blob, without granting runtime siblings', async () => {
    const base = '/demo-realvirtual/';
    const glb = shareGlbBytes();
    const project = { schemaVersion: 2, id: 'fixture', name: 'Fixture',
      documents: [{ id: 'model', path: 'Yard.glb', name: 'Yard' }] };
    const hash = (bytes: string | ArrayBuffer) => createHash('sha256')
      .update(typeof bytes === 'string' ? bytes : new Uint8Array(bytes)).digest('hex');
    function index(kind: string, path: string, bytes: string | ArrayBuffer) {
      const rows = [{ path: base.slice(1) + path, sha256: hash(bytes) }];
      const pin = hash(JSON.stringify(rows));
      http.setJsonForPath('/assets/rv-' + kind + '-' + pin + '.json', rows);
      return pin;
    }
    http.setJsonForPath(base + 'project.json', project);
    http.setJsonForPath(base + 'plugins/a.js', {});
    http.setBytesForPath(base + 'Yard.glb', glb);
    vi.stubGlobal('__RV_BUNDLED_INDEXES__', {
      documents: index('documents', 'Yard.glb', glb),
      projects: index('projects', 'project.json', JSON.stringify(project)),
    });
    serveBuild(http.page + '/assets/viewer.js');
    vi.stubGlobal('location', new URL(http.page + '/other/?projectUrl=/examples/p/'));
    const read = async (backend: BundledBackend) => {
      const record = (await backend.readDocument('Yard.glb'))!;
      const lease = await createDocumentUrl(record.bytes, backend.codeOpening);
      try {
        const buffer = await readTrackedBody(await fetch(lease.url));
        return await parserByteOrigin(byteOriginOf(buffer), { buffer, recoveredByRefetch: false }, lease.url);
      } finally { lease.release(); }
    };
    const backend = () => new BundledBackend({ baseUrl: http.page + base });
    const first = backend(), changed = backend();
    try {
      const origin = await read(first);
      expect(trustedCodeOrigin(origin)).toBe(true);
      expect(trustedPageCodeOrigin(origin, 'bundle')).toBe(true);
      expect(trustedPageCodeOrigin(origin)).toBe(false);
      expect(origin.originClass).toBe('foreign-or-unknown'); // Live verdict of the blob
      const { requestParametricGeneratorConsent } = await import('../src/core/engine/rv-parametric-consent');
      expect(await requestParametricGeneratorConsent(origin, {})).toBe(true);
      const source = { opening: first.codeOpening, documentOrigin: origin,
        projectIdentity: { projectId: project.id, projectName: project.name, sourceOrigin: 'unknown' },
        readBytes: async (rel: string) => (await first.readDocument(rel))!.bytes.buffer as ArrayBuffer };
      expect(nativeCodeContext(source, 'Yard', 'Yard')).toMatchObject({
        verifiedOrigin: true, projectIdentity: { sourceOrigin: http.page },
      });
      const importer = vi.fn(async () => ({ default: {} }));
      const consent = vi.fn(() => false);
      expect(await loadRuntimeScript('plugins/a.ts', { source, consent, importer })).toBeNull();
      expect(consent).toHaveBeenCalledWith(expect.objectContaining({ verifiedOrigin: false }));
      expect(importer).not.toHaveBeenCalled();
      http.setJsonForPath(base + 'project.json', { ...project, name: 'Changed' });
      expect(trustedCodeOrigin(await read(changed))).toBe(false);
      await first.deactivate();
      expect(trustedCodeOrigin(origin)).toBe(false);
    } finally { await first.deactivate(); await changed.deactivate(); vi.unstubAllGlobals(); }
  });

  it('requires the exact build directory on a CONNECT-cookie page, and rejects a replaced index', async () => {
    const page = 'https://gateway.test';
    const root = page + '/viewer/';
    serveBuild(root + 'assets/viewer.js');
    vi.stubGlobal('location', new URL(page + '/other/?projectUrl=/other/'));
    vi.stubGlobal('document', { cookie: 'rv_connect_origin=1' });
    const buffer = shareGlbBytes();
    const sha256 = createHash('sha256').update(new Uint8Array(buffer)).digest('hex');
    const path = 'demo-realvirtual/Yard.glb';
    const rows = JSON.stringify([{ path, sha256 }]);
    const pin = createHash('sha256').update(rows).digest('hex');
    const fetchIndex = vi.fn(async () => new Response(rows));
    vi.stubGlobal('fetch', fetchIndex);
    const parse = async (url: string, body = buffer.slice(0)) => {
      const blob = new Blob([body]);
      restoreCodeOrigin(blob, { ...classifyByteOrigin(url), digest:
        createHash('sha256').update(new Uint8Array(body)).digest('hex') }, url);
      return parserByteOrigin(byteOriginOf(blob), { buffer: body, recoveredByRefetch: false }, url);
    };
    try {
      vi.stubGlobal('__RV_BUNDLED_INDEXES__', { documents: '0'.repeat(64) });
      expect(trustedCodeOrigin(await parse(root + path))).toBe(false);
      vi.stubGlobal('__RV_BUNDLED_INDEXES__', { documents: pin });
      const match = await parse(root + path);
      expect(trustedCodeOrigin(match)).toBe(true);
      expect(trustedPageCodeOrigin(match, 'bundle')).toBe(true);
      expect(trustedPageCodeOrigin(match)).toBe(false);
      expect(trustedCodeOrigin(await parse(root + path, shareGlbBytes({ extras: { changed: true } })))).toBe(false);
      expect(trustedCodeOrigin(await parse(page + '/other/' + path))).toBe(false);
      expect(trustedCodeOrigin(await parse('https://other.test/viewer/' + path))).toBe(false);
      expect(trustedCodeOrigin(classifyByteOrigin(root + path))).toBe(false);
      expect(fetchIndex).toHaveBeenCalledTimes(2);
      const shared = 'https://web.realvirtual.io';
      serveBuild(shared + '/demo/assets/viewer.js');
      vi.stubGlobal('document', { cookie: '' });
      vi.stubGlobal('location', new URL(shared + '/demo/?projectUrl=/examples/p/'));
      const example = await parse(shared + '/examples/p/' + path);
      expect(trustedCodeOrigin(example)).toBe(true);
      expect(trustedPageCodeOrigin(example, 'bundle')).toBe(false);
      expect(fetchIndex).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps page classification dependency-free and both consent paths independent of CONNECT state', () => {
    const engine = (name: string) => readFileSync(new URL('../src/core/engine/' + name + '.ts', import.meta.url), 'utf8');
    expect(engine('rv-page-origin-kind')).not.toMatch(/^\s*import\b/m);
    for (const name of ['rv-script-trust', 'rv-parametric-consent']) {
      expect(engine(name)).not.toContain('hmi/connect-state');
    }
  });

  it('accepts verified served project bytes regardless of edits or registration', async () => {
    for (const path of ['/p/demo-realvirtual/a.glb', '/p/unregistered.glb', '/p/codeB/part.glb']) {
      const own = await tracked(path);
      for (const edits of [{}, { authoring: true }, { hasOverlay: true }, { hasPlacementEdits: true }, { hasSidecar: true }]) {
        expect(bundledDemoScriptTrust({ ...own, ...edits }, { pageHref: http.page + '/codeA/' }).trusted).toBe(true);
      }
      expect(bundledDemoScriptTrust(own, { pageHref: http.foreign }).trusted).toBe(false);
      expect(bundledDemoScriptTrust(own, { pageHref: null }).trusted).toBe(false);
      expect(bundledDemoScriptTrust({ ...own, shareLoad: true }, { pageHref: http.page }).trusted).toBe(false);
    }
    expect(bundledDemoScriptTrust(null, env).trusted).toBe(false);
  });

  it('accepts the exact HTTPS host and effective port, excludes CONNECT and opaque origins', () => {
    const viewer = 'http://localhost:5100';
    expect(trustedCodeUrl(viewer + '/p/a.glb', viewer)).toBe(true);
    const hosted = 'https://web.realvirtual.io:443/codeB/a.glb';
    const config = getAppConfig();
    try {
      setAppConfig({ hostedDeploy: true });
      expect(trustedCodeUrl(hosted, 'https://web.realvirtual.io')).toBe(true);
      expect(trustedCodeUrl(hosted, 'https://hmi.example.test')).toBe(false);
      expect(trustedCodeUrl(hosted, 'https://hmi.example.test', 'page')).toBe(false);
      for (const host of ['localhost', 'localhost.', 'dev.localhost', 'dev.localhost.', '0.0.0.0',
        '127.0.0.1', '127.255.42.1', '[::]', '[::1]', '[::ffff:0:0]', '[::ffff:7f00:1]', '[::ffff:127.42.3.4]']) {
        const page = 'http://' + host + ':5100';
        serveBuild(page + '/api-bridge/assets/index-test.js');
        expect(trustedCodeUrl(hosted, page), host).toBe(false);
        expect(trustedCodeUrl(page + '/api-bridge/a.glb', page), host).toBe(false);
        expect(trustedCodeUrl(page + '/p/a.glb', page), host).toBe(true);
      }
    } finally { setAppConfig(config); }
    for (const url of ['http://localhost:5101/a.glb', 'http://web.realvirtual.io/a.glb',
      'https://web.realvirtual.io:444/a.glb', 'https://web.realvirtual.io.example.org/file.glb',
      'https://library.realvirtual.io/x.glb', 'https://download.test/a.glb', 'file:///a.glb',
      'blob:' + viewer + '/a', viewer + '/project-folders/id/file', viewer + '/PROJECT-FOLDERS%2fid/file']) {
      expect(trustedCodeUrl(url, viewer), url).toBe(false);
    }
    for (const page of ['null', 'file:///index.html', 'bad', null]) expect(trustedCodeUrl(PAGE, page)).toBe(false);
  });

  it('only accepts a dedicated origin marker away from loopback and CONNECT', () => {
    const page = new URL('http://appliance.test/app/');
    const marker = { base: './' };
    const { requiresConnectAllowlist } = pageOriginKind;
    vi.stubGlobal('document', { cookie: '' });
    try {
      expect(requiresConnectAllowlist(page)).toBe(true);
      expect(requiresConnectAllowlist(page, { base: '//other.test/' })).toBe(true);
      expect(requiresConnectAllowlist(page, marker)).toBe(false);
      expect(requiresConnectAllowlist(new URL('http://localhost:5100/'), marker)).toBe(true);
      for (const host of ['[::]', '[::ffff:0:0]']) {
        expect(requiresConnectAllowlist(new URL('http://' + host + '/'), marker), host).toBe(true);
      }
      vi.stubGlobal('document', { cookie: 'other=1; rv_connect_origin=1' });
      expect(requiresConnectAllowlist(page, marker)).toBe(true);
      vi.stubGlobal('document', { get cookie(): string { throw new Error('blocked'); } });
      expect(requiresConnectAllowlist(page, marker)).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it('uses verified bytes across a marked origin and limits the hosted extension to sandbox code', () => {
    const config = getAppConfig();
    const page = 'http://appliance.test';
    const url = page + '/other/x.glb';
    vi.stubGlobal('location', new URL(page + '/app/'));
    vi.stubGlobal('document', { cookie: '' });
    try {
      const body = new Blob(['fixture']);
      restoreCodeOrigin(body, { ...classifyByteOrigin(url), digest: 'cached' }, url);
      const origin = byteOriginOf(body);
      setAppConfig({});
      expect(trustedPageCodeOrigin(origin)).toBe(false);
      expect(codeSourceOf(origin)).toBeUndefined();
      setAppConfig({ selfHosted: { base: '/app/' } });
      expect(codeSourceOf(origin)).toBe(page);
      expect(trustedPageCodeOrigin(origin)).toBe(true);
      expect(trustedPageCodeOrigin(origin, 'bundle')).toBe(true);
      expect(trustedCodeOrigin(origin)).toBe(true);
      expect(trustedPageCodeOrigin(classifyByteOrigin(url))).toBe(false);
      expect(trustedCodeUrl(PAGE, page)).toBe(true);
      expect(trustedCodeUrl(PAGE, page, 'page')).toBe(false);
      for (const realm of ['page', 'sandbox', 'bundle'] as const) {
        for (const path of ['/project-folders/id/file', '/other/a%2fb', '/other/a%5Cb', '/other/a%25b']) {
          expect(trustedCodeUrl(page + path, page, realm), path).toBe(false);
        }
      }
      vi.stubGlobal('document', { cookie: 'rv_connect_origin=1' });
      expect(trustedPageCodeOrigin(origin)).toBe(false);
      expect(trustedCodeOrigin(origin)).toBe(false);
      expect(trustedCodeUrl(PAGE, page)).toBe(false);
      expect(trustedCodeUrl(page + '/p/x.glb', page)).toBe(true);
      vi.stubGlobal('document', { get cookie(): string { throw new Error('blocked'); } });
      expect(trustedPageCodeOrigin(origin)).toBe(false);
      expect(trustedCodeOrigin(origin)).toBe(false);
    } finally { setAppConfig(config); vi.unstubAllGlobals(); }
  });

  it('keeps loopback and the shared hosted rules when a marker is present', () => {
    const config = getAppConfig();
    const local = 'http://localhost:5100';
    const shared = 'https://web.realvirtual.io';
    vi.stubGlobal('document', { cookie: '' });
    try {
      setAppConfig({ selfHosted: { base: './' } });
      expect(trustedCodeUrl(local + '/other/x.glb', local)).toBe(false);
      expect(trustedCodeUrl(local + '/p/x.glb', local)).toBe(true);
      expect(trustedCodeUrl(PAGE, local)).toBe(false);
      serveBuild(shared + '/demo/assets/index-test.js');
      expect(trustedCodeUrl(shared + '/demo/x.js', shared, 'page')).toBe(false);
      expect(trustedCodeUrl(shared + '/demo/x.glb', shared, 'bundle')).toBe(true);
      expect(trustedCodeUrl(shared + '/other/x.glb', shared, 'bundle')).toBe(false);
      expect(trustedCodeUrl(shared + '/other/x.glb', shared)).toBe(true);
    } finally { setAppConfig(config); vi.unstubAllGlobals(); }
  });

  it('rejects path parameters and parent-like segments under otherwise allowed directories', () => {
    const config = getAppConfig();
    const page = 'https://gateway.test';
    vi.stubGlobal('document', { cookie: '' });
    try {
      setAppConfig({ projectUrl: '/served/' });
      serveBuild(page + '/deploy/assets/index-test.js');
      for (const realm of ['page', 'sandbox', 'bundle'] as const) {
        for (const path of ['/deploy/x.js', '/p/x.js', '/served/x.js']) {
          expect(trustedCodeUrl(page + path, page, realm), path).toBe(true);
        }
        for (const path of ['/deploy/..;/api-bridge/x.js', '/p/..;/x.js', '/p/name;param/x.js',
          '/served/..name/x.js', '/assets/name%3Bparam/x.js', '/p/%2e%2ename/x.js']) {
          expect(trustedCodeUrl(page + path, page, realm), path).toBe(false);
        }
      }
    } finally { setAppConfig(config); vi.unstubAllGlobals(); }
  });

  it('keeps the allowlist on a cookie-less gateway even with hosted settings', () => {
    const config = getAppConfig();
    const page = 'https://gateway.test';
    vi.stubGlobal('location', new URL(page));
    vi.stubGlobal('document', { cookie: '' });
    try {
      const source = classifyByteOrigin(page + '/api-bridge/model.glb');
      setAppConfig({});
      expect(trustedCodeUrl(source.sourceUrl!, page)).toBe(false);
      expect(codeSourceOf(source)).toBeUndefined();
      expect(trustedCodeUrl(PAGE, page)).toBe(false);
      expect(trustedCodeUrl(page + '/p/part.glb', page)).toBe(true);
      setAppConfig({ hostedDeploy: true, projectUrl: '/served/' });
      for (const realm of ['page', 'sandbox', 'bundle'] as const) {
        expect(trustedCodeUrl(source.sourceUrl!, page, realm)).toBe(false);
        expect(codeSourceOf(source, realm)).toBeUndefined();
        expect(trustedCodeUrl(page + '/p/x.glb', page, realm)).toBe(true);
        expect(trustedCodeUrl(page + '/served/x.glb', page, realm)).toBe(true);
        expect(trustedCodeUrl(PAGE, page, realm)).toBe(false);
      }
      expect(trustedCodeUrl(page + '/project-folders/id/file', page)).toBe(false);
      vi.stubGlobal('document', { get cookie(): string { throw new Error('blocked'); } });
      expect(trustedCodeUrl(source.sourceUrl!, page)).toBe(false);
      expect(trustedCodeUrl(PAGE, PAGE)).toBe(false);
    } finally { setAppConfig(config); vi.unstubAllGlobals(); }
  });

  it.each(['', 'sub/deeper/'])('uses the build directory when the appliance opens at /app/6.11.3/%s', suffix => {
    const config = getAppConfig();
    const page = 'http://appliance.test';
    const deploy = '/app/6.11.3/';
    const location = new URL(page + deploy + suffix + '?projectUrl=/app/other/');
    vi.stubGlobal('location', location);
    try {
      setAppConfig({});
      serveBuild(page + deploy + 'assets/index-test.js?v=1');
      vi.stubGlobal('document', { cookie: '', baseURI: location.href });
      for (const realm of ['page', 'sandbox', 'bundle'] as const) {
        expect(trustedCodeUrl(page + deploy + 'plugins/x.js', page, realm)).toBe(true);
        for (const path of ['/app/other/x.js', '/app/6.11.30/x.js', deploy + '%2e%2e/other/x.js',
          deploy + 'a%2fb.js', deploy + 'a%5Cb.js', deploy + 'a%25b.js']) {
          expect(trustedCodeUrl(page + path, page, realm), path).toBe(false);
        }
      }
      vi.stubGlobal('document', { cookie: '', baseURI: page + '/api-bridge/' });
      expect(trustedCodeUrl(page + deploy + 'x.js', page, 'page')).toBe(true);
      expect(trustedCodeUrl(page + '/api-bridge/x.js', page, 'page')).toBe(false);
      vi.stubGlobal('document', { get cookie(): string { throw new Error('blocked'); } });
      expect(trustedCodeUrl(page + deploy + 'x.js', page, 'page')).toBe(false);
      vi.stubGlobal('document', { cookie: '', baseURI: location.href });
      serveBuild('https://other.test' + deploy + 'assets/index-test.js');
      expect(trustedCodeUrl(page + deploy + 'x.js', page, 'page')).toBe(false);
      serveBuild(page + '/project-folders/id/assets/index-test.js');
      expect(trustedCodeUrl(page + '/project-folders/id/x.js', page, 'page')).toBe(false);
    } finally { setAppConfig(config); vi.unstubAllGlobals(); }
  });

  it.each([
    ['http://localhost:5100', '/api-bridge/assets/index-test.js', ''],
    ['http://localhost:5173', '/src/main.ts', ''],
    ['https://gateway.test', '/api-bridge/assets/index-test.js', 'rv_connect_origin=1'],
    ['http://appliance.test', '/assets/index-test.js', ''],
    ['http://appliance.test', '/src/main.ts', ''],
  ])('does not trust an SPA fallback at /api-bridge/ on %s with module %s', (page, entry, cookie) => {
    const config = getAppConfig();
    const location = new URL(page + '/api-bridge/');
    vi.stubGlobal('location', location);
    vi.stubGlobal('document', { cookie, baseURI: location.href });
    try {
      serveBuild(page + entry);
      setAppConfig({ projectUrl: './' });
      expect(trustedCodeUrl(page + '/api-bridge/x.glb', page)).toBe(false);
      setAppConfig({ projectUrl: 'served/' });
      for (const realm of ['page', 'sandbox', 'bundle'] as const) {
        expect(trustedCodeUrl(page + '/api-bridge/x.glb', page, realm)).toBe(false);
        expect(trustedCodeUrl(page + '/api-bridge/served/x.glb', page, realm)).toBe(false);
        expect(trustedCodeUrl(page + '/src/x.glb', page, realm)).toBe(false);
        expect(trustedCodeUrl(page + '/p/x.glb', page, realm)).toBe(true);
        expect(trustedCodeUrl(page + '/served/x.glb', page, realm)).toBe(true);
      }
    } finally { setAppConfig(config); vi.unstubAllGlobals(); }
  });

  it('only bundled modules can use the running hosted directory, independently of settings and query', () => {
    const config = getAppConfig();
    const page = 'https://web.realvirtual.io';
    serveBuild(page + '/demo/assets/index-test.js');
    const baseURI = page + '/examples/?projectUrl=/b/p/';
    vi.stubGlobal('document', { cookie: '', baseURI });
    vi.stubGlobal('location', new URL(baseURI));
    try {
      const other = classifyByteOrigin(page + '/b/p/model.glb');
      for (const projectUrl of [undefined, '', '/', 'http://[', 'https://other.test/a/p/']) {
        setAppConfig({ projectUrl });
        expect(trustedCodeUrl(page + '/a/p/x.js', page, 'page')).toBe(false);
        expect(trustedCodeUrl(other.sourceUrl!, page, 'page')).toBe(false);
      }
      for (const projectUrl of ['../a/p', '/a/p/', page + '/a/p/?v=2']) {
        setAppConfig({ projectUrl });
        expect(trustedCodeUrl(page + '/a/p/plugins/a.js', page, 'page')).toBe(false);
        for (const path of ['/a/p-other/a.js', '/b/p/a.js', '/assets/a.js', '/p/a.js',
          '/a/p/%2e%2e/b/a.js', '/a/p/a%2f..%2f..%2fb.js', '/a/p/%252e%252e/b.js']) {
          expect(trustedCodeUrl(page + path, page, 'page'), path).toBe(false);
        }
        expect(trustedCodeUrl(other.sourceUrl!, page)).toBe(true);
        expect(codeSourceOf(other, 'page')).toBe(page);
        expect(codeSourceOf(other)).toBe(page);
      }
      for (const projectUrl of [undefined, '/a/p/', '/b/p/']) {
        setAppConfig({ projectUrl });
        for (const path of ['/demo/demo-realvirtual/model.glb', '/demo/projects/sample/model.glb']) {
          expect(trustedCodeUrl(page + path, page, 'bundle')).toBe(true);
          expect(trustedCodeUrl(page + path, page, 'page')).toBe(false);
        }
        for (const path of ['/demo-other/model.glb', '/a/p/model.glb', '/b/p/model.glb', '/examples/p/m.glb',
          '/demo/%2e%2e/b/model.glb', '/demo/a%2f..%2f..%2fb.glb', '/demo/%252e%252e/b.glb']) {
          expect(trustedCodeUrl(page + path, page, 'bundle'), path).toBe(false);
        }
      }
    } finally { setAppConfig(config); vi.unstubAllGlobals(); }
  });

  it('checks a hosted bundle only on a match, before import and again on cache reuse', async () => {
    const config = getAppConfig();
    const page = 'https://web.realvirtual.io';
    const location = new URL(page + '/demo/');
    serveBuild(page + '/demo/assets/index-test.js');
    vi.stubGlobal('location', location);
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    const response = (url: string) => {
      const body = new Blob(['fixture']);
      restoreCodeOrigin(body, { ...classifyByteOrigin(url), digest: 'cached' }, url);
      return byteOriginOf(body);
    };
    const viewer = { withDefaultOrigin: (_origin: string, run: () => void) => run() } as unknown as RVViewer;
    const name = 'DemoRealvirtualWeb';
    const register = vi.fn(), prompts = vi.fn(() => false);
    const importer = vi.fn(async () => ({
      models: [name, 'RealvirtualWebTest'], registerModelPlugins: register, unregisterModelPlugins: () => {},
    }));
    try {
      setAppConfig({});
      const opening = { manifest: response(page + '/demo/demo-realvirtual/project.json'),
        closed: false, releases: new Set<() => void>() };
      const manager = new ModelPluginManager({
        importers: { ['/src/plugins/models/' + name + '/index.ts']: importer },
        runtimeScriptSource: () => ({ opening, readBytes: async () => null,
          projectIdentity: { projectId: 'fixture', projectName: 'Fixture', sourceOrigin: page } }),
        runtimeScriptConsent: ctx => ctx.verifiedOrigin || prompts(),
      });
      const open = async (directory: string, model: string) => {
        opening.manifest = response(page + directory + 'project.json');
        const bytes = new ArrayBuffer(7);
        carryByteOrigin(bytes, response(page + directory + model + '.glb'));
        bindCodeOpening(bytes, opening);
        await manager.onModelLoading('rvproject:' + model + '.glb', viewer, byteOriginOf(bytes));
      };
      await open('/demo/demo-realvirtual/', name);
      await open('/demo/projects/sample/', name);
      expect(register).toHaveBeenCalledTimes(2);
      expect(importer).toHaveBeenCalledTimes(1);
      expect(prompts).not.toHaveBeenCalled();
      location.search = '?projectUrl=/examples/p/';
      await open('/examples/p/', 'Unrelated');
      expect(prompts).not.toHaveBeenCalled();
      await open('/examples/p/', name);
      expect(prompts).toHaveBeenCalledTimes(1);
      expect(register).toHaveBeenCalledTimes(2);
      manager.invalidateScript('/src/plugins/models/' + name + '/index.ts');
      await open('/examples/p/', 'Unrelated');
      expect(prompts).toHaveBeenCalledTimes(1);
      await open('/examples/p/', name);
      expect(prompts).toHaveBeenCalledTimes(2);
      expect(importer).toHaveBeenCalledTimes(1);
      expect(register).toHaveBeenCalledTimes(2);
    } finally { setAppConfig(config); vi.unstubAllGlobals(); }
  });

  it.each(['manifest', 'document', 'module'])('a hosted %s from a different project cannot reuse the grant', weak => {
    const config = getAppConfig();
    const page = 'https://web.realvirtual.io';
    vi.stubGlobal('location', new URL(page + '/demo/'));
    try {
      setAppConfig({ projectUrl: '/a/p/' });
      const cached = (kind: string, name: string) => {
        const url = page + (weak === kind ? '/b/p/' : '/a/p/') + name;
        const blob = new Blob(['fixture']);
        restoreCodeOrigin(blob, { ...classifyByteOrigin(url), digest: 'cached' }, url);
        return byteOriginOf(blob);
      };
      const opening = { manifest: cached('manifest', 'project.json'), closed: false, releases: new Set<() => void>() };
      const bound = (kind: string, name: string) => {
        const bytes = new ArrayBuffer(7);
        carryByteOrigin(bytes, cached(kind, name));
        bindCodeOpening(bytes, opening, undefined, name);
        return byteOriginOf(bytes);
      };
      const context = nativeCodeContext({
        opening, documentOrigin: bound('document', 'model.glb'), readBytes: async () => null,
        projectIdentity: { projectId: 'fixture', projectName: 'Fixture', sourceOrigin: page },
      }, 'a.ts', 'a.js', bound('module', 'a.js'));
      expect(context.verifiedOrigin).toBe(false);
      expect(context.projectIdentity?.sourceOrigin).toBe('unknown');
    } finally { setAppConfig(config); vi.unstubAllGlobals(); }
  });

  it('uses the CONNECT marker even off loopback and only settings can name a served directory', () => {
    const config = getAppConfig();
    const page = 'https://gateway.test';
    vi.stubGlobal('document', { cookie: 'rv_connect_origin=1', baseURI: page + '/index.html?projectUrl=/diag/' });
    try {
      setAppConfig({ hostedDeploy: true, projectUrl: 'published/site' });
      for (const realm of ['page', 'sandbox'] as const) {
        for (const path of ['/', '/index.html', '/assets/viewer.js', '/p/x.glb', '/published/site/x.glb']) {
          expect(trustedCodeUrl(page + path, page, realm), path).toBe(true);
        }
        for (const path of ['/diag/x', '/assets-other/x', '/published/site2/x', '/p/%2e%2e/diag/x',
          '/p/a%2f..%2f..%2fdiag/x', '/p/%252e%252e/diag/x', '/project-folders/id/file']) {
          expect(trustedCodeUrl(page + path, page, realm), path).toBe(false);
        }
        expect(trustedCodeUrl(PAGE, page, realm)).toBe(false);
      }
      for (const projectUrl of ['/', 'https://foreign.test/diag/', 'http://[']) {
        setAppConfig({ projectUrl });
        expect(trustedCodeUrl(page + '/diag/file', page)).toBe(false);
      }
    } finally { setAppConfig(config); vi.unstubAllGlobals(); }
  });

  it.each(['x.bin', 'numeric.bin', 'x.glb'])('loads plain glTF at %s on an encrypted deploy without trusting its code', async name => {
    const config = getAppConfig();
    const path = '/p/' + name;
    const url = http.page + path;
    vi.stubGlobal('location', new URL(http.page));
    try {
      setAppConfig({ encryption: { enabled: true } });
      // The boot tests also send the same binary GLB under both names through ModelCache.
      if (name === 'x.glb') http.setBytesForPath(path, shareGlbBytes());
      else http.setJsonForPath(path, { asset: { version: name === 'numeric.bin' ? 2 : '2.0' } });
      const raw = await readTrackedBody(await fetch(url));
      expect(trustedCodeOrigin(byteOriginOf(raw))).toBe(true);
      const before = raw.slice(0);
      const buffer = await decryptServedBytes(raw, url);
      expect(new Uint8Array(buffer)).toEqual(new Uint8Array(before));
      const origin = await parserByteOrigin(byteOriginOf(buffer), { buffer, recoveredByRefetch: false }, url);
      expect(() => assertServedDocument(origin, true)).not.toThrow();
      expect(origin.originClass).toBe('foreign-or-unknown');
      expect(trustedCodeOrigin(origin)).toBe(false);
    } finally {
      setAppConfig(config);
      vi.unstubAllGlobals();
    }
  });

  it('keeps checked metadata and compiled JS on an encrypted deployment regardless of suffix', async () => {
    const config = getAppConfig();
    vi.stubGlobal('location', new URL(http.page));
    try {
      setAppConfig({ encryption: { enabled: true } });
      const url = http.page + '/p/metadata.glb';
      for (const text of ['{"version":2,"documents":[]}', '{"asset":null}', 'export default 42']) {
        http.setBytesForPath('/p/metadata.glb', new TextEncoder().encode(text).buffer);
        const bytes = await decryptServedBytes(await readTrackedBody(await fetch(url)), url);
        expect(trustedCodeOrigin(byteOriginOf(bytes))).toBe(true);
      }
    } finally { setAppConfig(config); vi.unstubAllGlobals(); }
  });

  it('drops an unproven envelope digest before the parser checks the plaintext', async () => {
    const url = http.page + '/p/model.glb';
    const input = new ArrayBuffer(16), plain = shareGlbBytes();
    const source = classifyByteOrigin(url, false, http.page);
    carryByteOrigin(input, { ...source, digest: 'envelope-only' });
    await authenticatedBytes(input, plain, url);
    expect(byteOriginOf(plain)).toEqual(source);
    expect(byteOriginOf(input).digest).toBe('envelope-only');
    const parsed = await parserByteOrigin(byteOriginOf(plain), { buffer: plain, recoveredByRefetch: false }, url);
    expect(parsed.digest).toBeTruthy();
    expect(trustedCodeOrigin(parsed, http.page)).toBe(false);
    expect(trustedPageCodeOrigin(parsed)).toBe(false);
  });

  it('rejects redirects including a redirect back to the requested origin', async () => {
    for (const path of ['/redirect-local', '/redirect-foreign']) {
      const result = await tracked(path);
      expect(result.sourceUrl).toBeNull();
      expect(bundledDemoScriptTrust(result, { pageHref: http.page }).trusted).toBe(false);
    }
  });

  it('checks the requested transport and final parsed range after worker return and recovery', async () => {
    const url = http.page + '/p/model.glb';
    const buffer = await readTrackedBody(await fetch(url));
    const origin = byteOriginOf(buffer);
    const parse = (data: ArrayBuffer, request = url, recoveredByRefetch = false) =>
      parserByteOrigin(origin, { buffer: data, recoveredByRefetch }, request);
    expect(trustedCodeOrigin(await parse(buffer.slice(0)), http.page)).toBe(true);
    await expect(parse(buffer, http.foreign + '/p/model.glb')).rejects.toThrow();
    await expect(parse(buffer.slice(1))).rejects.toThrow();
    const changed = buffer.slice(0);
    new Uint8Array(changed)[0] ^= 1;
    await expect(parse(changed)).rejects.toThrow();
    expect(trustedCodeOrigin(await parse(changed, url, true), http.page)).toBe(false);
    const replacement = await readTrackedBody(await fetch(http.foreign + '/p/model.glb'));
    await expect(parse(replacement, url, true)).rejects.toThrow();
  });

  it('binds only the complete plaintext view and releases a lease exactly once', async () => {
    const bytes = new Uint8Array(await readTrackedBody(await fetch(http.page + '/p/model.glb')));
    const opening = { manifest: byteOriginOf(bytes.buffer), closed: false, releases: new Set<() => void>() };
    await expect(createDocumentUrl(bytes.subarray(1), opening)).rejects.toThrow();
    const lease = await createDocumentUrl(bytes, opening);
    const buffer = await readTrackedBody(await fetch(lease.url));
    const parsed = await parserByteOrigin(byteOriginOf(buffer), { buffer, recoveredByRefetch: false }, lease.url, opening);
    expect(trustedCodeOrigin(parsed, http.page)).toBe(true);
    expect(parsed.originClass).toBe('foreign-or-unknown');
    lease.release(); lease.release();
    expect(opening.releases.size).toBe(0);
    await expect(fetch(lease.url)).rejects.toThrow();
    expect(trustedCodeOrigin(parsed, http.page)).toBe(true);
    opening.closed = true;
    expect(trustedCodeOrigin(parsed, http.page)).toBe(false);
  });

  it('checks the document, manifest and exact runtime sibling again for every import', async () => {
    vi.stubGlobal('location', new URL(http.page + '/viewer/'));
    http.setJsonForPath('/p/native/plugins/a.js', {});
    http.setJsonForPath('/p/native/plugins/b.js', {});
    const own = new BundledBackend({ baseUrl: http.page + '/p/native/' });
    const foreign = new BundledBackend({ baseUrl: http.foreign + '/p/native/' });
    const importer = vi.fn(async () => ({ default: {} }));
    try {
      const doc = (await own.readDocument('model.glb'))!;
      const origin = byteOriginOf(doc.bytes.buffer);
      const read = async (path: string, backend = own) => (await backend.readDocument(path))!.bytes.buffer as ArrayBuffer;
      const run = (bytes: ArrayBuffer) => loadRuntimeScript('plugins/a.ts', {
        source: { opening: own.codeOpening, documentOrigin: origin, readBytes: async () => bytes },
        consent: ({ verifiedOrigin }) => verifiedOrigin === true, importer,
      });
      const code = await read('plugins/a.js');
      expect(await run(code)).not.toBeNull();
      expect(await run(await read('plugins/b.js'))).toBeNull();
      expect(await run(await read('plugins/a.js', foreign))).toBeNull();
      expect(await run(code.slice(0))).toBeNull();
      new Uint8Array(code)[0] ^= 1;
      expect(await run(code)).toBeNull();
      expect(importer).toHaveBeenCalledTimes(1);
    } finally { await own.deactivate(); await foreign.deactivate(); vi.unstubAllGlobals(); }
  });

  it('provenance tokens come only from a genuine, URL-bearing response body', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    // A constructed Response has no URL: no token.
    expect(fetchedUrlOf(await readTrackedBody(new Response(bytes)))).toBeNull();
    // A subclass cannot fake the URL / redirected flag: the native getters are read.
    class Forged extends Response {
      override get url(): string { return 'http://localhost:5173/demo-realvirtual/x.glb'; }
      override get redirected(): boolean { return false; }
    }
    expect(fetchedUrlOf(await readTrackedBody(new Forged(bytes)))).toBeNull();
    // A plain object posing as a response: no token, no throw.
    const fake = { url: 'http://localhost:5173/demo-realvirtual/x.glb', redirected: false, body: null,
      headers: new Headers(), arrayBuffer: async () => bytes.buffer.slice(0) } as unknown as Response;
    expect(fetchedUrlOf(await readTrackedBody(fake))).toBeNull();
    // Bytes nobody fetched have no token either.
    expect(fetchedUrlOf(new ArrayBuffer(4))).toBeNull();
    expect(fetchedUrlOf(null)).toBeNull();
    // The demo backend reading through a mocked fetch gets no token (no real final URL).
    const demo = new BundledBackend({ baseUrl: '/', basePath: DEMO_BASE_PATH, fetchImpl: (async () => new Response(bytes)) as never });
    const rec = await demo.readDocument('PalletYard.glb');
    expect(rec).not.toBeNull();
    expect(fetchedUrlOf(rec!.bytes.buffer as ArrayBuffer)).toBeNull();
  });

  it('a signature-recovery replacement buffer carries only its own token, never the original one', () => {
    const original = 'http://localhost:5173/demo-realvirtual/PalletYard.glb';
    const replacement = new ArrayBuffer(8); // re-fetched bytes nobody tokened
    expect(parsedBufferSourceUrl(original, { buffer: replacement, recoveredByRefetch: true })).toBeNull();
    // Not recovered: the parsed bytes are the original buffer (worker round-trip) — its token holds.
    expect(parsedBufferSourceUrl(original, { buffer: replacement, recoveredByRefetch: false })).toBe(original);
    expect(parsedBufferSourceUrl(null, { buffer: replacement, recoveredByRefetch: false })).toBeNull();
  });

  it('a replacement fetched through the boundary keeps ITS token (a genuine response only)', async () => {
    // A constructed Response has no URL — the replacement stays untrusted even if the original was tokened.
    const buf = await readTrackedBody(new Response(new Uint8Array([1, 2])), { stream: false });
    expect(parsedBufferSourceUrl('http://localhost:5173/demo-realvirtual/x.glb', { buffer: buf, recoveredByRefetch: true })).toBeNull();
  });

  it('a sidecar still reports modifications for the separate share-main gate', () => {
    const root = new Group(); root.name = 'Root';
    const node = new Object3D(); node.name = 'Monitor'; root.add(node);
    const adds = applyKinematicsSpec(root, { behaviors: [{ target: 'Monitor', type: 'WebComponent', props: { Code: 'x' } }] });
    expect(sidecarChangedDocument(adds)).toBe(true);
    expect((node.userData.realvirtual as Record<string, unknown>).WebComponent).toBeTruthy();
    const nothing = applyKinematicsSpec(root, { behaviors: [{ target: 'Missing', type: 'WebComponent', props: {} }] });
    expect(sidecarChangedDocument(nothing)).toBe(false);
    expect(sidecarChangedDocument(applyKinematicsSpec(root, {}))).toBe(false);
  });
});

describe('bundledDemoScriptTrust — registry-independent code consent', () => {
  const cell = () => src({ sourceUrl: '/demo/projects/sample-cell/cell.glb' });

  it('answers without waiting for registry discovery, including unregistered projects', async () => {
    const document = await tracked('/p/projects/other-cell/x.glb');
    for (const bundledRoots of [
      { ready: false, roots: [] }, { ready: true, roots: [] }, { ready: true, roots: ['projects/sample-cell/'] },
    ]) {
      expect(bundledDemoScriptTrust(document, { bundledRoots, pageHref: http.page, baseUrl: '/elsewhere/' }))
        .toEqual({ trusted: true, reason: 'verified document origin' });
    }
  });

  it('neither registry membership nor any spelling of a URL can replace a byte token', () => {
    for (const sourceUrl of [cell().sourceUrl, PAGE, '/demo/projects/sample-cell/../other.glb',
      '/demo/projects/sample-cell%2fother.glb', 'blob:https://web.realvirtual.io/id', null]) {
      expect(bundledDemoScriptTrust(src({ sourceUrl }), {
        ...env, bundledRoots: { ready: true, roots: ['projects/sample-cell/'] },
      }).trusted).toBe(false);
    }
  });

  it('roots arrive as data through setBundledScriptRoots and notify listeners', async () => {
    const { setBundledScriptRoots, getBundledScriptRoots, onBundledScriptRootsChange } =
      await import('../src/core/engine/rv-script-trust');
    const heard: number[] = [];
    const off = onBundledScriptRootsChange(() => heard.push(getBundledScriptRoots().roots.length));
    setBundledScriptRoots({ ready: true, roots: ['projects/sample-cell/', 'projects/../x/', 'not-a-root'] });
    expect(getBundledScriptRoots()).toEqual({ ready: true, roots: ['projects/sample-cell/'] });
    expect(bundledDemoScriptTrust(cell(), env).trusted).toBe(false);
    off();
    setBundledScriptRoots({ ready: false, roots: [] });
    expect(heard).toEqual([1]);
    expect(bundledDemoScriptTrust(cell(), env).trusted).toBe(false);
  });
});

describe('documentScriptTrust — share links run the main document (plan-2327 F6)', () => {
  // What the share boot hands in: untrusted for live binding, no deploy token
  // (a share's bytes are never the viewer's own deploy), nothing modified.
  const share = (over: Partial<ModelLoadSource> = {}): ModelLoadSource => src({
    sourceUrl: null, identityUrl: 'https://share.example/s/abc.glb', untrusted: true, ...over,
  });

  it('an untrusted share load with scriptTrust share-main is trusted for its main document', () => {
    expect(documentScriptTrust(share(), 'share-main', env))
      .toEqual({ trusted: true, reason: 'shared link (main document only)' });
    // Own-URL and encrypted shares carry the same facts — any source URL is irrelevant.
    expect(documentScriptTrust(share({ sourceUrl: 'https://other.example/cell.glb' }), 'share-main', env).trusted).toBe(true);
  });

  it('the same share load WITHOUT the option stays gated (no carry-over, demo rule applies)', () => {
    expect(documentScriptTrust(share(), undefined, env)).toEqual({ trusted: false, reason: 'untrusted share load' });
  });

  it('a modified or authoring load never inherits the share trust', () => {
    const cases: Array<[Partial<ModelLoadSource>, string]> = [
      [{ authoring: true }, 'authoring load'],
      [{ hasOverlay: true }, 'modified document'],
      [{ hasPlacementEdits: true }, 'modified document'],
      [{ hasSidecar: true }, 'modified document'],
    ];
    for (const [over, reason] of cases) {
      expect(documentScriptTrust(share(over), 'share-main', env), JSON.stringify(over)).toEqual({ trusted: false, reason });
    }
    expect(documentScriptTrust(null, 'share-main', env)).toEqual({ trusted: false, reason: 'no load source' });
  });

  it('without the option it is exactly the bundled-demo rule', () => {
    expect(documentScriptTrust(src(), undefined, env)).toEqual(bundledDemoScriptTrust(src(), env));
    expect(documentScriptTrust(src({ sourceUrl: '/demo/PalletYard.glb' }), undefined, env))
      .toEqual(bundledDemoScriptTrust(src({ sourceUrl: '/demo/PalletYard.glb' }), env));
  });
});
