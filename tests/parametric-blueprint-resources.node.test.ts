// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { Group } from 'three';
import { parseParametricComponent } from '../src/core/engine/rv-parametric-component';
import { checkParametricMaterials, resolveFamilyInputs } from '../src/core/engine/rv-parametric-family';
import { BLUEPRINT_EXECUTOR_VERSION, BLUEPRINT_RESOURCE_MARKER, registerBlueprintExecutor } from '../src/core/engine/rv-parametric-blueprint';
import { canonicalJSON, sha256Hex } from '../src/core/engine/rv-parametric-hash';
import { requestParametricGeneratorConsent } from '../src/core/engine/rv-parametric-consent';
import { _resetCodeConsentForTests, answerCodeConsent, pendingCodeConsent, registerCodeConsentHost } from '../src/core/project/rv-code-consent';

const materials = [{ Name: 'Steel', ContentHash: 'a'.repeat(64) }];
const blueprintCode = 'function generate() { return {blueprint: {version:1, parts:[], ops:[]}}; }';
function family(Code = blueprintCode) {
  const node = new Group(); node.name = 'Family';
  node.userData.realvirtual = { ParametricComponent: { ApiVersion: 1, Params: [], Values: {}, Code, CodeHash: '', Materials: materials } };
  return node;
}
const unusedExecutor = () => { throw new Error('hashing must never execute geometry'); };
afterEach(() => { registerBlueprintExecutor(null); _resetCodeConsentForTests(); });

describe('blueprint resource declarations and input hash', () => {
  it('validates declarations without silently dropping invalid entries', () => {
    const raw = family().userData.realvirtual.ParametricComponent;
    expect(parseParametricComponent(raw)).toMatchObject({ ok: true });
    expect(() => checkParametricMaterials(materials)).not.toThrow();
    for (const Materials of [{}, [{ Name: '', ContentHash: 'a'.repeat(64) }], [{ Name: 'Steel', ContentHash: '' }], [...materials, ...materials]]) {
      expect(() => checkParametricMaterials(Materials)).toThrow(/Materials must/);
    }
  });

  it('keeps the shipped aluprofile family hash byte-identical to the legacy formula', async () => {
    const code = readFileSync(new URL('../examples/parametric/aluprofile.js', import.meta.url), 'utf8');
    const node = family(code);
    const before = await resolveFamilyInputs(node);
    const expected = await sha256Hex(canonicalJSON({ ApiVersion: 1, CodeHash: before.codeHash, Values: {}, PartsHash: await sha256Hex('[]') }));
    expect(before.inputHash).toBe(expected);
    registerBlueprintExecutor(unusedExecutor, 99);
    node.userData.realvirtual.ParametricComponent.Materials = [{ Name: 'Other', ContentHash: 'b'.repeat(64) }];
    expect((await resolveFamilyInputs(node)).inputHash).toBe(expected);
  });

  it('hashes declarations and both implementation versions only for blueprint rules', async () => {
    const node = family();
    const generated = new Group(); generated.name = '_Generated'; node.add(generated);
    generated.userData[BLUEPRINT_RESOURCE_MARKER] = (await resolveFamilyInputs(node)).codeHash;
    registerBlueprintExecutor(unusedExecutor, 1);
    const first = await resolveFamilyInputs(node);
    const expected = await sha256Hex(canonicalJSON({ ApiVersion: 1, CodeHash: first.codeHash, Values: {}, PartsHash: await sha256Hex('[]'),
      Blueprint: { ExecutorVersion: BLUEPRINT_EXECUTOR_VERSION, GeometryFactoryVersion: 1, Materials: materials } }));
    expect(first.inputHash).toBe(expected);
    node.userData.realvirtual.ParametricComponent.Materials = [{ Name: 'Steel', ContentHash: 'b'.repeat(64) }];
    const changed = (await resolveFamilyInputs(node)).inputHash;
    expect(changed).not.toBe(first.inputHash);
    registerBlueprintExecutor(unusedExecutor, 2);
    expect((await resolveFamilyInputs(node)).inputHash).not.toBe(changed);
  });

  it.each([
    'function generate(){ const blueprint = "blueprint"; return {nodes: [{name: blueprint, positionMm:[0,0,0]}]}; }',
    'function generate(){ return {messages: [{level:"info", text:"blueprint"}]}; }',
  ])('keeps incidental blueprint source text on the byte-identical legacy hash', async code => {
    const node = family(code);
    const first = await resolveFamilyInputs(node);
    const expected = await sha256Hex(canonicalJSON({ ApiVersion: 1, CodeHash: first.codeHash, Values: {}, PartsHash: await sha256Hex('[]') }));
    expect(first.inputHash).toBe(expected);
    registerBlueprintExecutor(unusedExecutor, 123);
    node.userData.realvirtual.ParametricComponent.Materials = [{ Name: 'Changed', ContentHash: 'c'.repeat(64) }];
    expect((await resolveFamilyInputs(node)).inputHash).toBe(expected);
    const generated = new Group(); generated.name = '_Generated'; node.add(generated);
    generated.userData[BLUEPRINT_RESOURCE_MARKER] = 'stale-code-hash';
    expect((await resolveFamilyInputs(node)).inputHash).toBe(expected);
  });
});

describe('parametric script consent adapter', () => {
  it('allows own local input and fails closed for foreign bytes without a dialog host', async () => {
    expect(await requestParametricGeneratorConsent({ originClass: 'local-input', sourceUrl: null }, {})).toBe(true);
    expect(await requestParametricGeneratorConsent({ originClass: 'foreign-or-unknown', sourceUrl: null }, {})).toBe(false);
  });
  it('uses the existing consent queue and permits a retry after refusal', async () => {
    const off = registerCodeConsentHost('script');
    const origin = { originClass: 'foreign-or-unknown' as const, sourceUrl: 'https://example.org/family.glb', sourceOrigin: 'https://example.org' };
    const scope = {};
    try {
      const first = requestParametricGeneratorConsent(origin, scope);
      // The adapter is lazy; wait for its dynamic import to reach the queue.
      await import('../src/core/project/rv-code-consent');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(pendingCodeConsent()).toMatchObject({ kind: 'script', origin: origin.sourceOrigin });
      answerCodeConsent(pendingCodeConsent()!.id, false);
      expect(await first).toBe(false);
      const retry = requestParametricGeneratorConsent(origin, scope);
      await new Promise(resolve => setTimeout(resolve, 0));
      answerCodeConsent(pendingCodeConsent()!.id, true);
      expect(await retry).toBe(true);
    } finally { off(); }
  });
});
