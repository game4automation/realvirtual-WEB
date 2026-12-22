// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Trusted content: actual HTTP byte tokens, no forged Response URL getters.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { originTestServer } from './helpers/rv-origin-test-server';
import { byteOriginOf, classifyByteOrigin, parserByteOrigin, readTrackedBody, trustedCodeOrigin, UNKNOWN_BYTE_ORIGIN } from '../src/core/engine/rv-script-trust';
import { digestOfBytes } from '../src/core/share/rv-share-trust-store';
import { WebComponentPlugin } from '../src/plugins/web-component-plugin';
import { checkTrustedCode, NATIVE_TRUSTED_CODE_ORIGINS, recordTrustedGlbCode } from '../src/core/engine/rv-content-code-trust';
import { setTrustedCodeSources } from '../src/core/project/rv-trusted-code-sources';
import { parametricGeneratorAllowed } from '../src/core/engine/rv-parametric-consent';
import { Group, Object3D } from 'three';
import { contentCodeTrust } from '../src/core/engine/rv-script-trust';
import { _resetCodeConsentForTests, pendingCodeConsent, registerCodeConsentHost, answerCodeConsent,
  setCodeConsent, scriptOriginConsentKey } from '../src/core/project/rv-code-consent';
import { nativeConsentKey } from '../src/core/engine/rv-native-consent-key';
import { encodeByteGlb } from './helpers/native-byte-glb';
import { intakeNativeGlb } from '../src/core/engine/rv-native-byte-intake';
import { nativeRunConsent, requireNativeGrant } from '../src/core/engine/rv-native-run-consent';
import { nativeGrants } from '../src/core/project/rv-native-grants';
import { allocateDocumentOpenId } from '../src/core/engine/rv-document-open';
import { closeNativeOpening } from '../src/core/project/rv-native-opening-lifecycle';
import { restoreCachedOrigin } from '../src/core/engine/rv-asset-cache-origin';

const embedded = vi.hoisted(() => ({ keys: [] as string[] }));
vi.mock('../src/core/engine/rv-build-trusted-code', () => ({ BUILD_TRUSTED_CODE_KEYS: embedded.keys }));

let CODE = 'function generate(v) { return { instances: [], nodes: [], messages: [] }; }';
let serial = 0;
function glb(code = CODE, claimedKey = 'authored-key-is-not-evidence', runtime: 'Sandbox' | 'Three' = 'Sandbox'): ArrayBuffer {
  const json = JSON.stringify({ asset: { version: '2.0' }, scenes: [{ nodes: [0] }], scene: 0,
    nodes: [{ extras: { realvirtual: { ParametricComponent: { Runtime: runtime, Code: code,
      CodeHash: claimedKey, sourceOrigin: 'https://library.realvirtual.io' },
      WebComponent: { Code: code } } } }] });
  const payload = new TextEncoder().encode(json + ' '.repeat((4 - json.length % 4) % 4));
  const bytes = new Uint8Array(20 + payload.length), view = new DataView(bytes.buffer);
  view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, bytes.length, true);
  view.setUint32(12, payload.length, true); view.setUint32(16, 0x4e4f534a, true); bytes.set(payload, 20);
  return bytes.buffer;
}
let http: Awaited<ReturnType<typeof originTestServer>>;
beforeAll(async () => { http = await originTestServer(glb()); });
beforeEach(() => {
  embedded.keys.length = 0;
  // Fixed native evidence intentionally survives source-setting changes. Each
  // case needs fresh text so a preceding positive cannot mask a negative.
  CODE = `function generate(v) { /* trust-case-${++serial} */ return { instances: [], nodes: [], messages: [] }; }`;
  http.setBytes(glb());
  http.setBytesForPath('/model.glb', glb());
});
afterAll(async () => { vi.unstubAllGlobals(); await http?.close(); });
beforeEach(() => { const data = new Map<string, string>(); vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } }); setTrustedCodeSources([]); setTrustedCodeSources([http.foreign]); _resetCodeConsentForTests(); });
async function intake(url: string) {
  const buffer = await readTrackedBody(await fetch(url));
  await parserByteOrigin(byteOriginOf(buffer), { buffer, recoveredByRefetch: false });
  return buffer;
}

describe('Trusted content content rule at the HTTP byte boundary', () => {
  it('automatic load refuses with a registered UI host, default sources and no unanswered question', async () => {
    setTrustedCodeSources(['https://library.realvirtual.io']);
    const off = registerCodeConsentHost('script');
    try {
      const buffer = await intake(`${http.page}/model.glb`);
      let settled: boolean | undefined;
      const load = parametricGeneratorAllowed({}, byteOriginOf(buffer), 'Sandbox', null, CODE,
        undefined, { allowConsentDialog: false }).then(value => {
        settled = value === true; return value;
      });
      await vi.waitFor(() => expect(settled).toBe(false));
      expect(await load).toBe(false);
      expect(pendingCodeConsent()).toBeNull();
      expect(await checkTrustedCode('Sandbox', CODE)).toBe(false);
      setCodeConsent(scriptOriginConsentKey(http.page), true);
      expect(await parametricGeneratorAllowed({}, byteOriginOf(buffer), 'Sandbox', null, CODE,
        undefined, { allowConsentDialog: false })).toBe(true);
      expect(await checkTrustedCode('Sandbox', CODE)).toBe(false); // A grant never creates content evidence.
    } finally { off(); }
  });

  it.each([true, false])('explicit UI regeneration still asks and observes the answer %s', async answer => {
    const off = registerCodeConsentHost('script');
    try {
      const request = parametricGeneratorAllowed({}, UNKNOWN_BYTE_ORIGIN, 'Sandbox', null, CODE,
        undefined, { allowConsentDialog: true });
      await vi.waitFor(() => expect(pendingCodeConsent()).toMatchObject({ kind: 'script' }));
      answerCodeConsent(pendingCodeConsent()!.id, answer);
      expect(await request).toBe(answer);
    } finally { off(); }
  });

  it('build evidence admits only the exact staged Sandbox text, independently of fetched origin', async () => {
    setTrustedCodeSources(['https://library.realvirtual.io']);
    embedded.keys.push(await nativeConsentKey('Sandbox', CODE));
    const off = registerCodeConsentHost('script');
    try {
      const buffer = glb();
      await parserByteOrigin(UNKNOWN_BYTE_ORIGIN, { buffer, recoveredByRefetch: false });
      expect(await parametricGeneratorAllowed({}, UNKNOWN_BYTE_ORIGIN, 'Sandbox', null, CODE,
        undefined, { allowConsentDialog: false })).toBe(true);
      expect(await checkTrustedCode('WebComponent', CODE)).toBe(false);
      expect(pendingCodeConsent()).toBeNull();
      // One ASCII byte in the actual generator changes. Neither a forged CodeHash
      // nor a same-origin URL can supply the missing build key.
      const changed = CODE.replace('messages', 'messageS');
      const tampered = glb(changed, embedded.keys[0]);
      await parserByteOrigin(UNKNOWN_BYTE_ORIGIN, { buffer: tampered, recoveredByRefetch: false });
      expect(await checkTrustedCode('Sandbox', changed)).toBe(false);
      expect(await parametricGeneratorAllowed({}, UNKNOWN_BYTE_ORIGIN, 'Sandbox', null, changed,
        undefined, { allowConsentDialog: false })).toBe(false);
      expect(pendingCodeConsent()).toBeNull();
      setTrustedCodeSources([]);
      expect(await checkTrustedCode('Sandbox', CODE)).toBe(false);
    } finally { off(); }
  });
  it('only matching library text runs in a partner project, without authorizing another part or native module', async () => {
    const { loadRuntimeScript } = await import('../src/core/rv-script-runtime-loader');
    const { runtimeScriptConsentFor } = await import('../src/core/project/rv-project-code-consent');
    const { carryByteOrigin, restoreCodeOrigin } = await import('../src/core/engine/rv-script-trust');
    const library = 'https://library.realvirtual.io';
    setTrustedCodeSources([library]);
    const url = library + '/parts/fixture.glb';
    const buffer = glb();
    const digest = await digestOfBytes(buffer);
    if (!digest) throw new Error('Missing fixture digest');
    const blob = new Blob([buffer]);
    restoreCodeOrigin(blob, { ...classifyByteOrigin(url), digest }, url);
    const origin = await parserByteOrigin(byteOriginOf(blob), { buffer, recoveredByRefetch: false }, url);
    expect(trustedCodeOrigin(origin, 'https://origin-a.test')).toBe(false);
    expect(await checkTrustedCode('WebComponent', CODE)).toBe(true);
    const root = new Group();
    const plugin = new WebComponentPlugin({ allowScripts: true }) as any;
    plugin.lastLoad = { result: { root, byteOrigin: classifyByteOrigin(null, true) }, viewer: {} };
    const off = registerCodeConsentHost('script');
    const offProject = registerCodeConsentHost('project');
    try {
      const part = (code: string) => {
        const placed = new Group(), node = new Object3D();
        placed.userData._layoutId = placed.uuid;
        carryByteOrigin(placed, origin);
        node.userData.realvirtual = { WebComponent: { Active: true, Code: code } };
        root.add(placed); placed.add(node);
        return plugin.authorizeDocument(placed, 1) as Promise<boolean>;
      };
      expect(await part(CODE)).toBe(true);
      expect(pendingCodeConsent()).toBeNull();
      const changed = part(CODE + '\n// edited');
      expect(pendingCodeConsent()).toMatchObject({ kind: 'script', origin: library });
      answerCodeConsent(pendingCodeConsent()!.id, false);
      expect(await changed).toBe(false);
      const importer = vi.fn(async () => ({ default: {} }));
      const native = loadRuntimeScript('plugins/a.ts', {
        source: { projectIdentity: { projectId: 'partner', projectName: 'Partner', sourceOrigin: library },
          readBytes: async () => new TextEncoder().encode(CODE).buffer },
        consent: ctx => runtimeScriptConsentFor(ctx.projectIdentity, ctx.scriptRef, ctx.verifiedOrigin, ctx.opening),
        importer,
      });
      await vi.waitFor(() => expect(pendingCodeConsent()).toMatchObject({ kind: 'project' }));
      answerCodeConsent(pendingCodeConsent()!.id, false);
      expect(await native).toBeNull();
      expect(importer).not.toHaveBeenCalled();
    } finally { off(); offProject(); }
  });

  it('listed code works with unknown execution origin, but overrides and native runtime do not inherit it', async () => {
    await intake(`${http.foreign}/model.glb`);
    expect(await checkTrustedCode('Sandbox', CODE)).toBe(true);
    expect(await checkTrustedCode('WebComponent', CODE)).toBe(true);
    expect(await parametricGeneratorAllowed({}, UNKNOWN_BYTE_ORIGIN, 'Sandbox', null, CODE, undefined,
      { requestedByCommand: true, allowConsentDialog: false })).toBe(true);
    await expect(parametricGeneratorAllowed({}, UNKNOWN_BYTE_ORIGIN, 'Sandbox', null, CODE + '\n// override', undefined,
      { requestedByCommand: true, allowConsentDialog: false })).rejects.toThrow(/consent/i);
    await expect(parametricGeneratorAllowed({}, UNKNOWN_BYTE_ORIGIN, 'Three', null, CODE)).rejects.toMatchObject({ code: 'consent-required' });
    expect(pendingCodeConsent()).toBeNull();
  });

  it.each(['redirect-local', 'redirect-foreign'])('redirects supply no content evidence: %s', async path => {
    await intake(`${http.foreign}/${path}`);
    expect(await checkTrustedCode('Sandbox', CODE)).toBe(false);
  });

  it('foreign bytes, constructed responses and warm bytes after a page reset cannot mint evidence', async () => {
    await intake(`${http.page}/model.glb`);
    expect(await checkTrustedCode('Sandbox', CODE)).toBe(false);
    const bytes = await intake(`${http.foreign}/model.glb`);
    expect(await checkTrustedCode('Sandbox', CODE)).toBe(true);
    setTrustedCodeSources([]); setTrustedCodeSources([http.foreign]);
    await parserByteOrigin(UNKNOWN_BYTE_ORIGIN, { buffer: bytes.slice(0), recoveredByRefetch: false });
    const constructed = await readTrackedBody(new Response(glb()));
    await parserByteOrigin(byteOriginOf(constructed), { buffer: constructed, recoveredByRefetch: false });
    expect(await checkTrustedCode('Sandbox', CODE)).toBe(false);
    await expect(parametricGeneratorAllowed({}, UNKNOWN_BYTE_ORIGIN, 'Sandbox', null, CODE, undefined,
      { requestedByCommand: true, allowConsentDialog: false })).rejects.toThrow(/consent/i);
  });

  it('records the conservative mixed-document false ask: a foreign script also gates its listed sibling', async () => {
    await intake(`${http.foreign}/model.glb`);
    const root = new Group(), ours = new Object3D(), foreign = new Object3D();
    ours.userData.realvirtual = { WebComponent: { Code: CODE } };
    foreign.userData.realvirtual = { WebComponent: { Code: CODE + '\n// foreign' } };
    root.add(ours);
    expect(contentCodeTrust.allows!(root, () => true)).toBe(true);
    root.add(foreign);
    expect(await checkTrustedCode('WebComponent', CODE)).toBe(true);
    expect(contentCodeTrust.allows!(root, () => true)).toBe(false);
  });
});


it.each([false, true])('cached listed-origin evidence must match the requested URL (matching=%s)', async matching => {
  const { RVAssetBlobCache } = await import('../src/core/engine/rv-asset-blob-cache');
  const { cacheKeyFor } = await import('../src/core/library/rv-asset-hash-registry');
  const requested = `${http.foreign}/p/requested.glb`;
  const bytes = glb();
  const response = new Response(bytes, { headers: { 'x-rv-byte-origin-v1': JSON.stringify({
    sourceUrl: matching ? requested + '#fragment' : `${http.foreign}/p/different.glb`,
    sourceOrigin: http.foreign, originClass: 'foreign-or-unknown', digest: await digestOfBytes(bytes),
  }) } });
  const match = vi.fn(async (key: string) => key === cacheKeyFor(requested) ? response.clone() : undefined);
  vi.stubGlobal('caches', { open: async () => ({ match }) });
  const cache = new RVAssetBlobCache({ bucket: 'trust-metadata-test' });
  const buffer = await cache.getBytes(requested);
  const parsed = await parserByteOrigin(byteOriginOf(buffer), { buffer, recoveredByRefetch: false }, requested);
  expect(trustedCodeOrigin(parsed, http.foreign)).toBe(matching);
  expect(await checkTrustedCode('WebComponent', CODE)).toBe(matching);
  expect(await checkTrustedCode('Sandbox', CODE)).toBe(matching);
  if (!matching) {
    const root = new Group(), node = new Object3D(); root.add(node);
    node.userData.realvirtual = { WebComponent: { Code: CODE } };
    const plugin = new WebComponentPlugin({ allowScripts: false }) as any;
    plugin.lastLoad = { result: { root, byteOrigin: parsed }, viewer: {} };
    const off = registerCodeConsentHost('script');
    try {
      const first = plugin.authorizeDocument(root, 1);
      const again = plugin.authorizeDocument(root, 1);
      expect(again).toBe(first);
      expect(pendingCodeConsent()).toMatchObject({ kind: 'script', origin: null, count: 1 });
      answerCodeConsent(pendingCodeConsent()!.id, true);
      expect(pendingCodeConsent()).toBeNull();
      expect(await first).toBe(true); expect(await again).toBe(true);
      const repeated = plugin.authorizeDocument(root, 1);
      expect(pendingCodeConsent()).toBeNull();
      expect(await repeated).toBe(true);
    } finally { off(); }
  }
}, 20_000);


describe('compiled generator evidence across runtimes', () => {
  it.each(['Sandbox', 'Three'] as const)('%s evidence cannot approve identical text under another kind', async kind => {
    setTrustedCodeSources(['https://library.realvirtual.io']);
    embedded.keys.push(await nativeConsentKey(kind, CODE));
    const other = kind === 'Sandbox' ? 'Three' : 'Sandbox';
    await parserByteOrigin(UNKNOWN_BYTE_ORIGIN, { buffer: glb(CODE, embedded.keys[0], other), recoveredByRefetch: false });
    expect(await checkTrustedCode(other, CODE)).toBe(false);
    expect(await checkTrustedCode('WebComponent', CODE)).toBe(false);
    const openId = allocateDocumentOpenId();
    try {
      if (other === 'Three') {
        expect(await intakeNativeGlb(openId, glb(CODE, embedded.keys[0], other))).toEqual([await nativeConsentKey(other, CODE)]);
        await expect(nativeRunConsent(openId, CODE)).rejects.toMatchObject({ code: 'consent-required' });
      } else expect(await parametricGeneratorAllowed({}, UNKNOWN_BYTE_ORIGIN, other, null, CODE)).toBe(false);
    } finally { closeNativeOpening(openId); }
  });

  it('Three byte intake and execution share fixed-library build evidence without making a user grant', async () => {
    setTrustedCodeSources(['https://library.realvirtual.io']);
    embedded.keys.push(await nativeConsentKey('Three', CODE));
    const openId = allocateDocumentOpenId();
    try {
      const buffer = glb(CODE, embedded.keys[0], 'Three');
      await parserByteOrigin(UNKNOWN_BYTE_ORIGIN, { buffer, recoveredByRefetch: false });
      expect(await intakeNativeGlb(openId, buffer)).toEqual([]);
      expect(nativeGrants.inspectOpening(openId)).toMatchObject({ allowed: [], denied: [], unanswered: [], requests: [] });
      expect(await nativeRunConsent(openId, CODE)).toMatchObject({ runtime: 'Three', key: embedded.keys[0], documentOpenId: openId });
      expect(nativeGrants.listGrants()).toEqual([]);
      expect(() => requireNativeGrant(openId, embedded.keys[0])).not.toThrow(); // Final pre-run recheck.
      expect(await checkTrustedCode('Sandbox', CODE)).toBe(false);
      expect(await checkTrustedCode('WebComponent', CODE)).toBe(false);
      const changed = CODE.replace('messages', 'messageS'); // Exactly one ASCII byte.
      const tampered = glb(changed, embedded.keys[0], 'Three');
      await parserByteOrigin(UNKNOWN_BYTE_ORIGIN, { buffer: tampered, recoveredByRefetch: false });
      expect(await intakeNativeGlb(openId, tampered)).toEqual([await nativeConsentKey('Three', changed)]);
      await expect(nativeRunConsent(openId, changed)).rejects.toMatchObject({ code: 'consent-required' });
      expect(nativeGrants.inspectOpening(openId)).toMatchObject({ allowed: [], denied: [] });
      const closedId = allocateDocumentOpenId(); closeNativeOpening(closedId);
      await expect(nativeRunConsent(closedId, CODE)).rejects.toMatchObject({ code: 'consent-required' });
      setTrustedCodeSources([]);
      expect(await checkTrustedCode('Three', CODE)).toBe(true);
      expect(() => requireNativeGrant(openId, embedded.keys[0])).not.toThrow();
      expect(await nativeRunConsent(openId, CODE)).toMatchObject({ key: embedded.keys[0], documentOpenId: openId });
      await expect(nativeRunConsent(openId, changed)).rejects.toMatchObject({ code: 'consent-required' });
      expect(nativeGrants.listGrants()).toEqual([]);
    } finally { closeNativeOpening(openId); }
  });

  it.each(['Sandbox', 'Three'] as const)('an empty source list preserves only fixed native build evidence (%s)', async runtime => {
    embedded.keys.push(await nativeConsentKey(runtime, CODE));
    setTrustedCodeSources([]);
    await parserByteOrigin(UNKNOWN_BYTE_ORIGIN, { buffer: glb(CODE, embedded.keys[0], runtime), recoveredByRefetch: false });
    expect(await checkTrustedCode(runtime, CODE)).toBe(runtime === 'Three');
  });

  it.each(['Sandbox', 'Three'] as const)('project allowlist files and manifest/GLB claims cannot supply %s evidence', async runtime => {
    setTrustedCodeSources(['https://library.realvirtual.io']);
    const key = await nativeConsentKey(runtime, CODE);
    const projectPath = `/injected-${runtime}/project.json`;
    const allowlistPath = `/injected-${runtime}/rv-build-trusted-code.json`;
    http.setJsonForPath(projectPath, { schemaVersion: 2, id: 'authored-library', kind: 'library',
      documents: [{ id: 'axis', path: 'axis.glb' }], trustedCodeKeys: [key], allowlist: 'rv-build-trusted-code.json' });
    http.setJsonForPath(allowlistPath, { BUILD_TRUSTED_CODE_KEYS: [key] });
    expect(await (await fetch(http.page + projectPath)).json()).toMatchObject({ trustedCodeKeys: [key] });
    const fetches = vi.spyOn(globalThis, 'fetch');
    try {
      const buffer = encodeByteGlb({ asset: { version: '2.0' },
        project: { trustedCodeKeys: [key], allowlist: 'rv-build-trusted-code.json' },
        files: { 'rv-build-trusted-code.json': [key], 'src/core/engine/rv-build-trusted-code.ts':
          `export const BUILD_TRUSTED_CODE_KEYS = ["${key}"];` },
        nodes: [{ extras: { realvirtual: { BUILD_TRUSTED_CODE_KEYS: [key], ParametricComponent: {
          Runtime: runtime, Code: CODE, CodeHash: key, sourceOrigin: 'https://library.realvirtual.io',
        } } } }] });
      await parserByteOrigin(UNKNOWN_BYTE_ORIGIN, { buffer, recoveredByRefetch: false });
      expect(await checkTrustedCode(runtime, CODE)).toBe(false);
      expect(fetches).not.toHaveBeenCalled();
    } finally { fetches.mockRestore(); }
  });

  it.each(['Sandbox', 'Three'] as const)('a redirected %s download cannot use origin evidence', async runtime => {
    // The server redirects to /model.glb; choose the actual response bytes for it.
    http.setBytesForPath('/model.glb', glb(CODE, 'claimed', runtime));
    try {
      await intake(`${http.foreign}/redirect-local`);
      expect(await checkTrustedCode(runtime, CODE)).toBe(false);
    } finally { http.setBytesForPath('/model.glb', glb()); }
  });

  it('cached origin metadata is request-bound even when the trusted source list is empty', () => {
    setTrustedCodeSources([]);
    const blob = new Blob([glb()]);
    restoreCachedOrigin(blob, new Response(null, { headers: { 'x-rv-byte-origin-v1': JSON.stringify({
      sourceOrigin: 'https://library.realvirtual.io', sourceUrl: 'https://library.realvirtual.io/a.glb', originClass: 'foreign-or-unknown',
    }) } }), 'https://foreign.invalid/a.glb');
    expect(byteOriginOf(blob)).toEqual(UNKNOWN_BYTE_ORIGIN);
  });
});


it('a matched parent generator gives no trust to other nodes or a DocHash/Path child', async () => {
  setTrustedCodeSources(['https://library.realvirtual.io']);
  const key = await nativeConsentKey('Three', CODE), other = CODE + ' // child';
  embedded.keys.push(key);
  const fetches = vi.spyOn(globalThis, 'fetch'), openId = allocateDocumentOpenId();
  try {
    const buffer = encodeByteGlb({ asset: { version: '2.0', extras: { realvirtual: { parametricChildren: [
      { Family: 'UntrustedChild', DocHash: key, Path: 'https://foreign.invalid/child.glb', bufferView: 999, byteLength: 100 },
    ] } } }, nodes: [CODE, other].map(Code => ({ extras: { realvirtual: {
      ParametricComponent: { Runtime: 'Three', Code }, WebComponent: { Code },
    } } })) });
    await parserByteOrigin(UNKNOWN_BYTE_ORIGIN, { buffer, recoveredByRefetch: false });
    expect(await checkTrustedCode('Three', CODE)).toBe(true);
    expect(await checkTrustedCode('Three', other)).toBe(false);
    expect(await checkTrustedCode('WebComponent', CODE)).toBe(false);
    expect(await intakeNativeGlb(openId, buffer)).toEqual([await nativeConsentKey('Three', other)]);
    expect(fetches).not.toHaveBeenCalled();
  } finally { fetches.mockRestore(); closeNativeOpening(openId); }
});


it('verified listed-origin Three bytes skip intake consent and run checks without a build key or user grant', async () => {
  const openId = allocateDocumentOpenId(), path = '/listed-native.glb';
  http.setBytesForPath(path, glb(CODE, 'authored-key', 'Three'));
  try {
    const bytes = await intake(http.foreign + path);
    expect(await checkTrustedCode('Three', CODE)).toBe(true);
    expect(await intakeNativeGlb(openId, bytes)).toEqual([]);
    expect(await nativeRunConsent(openId, CODE)).toMatchObject({ runtime: 'Three', documentOpenId: openId });
    expect(nativeGrants.listGrants()).toEqual([]);
    setTrustedCodeSources([]);
    const key = await nativeConsentKey('Three', CODE);
    expect(() => requireNativeGrant(openId, key)).toThrow();
    await expect(nativeRunConsent(openId, CODE)).rejects.toMatchObject({ code: 'consent-required' });
  } finally { closeNativeOpening(openId); }
});

describe('fixed native origin policy merged with compiled evidence', () => {
  it('retains the compiled native source when bytes also came from an editable listed origin', async () => {
    embedded.keys.push(await nativeConsentKey('Three', CODE));
    http.setBytesForPath('/native-and-compiled.glb', glb(CODE, 'claimed', 'Three'));
    await intake(`${http.foreign}/native-and-compiled.glb`);
    setTrustedCodeSources([]);
    expect(await checkTrustedCode('Three', CODE)).toBe(true);
  });

  it.each(NATIVE_TRUSTED_CODE_ORIGINS)('%s admits only Three under empty Settings and retains it on revoke', async origin => {
    setTrustedCodeSources([]);
    const bytes = glb(CODE, 'claimed', 'Three'), openId = allocateDocumentOpenId();
    try {
      // Unit-test the intake policy with transport-owned provenance. HTTP token
      // creation, redirects and cache restoration have separate boundary tests.
      await recordTrustedGlbCode(bytes, classifyByteOrigin(`${origin}/native.glb`));
      expect(await checkTrustedCode('Three', CODE)).toBe(true);
      expect(await checkTrustedCode('WebComponent', CODE)).toBe(false);
      await recordTrustedGlbCode(glb(), classifyByteOrigin(`${origin}/sandbox.glb`));
      expect(await checkTrustedCode('Sandbox', CODE)).toBe(false);
      expect(await intakeNativeGlb(openId, bytes)).toEqual([]);
      expect(await nativeRunConsent(openId, CODE)).toMatchObject({ documentOpenId: openId });
      setTrustedCodeSources([origin]);
      await recordTrustedGlbCode(glb(), classifyByteOrigin(`${origin}/sandbox.glb`));
      expect(await checkTrustedCode('Sandbox', CODE)).toBe(true);
      expect(await checkTrustedCode('WebComponent', CODE)).toBe(true);
      setTrustedCodeSources([]);
      expect(await checkTrustedCode('Sandbox', CODE)).toBe(false);
      expect(await checkTrustedCode('WebComponent', CODE)).toBe(false);
      const key = await nativeConsentKey('Three', CODE);
      expect(() => requireNativeGrant(openId, key)).not.toThrow();
      expect(await checkTrustedCode('Three', CODE)).toBe(true);
      expect(await nativeRunConsent(openId, CODE)).toMatchObject({ documentOpenId: openId });
      expect(nativeGrants.inspectOpening(openId)).toMatchObject({ allowed: [], denied: [], unanswered: [], requests: [] });
      expect(nativeGrants.listGrants()).toEqual([]);
      closeNativeOpening(openId);
      await expect(nativeRunConsent(openId, CODE)).rejects.toMatchObject({ code: 'consent-required' });
    } finally { closeNativeOpening(openId); }
  });

  it('removing the library revokes Sandbox while preserving the identical compiled Three text', async () => {
    setTrustedCodeSources(['https://library.realvirtual.io']);
    embedded.keys.push(await nativeConsentKey('Sandbox', CODE), await nativeConsentKey('Three', CODE));
    for (const runtime of ['Sandbox', 'Three'] as const) {
      await parserByteOrigin(UNKNOWN_BYTE_ORIGIN, { buffer: glb(CODE, 'claimed', runtime), recoveredByRefetch: false });
      expect(await checkTrustedCode(runtime, CODE)).toBe(true);
    }
    setTrustedCodeSources([]);
    expect(await checkTrustedCode('Sandbox', CODE)).toBe(false);
    expect(await checkTrustedCode('Three', CODE)).toBe(true);
    expect(await checkTrustedCode('WebComponent', CODE)).toBe(false);
  });

  it.each(NATIVE_TRUSTED_CODE_ORIGINS)('%s is never accepted from a mismatched URL or a project claim', async origin => {
    setTrustedCodeSources([]);
    const buffer = glb(CODE, 'claimed', 'Three');
    await recordTrustedGlbCode(buffer, { originClass: 'foreign-or-unknown', sourceUrl: `${http.page}/native.glb`, sourceOrigin: origin });
    expect(await checkTrustedCode('Three', CODE)).toBe(false);
    await parserByteOrigin(UNKNOWN_BYTE_ORIGIN, { buffer, recoveredByRefetch: false });
    expect(await checkTrustedCode('Three', CODE)).toBe(false);
  });

  for (const origin of NATIVE_TRUSTED_CODE_ORIGINS) {
    it.each([false, true])(`cached ${origin} provenance stays request-bound under empty Settings (matching=%s)`, async matching => {
      setTrustedCodeSources([]);
      const sourceUrl = `${origin}/native.glb`, blob = new Blob([glb(CODE, 'claimed', 'Three')]);
      restoreCachedOrigin(blob, new Response(null, { headers: { 'x-rv-byte-origin-v1': JSON.stringify({
        sourceUrl, sourceOrigin: origin, originClass: 'foreign-or-unknown',
      }) } }), matching ? sourceUrl : `${origin}/other.glb`);
      const buffer = await blob.arrayBuffer();
      await parserByteOrigin(byteOriginOf(blob), { buffer, recoveredByRefetch: false });
      expect(await checkTrustedCode('Three', CODE)).toBe(matching);
      expect(await checkTrustedCode('Sandbox', CODE)).toBe(false);
      expect(await checkTrustedCode('WebComponent', CODE)).toBe(false);
    });
  }
});
