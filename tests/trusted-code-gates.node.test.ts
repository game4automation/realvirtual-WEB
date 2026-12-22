// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { Group, Object3D } from 'three';
import { originTestServer } from './helpers/rv-origin-test-server';
import { encodeByteGlb, nativeByteDefinition } from './helpers/native-byte-glb';
import { byteOriginOf, parserByteOrigin, readTrackedBody, contentCodeTrust } from '../src/core/engine/rv-script-trust';
import { checkTrustedCode, hasTrustedCode, trustedCodeStatus, CONTENT_TRUST_LIMITS } from '../src/core/engine/rv-content-code-trust';
import { setTrustedCodeSources } from '../src/core/project/rv-trusted-code-sources';
import * as keys from '../src/core/engine/rv-native-consent-key';
import { rebuildGlbAppendingBufferViews } from '../src/core/engine/rv-binary-resources';
import { applyParametricVariant, resolveParametricVariant } from '../src/core/engine/rv-parametric-variant';
import { buildVariant } from '../src/core/engine/rv-parametric-family';
import { WebComponentPlugin } from '../src/plugins/web-component-plugin';
import * as generator from '../src/core/engine/rv-parametric-generator';
import * as hashes from '../src/core/engine/rv-parametric-hash';

let http: Awaited<ReturnType<typeof originTestServer>>;
let serial = 0;
const code = () => `function generate() { return {}; } // gate-${++serial}`;
function glb(text: string) {
  return encodeByteGlb({ asset: { version: '2.0' }, nodes: [{ extras: { realvirtual: {
    WebComponent: { Code: text }, ParametricComponent: { Code: text, Runtime: 'Sandbox' },
  } } }] });
}
function embedded(child: ArrayBuffer, path = 'https://foreign.invalid/child.glb') {
  return rebuildGlbAppendingBufferViews(new Uint8Array(glb(code())), [new Uint8Array(child)], (json, indices) => {
    (json.asset as any).extras = { realvirtual: { parametricChildren: [
      { Family: 'Child', DocHash: 'forged-hash', Path: path, bufferView: indices[0], byteLength: child.byteLength },
    ] } };
  }).buffer as ArrayBuffer;
}
async function fetched(bytes: ArrayBuffer, origin = http.foreign) {
  const path = `/gate-${++serial}.glb`; http.setBytesForPath(path, bytes);
  const buffer = await readTrackedBody(await fetch(origin + path));
  return { buffer, origin: byteOriginOf(buffer) };
}
async function intake(bytes: ArrayBuffer, origin = http.foreign) {
  const input = await fetched(bytes, origin);
  await parserByteOrigin(input.origin, { buffer: input.buffer, recoveredByRefetch: false });
  return input;
}
beforeAll(async () => { http = await originTestServer(); });
afterAll(async () => { vi.unstubAllGlobals(); await http?.close(); });
beforeEach(() => {
  vi.restoreAllMocks();
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
  setTrustedCodeSources([]); setTrustedCodeSources([http.foreign]);
});

it('U1 editor: a changed family cannot execute after the sandbox snapshot was checked', async () => {
  const family = new Group(); family.name = 'Race';
  const first = code(); family.userData.realvirtual = { ParametricComponent: nativeByteDefinition(first, 'Sandbox') };
  const checkedCode = Object.freeze({ runtime: 'Sandbox', code: first });
  family.userData.realvirtual.ParametricComponent.Code = code();
  const run = vi.spyOn(generator, 'runGenerator');
  const result = await buildVariant(family, undefined, undefined, false, family, { checkedCode } as any);
  expect(run).not.toHaveBeenCalled(); expect(result).toMatchObject({ ok: false, error: { code: 'parametric-generator-refused' } });
});

it('U1 placement: mutation during an awaited gate refuses the generator', async () => {
  const family = new Group(); family.name = 'Race'; family.userData.realvirtual = { NodeId: 'race',
    ParametricComponent: nativeByteDefinition(code(), 'Sandbox') };
  const prepared = await resolveParametricVariant(family, [{ familyNodeId: 'race', values: { W: 201 } }]);
  const run = vi.spyOn(generator, 'runGenerator');
  await expect(applyParametricVariant(prepared, { canRunGenerator: async () => {
    family.userData.realvirtual.ParametricComponent.Code = code(); return true;
  } })).rejects.toMatchObject({ code: 'parametric-generator-refused' });
  expect(run).not.toHaveBeenCalled();
});

it.each(['code', 'runtime'])('U1 editor: %s mutation during input hashing refuses the checked snapshot', async change => {
  const family = new Group(); family.name = 'Hash race'; const first = code();
  family.userData.realvirtual = { ParametricComponent: nativeByteDefinition(first, 'Sandbox') };
  let release!: () => void; const barrier = new Promise<void>(r => { release = r; });
  const original = hashes.computePartsHash;
  const waiting = vi.spyOn(hashes, 'computePartsHash').mockImplementation(async (...args) => { await barrier; return original(...args); });
  const run = vi.spyOn(generator, 'runGenerator');
  const pending = buildVariant(family, undefined, undefined, false, family,
    { checkedCode: Object.freeze({ runtime: 'Sandbox', code: first }) });
  await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
  if (change === 'code') family.userData.realvirtual.ParametricComponent.Code = code();
  else family.userData.realvirtual.ParametricComponent.Runtime = 'Three';
  release();
  expect(await pending).toMatchObject({ ok: false, error: { code: 'parametric-generator-refused' } });
  expect(run).not.toHaveBeenCalled();
});

it('U2: reloading a known neighbour does not clear the running unknown instance for Live', async () => {
  const known = code(), unknown = code(); await intake(glb(known));
  const root = new Group(), a = new Object3D(), b = new Object3D();
  root.add(a, b); for (const node of [a, b]) node.userData.realvirtual = { WebComponent: { Code: known } };
  const running = [ { ok: true, node: a, meta: { code: known } }, { ok: true, node: b, meta: { code: unknown } } ];
  const plugin = new WebComponentPlugin({ allowScripts: false }) as any;
  plugin.lastLoad = { result: { root }, viewer: {} };
  plugin.registry = { list: () => running };
  const flag = vi.fn(); plugin.context = { setUntrustedScriptsRunning: flag };
  contentCodeTrust.reload?.(root, unknown);
  contentCodeTrust.reload?.(root, known);
  plugin.updateUntrustedRunning();
  expect(flag).toHaveBeenLastCalledWith(true);
  expect(plugin.isUntrustedDocument(root)).toBe(true);
});

it('U3: removing one source revokes only its keys, including a warm proven cache', async () => {
  setTrustedCodeSources([http.foreign, http.page]);
  const a = code(), b = code(), shared = code();
  const warm = await intake(glb(a)); await intake(glb(b), http.page);
  await intake(glb(shared)); await intake(glb(shared), http.page);
  setTrustedCodeSources([http.page]);
  await parserByteOrigin(warm.origin, { buffer: warm.buffer, recoveredByRefetch: false });
  expect(await checkTrustedCode('Sandbox', a)).toBe(false);
  expect(await checkTrustedCode('Sandbox', b)).toBe(true);
  expect(await checkTrustedCode('Sandbox', shared)).toBe(true);
});

it('U3: active and queued intakes drop their work across a policy generation change', async () => {
  const { recordTrustedGlbCode } = await import('../src/core/engine/rv-content-code-trust');
  const a = code(), b = code();
  const inputs = await Promise.all([fetched(glb(a)), fetched(glb(b))]);
  const original = keys.nativeConsentKey;
  let release!: () => void; const barrier = new Promise<void>(r => { release = r; });
  let started = 0;
  vi.spyOn(keys, 'nativeConsentKey').mockImplementation(async (...args) => { started++; await barrier; return original(...args); });
  const pending = inputs.map(input => recordTrustedGlbCode(input.buffer, input.origin));
  try {
    expect(trustedCodeStatus().intakes).toBe(2);
    await vi.waitFor(() => expect(started).toBe(1));
    setTrustedCodeSources([]); setTrustedCodeSources([http.foreign]);
  } finally { release(); await Promise.all(pending); }
  expect(hasTrustedCode('Sandbox', a)).toBe(false); expect(hasTrustedCode('Sandbox', b)).toBe(false);
  expect(trustedCodeStatus()).toMatchObject({ intakes: 0, intakeBytes: 0 });
});

it('U4: unknown text is never memoized', async () => {
  const before = trustedCodeStatus().memoizedSources;
  await Promise.all(Array.from({ length: 1000 }, () => checkTrustedCode('WebComponent', code())));
  expect(trustedCodeStatus().memoizedSources).toBe(before);
});

it('U4: content set and concurrent hashing have fixed budgets', async () => {
  const original = keys.nativeConsentKey; let active = 0, peak = 0;
  vi.spyOn(keys, 'nativeConsentKey').mockImplementation(async (...args) => {
    peak = Math.max(peak, ++active); await Promise.resolve();
    try { return await original(...args); } finally { active--; }
  });
  const texts = Array.from({ length: CONTENT_TRUST_LIMITS.keys + 30 }, code);
  const bytes = encodeByteGlb({ asset: { version: '2.0' }, nodes: texts.map(Code => ({ extras: { realvirtual: { WebComponent: { Code } } } })) });
  await intake(bytes);
  expect(peak).toBeLessThanOrEqual(CONTENT_TRUST_LIMITS.hashes);
  expect(trustedCodeStatus().keys).toBeLessThanOrEqual(CONTENT_TRUST_LIMITS.keys);
  expect(await checkTrustedCode('WebComponent', texts.at(-1)!)).toBe(false);
});

it('U4: twelve concurrent intakes serialize hashes and retain every queued source', async () => {
  const texts = Array.from({ length: 12 }, code);
  const inputs = await Promise.all(texts.map(text => fetched(glb(text))));
  const original = keys.nativeConsentKey;
  let release!: () => void; const barrier = new Promise<void>(r => { release = r; });
  let active = 0, peak = 0;
  vi.spyOn(keys, 'nativeConsentKey').mockImplementation(async (...args) => {
    peak = Math.max(peak, ++active); await barrier;
    try { return await original(...args); } finally { active--; }
  });
  const pending = inputs.map(input => parserByteOrigin(input.origin, { buffer: input.buffer, recoveredByRefetch: false }));
  try { await vi.waitFor(() => expect(active).toBe(1)); }
  finally { release(); await Promise.all(pending); }
  expect(peak).toBe(1);
  expect(texts.filter(text => hasTrustedCode('Sandbox', text))).toHaveLength(texts.length);
  expect(trustedCodeStatus()).toMatchObject({ intakes: 0, intakeBytes: 0, hashing: 0 });
});

it('U4: active and queued buffers have a count bound; overflow settles without waiting', async () => {
  const { recordTrustedGlbCode } = await import('../src/core/engine/rv-content-code-trust');
  const texts = Array.from({ length: CONTENT_TRUST_LIMITS.intakes + 2 }, code);
  const inputs = await Promise.all(texts.map(text => fetched(glb(text))));
  const original = keys.nativeConsentKey;
  let release!: () => void; const barrier = new Promise<void>(r => { release = r; });
  vi.spyOn(keys, 'nativeConsentKey').mockImplementation(async (...args) => { await barrier; return original(...args); });
  const pending = inputs.map(input => recordTrustedGlbCode(input.buffer, input.origin));
  try {
    expect(trustedCodeStatus().intakes).toBe(CONTENT_TRUST_LIMITS.intakes);
    expect(trustedCodeStatus().intakeBytes).toBeLessThanOrEqual(CONTENT_TRUST_LIMITS.intakeBytes);
    let overflowSettled = false;
    void Promise.all(pending.slice(CONTENT_TRUST_LIMITS.intakes)).then(() => { overflowSettled = true; });
    await vi.waitFor(() => expect(overflowSettled).toBe(true));
    expect(hasTrustedCode('Sandbox', texts.at(-1)!)).toBe(false);
  } finally { release(); await Promise.all(pending); }
  expect(texts.filter(text => hasTrustedCode('Sandbox', text))).toHaveLength(CONTENT_TRUST_LIMITS.intakes);
  expect(trustedCodeStatus()).toMatchObject({ intakes: 0, intakeBytes: 0, hashing: 0 });
});

it('U4: the byte bound counts an active buffer as well as a queued candidate', async () => {
  const { recordTrustedGlbCode } = await import('../src/core/engine/rv-content-code-trust');
  const input = await fetched(glb(code())), original = keys.nativeConsentKey;
  let release!: () => void; const barrier = new Promise<void>(r => { release = r; });
  const hash = vi.spyOn(keys, 'nativeConsentKey').mockImplementation(async (...args) => { await barrier; return original(...args); });
  const active = recordTrustedGlbCode(input.buffer, input.origin);
  let overflow: Promise<void> | undefined;
  try {
    await vi.waitFor(() => expect(hash).toHaveBeenCalledTimes(1));
    let settled = false;
    // At the per-buffer boundary, but too large in addition to the active GLB.
    overflow = recordTrustedGlbCode(new ArrayBuffer(CONTENT_TRUST_LIMITS.intakeBytes), input.origin).then(() => { settled = true; });
    await vi.waitFor(() => expect(settled).toBe(true));
    expect(trustedCodeStatus()).toMatchObject({ intakes: 1, intakeBytes: input.buffer.byteLength });
  } finally { release(); await Promise.all([active, overflow]); }
  hash.mockClear();
  await recordTrustedGlbCode(new ArrayBuffer(CONTENT_TRUST_LIMITS.intakeBytes + 1), input.origin);
  expect(hash).not.toHaveBeenCalled();
  expect(trustedCodeStatus()).toMatchObject({ intakes: 0, intakeBytes: 0, hashing: 0 });
});


it('child GLB: nested contained BIN code is inventoried despite forged DocHash/Path', async () => {
  const child = code(); await intake(embedded(embedded(glb(child))));
  expect(await checkTrustedCode('Sandbox', child)).toBe(true);
});

it('child GLB: references without contained bytes and foreign parents grant nothing', async () => {
  const child = code();
  const parent = encodeByteGlb({ asset: { version: '2.0', extras: { realvirtual: { parametricChildren: [
    { Family: 'Child', DocHash: await keys.nativeConsentKey('Sandbox', child), Path: `${http.foreign}/model.glb`, bufferView: 999, byteLength: 42 },
  ] } } } });
  await intake(parent); await intake(embedded(glb(child)), http.page);
  expect(await checkTrustedCode('Sandbox', child)).toBe(false);
});

it('U4 child GLB: recursion is bounded and the deepest code still asks', async () => {
  const child = code(); let bytes = glb(child);
  for (let i = 0; i < CONTENT_TRUST_LIMITS.depth + 2; i++) bytes = embedded(bytes);
  await intake(bytes); expect(await checkTrustedCode('Sandbox', child)).toBe(false);
});


it('listed placement ignores running main-document code while main still requires consent', async () => {
  const known = code(), unknown = code(); await intake(glb(known));
  const main = new Group(), placement = new Group(), own = new Object3D(), child = new Object3D();
  placement.userData._layoutId = 'listed-placement';
  own.userData.realvirtual = { WebComponent: { Code: unknown } };
  child.userData.realvirtual = { WebComponent: { Code: known } };
  main.add(own, placement); placement.add(child);
  const plugin = new WebComponentPlugin({ allowScripts: false }) as any;
  plugin.lastLoad = { result: { root: main }, viewer: {} };
  plugin.registry = { list: () => [{ ok: true, node: own, meta: { code: unknown } }] };
  expect(plugin.scriptsAllowedForRoot(placement)).toBe(true);
  expect(plugin.scriptsAllowedForRoot(main)).toBe(false);
  const consent = await import('../src/core/project/rv-code-consent');
  consent._resetCodeConsentForTests(); consent.registerCodeConsentHost('script');
  const pending = plugin.authorizeDocument(main, 1);
  expect(consent.pendingCodeConsent()).toMatchObject({ kind: 'script', origin: null, count: 1 });
  consent.answerCodeConsent(consent.pendingCodeConsent()!.id, false);
  expect(await pending).toBe(false);
  consent._resetCodeConsentForTests();
});
