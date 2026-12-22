// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2718 follow-up (security, multi-viewer only): the open intent is realm-global, but an
 * opening id belongs to one viewer. Before the fix, `documentOpenId` returned the realm-global
 * intent for EVERY viewer, so a second viewer's open (or the last intent of a disposed viewer)
 * became another viewer's opening id, and native grants and one-shot consent tokens of one
 * opening applied to a foreign one (plan-2429 rule: a grant and a token belong to one opening).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Object3D } from 'three';
import { carryByteOrigin, type ByteOrigin } from '../src/core/engine/rv-script-trust';
import { buildVariant } from '../src/core/engine/rv-parametric-family';
import { registerNativeRuleRunner } from '../src/core/engine/rv-parametric-native';
import { requireParametricGeneratorConsent } from '../src/core/engine/rv-parametric-consent';
import { nativeConsentKey } from '../src/core/engine/rv-native-consent-key';
import { nativeGrants, NATIVE_GRANTS_STORAGE_KEY } from '../src/core/project/rv-native-grants';
import { createTestViewer } from './helpers/create-test-viewer';
import { nativeEditFixture } from './helpers/native-edit-fixture';
import { nativeByteGlb } from './helpers/native-byte-glb';

const CODE = 'function generate(v, parts, THREE, RV) { /* per-viewer opening test */ }';
const local: ByteOrigin = { originClass: 'local-input', sourceUrl: null };

const opened: Array<{ dispose(): void }> = [];
async function world() {
  const w = await nativeEditFixture(nativeByteGlb(CODE, { patch: json => {
    json.nodes[0].extras.realvirtual.NodeId = 'fam-native';
    Object.assign(json.nodes[0].extras.realvirtual.ParametricComponent.Params[0], { Min: 10, Max: 5000 });
  } }));
  opened.push(w);
  carryByteOrigin(w.viewer.currentModelRoot!, local);
  vi.spyOn(w.viewer.features, 'ensureForComponentTypes').mockResolvedValue(undefined);
  return w;
}
const build = (fam: Object3D, opts: Parameters<typeof buildVariant>[5]) => buildVariant(fam, undefined, undefined, false, fam, opts);

beforeEach(() => { localStorage.removeItem(NATIVE_GRANTS_STORAGE_KEY); });
afterEach(() => { for (const w of opened.splice(0).reverse()) w.dispose(); registerNativeRuleRunner(null); });

describe('plan-2718 follow-up: an opening id belongs to one viewer', () => {
  it('two viewers in one realm keep their own opening ids; a grant of viewer A is not one of viewer B', async () => {
    const a = await world();
    const idA = a.viewer.documentOpenId;
    const b = await world();
    const idB = b.viewer.documentOpenId;
    expect(idA).toBeGreaterThan(0);
    expect(idB).not.toBe(idA);
    // B's open must not move A to B's opening.
    expect(a.viewer.documentOpenId).toBe(idA);
    const key = await nativeConsentKey('Three', CODE);
    nativeGrants.answerConsent(idA, 'session', [key]);
    expect(nativeGrants.isGranted(a.viewer.documentOpenId, key)).toBe(true);
    expect(nativeGrants.isGranted(b.viewer.documentOpenId, key)).toBe(false);
    // Without its own grant, B refuses and never runs the code.
    const before = b.codes.length;
    expect(await build(b.family, { documentOpenId: b.viewer.documentOpenId }))
      .toMatchObject({ ok: false, error: { code: 'consent-required' } });
    expect(b.codes.length).toBe(before);
  });

  it('a one-shot token of viewer A never authorizes an opening of viewer B, even with B granted', async () => {
    const a = await world();
    const b = await world();
    const key = await nativeConsentKey('Three', CODE);
    nativeGrants.answerConsent(a.viewer.documentOpenId, 'session', [key]);
    nativeGrants.answerConsent(b.viewer.documentOpenId, 'session', [key]);
    a.installRunner();
    const token = await requireParametricGeneratorConsent(a.viewer, a.family);
    expect(token).not.toBeNull();
    const before = a.codes.length + b.codes.length;
    expect(await build(b.family, { nativeConsent: token!, documentOpenId: b.viewer.documentOpenId }))
      .toMatchObject({ ok: false, error: { code: 'parametric-generator-refused' } });
    expect(a.codes.length + b.codes.length).toBe(before);
  });

  it('an open context carrying viewer A\'s claimed id does not make viewer B share that opening', async () => {
    const a = await world();
    const b = await world();
    // A opens again: A claims the current intent N.
    await a.viewer.loadModel('native-edit-a.glb', { data: nativeByteGlb(CODE), preserveHierarchy: true });
    const idA = a.viewer.documentOpenId, idB = b.viewer.documentOpenId;
    expect(idB).not.toBe(idA);
    // B is handed an open context with A's id (scene-store fed the global intent before the fix): refused.
    await expect(b.viewer.loadModel('native-edit-b.glb', { data: nativeByteGlb(CODE), openContext: { openId: idA } }))
      .rejects.toThrow();
    expect(a.viewer.documentOpenId).toBe(idA);
    expect(b.viewer.documentOpenId).not.toBe(idA);
    const key = await nativeConsentKey('Three', CODE);
    nativeGrants.answerConsent(idA, 'session', [key]);
    expect(nativeGrants.isGranted(b.viewer.documentOpenId, key)).toBe(false);
  });

  it('a viewer created after a disposed one does not inherit the disposed viewer\'s opening or its grant', async () => {
    const a = await world();
    const idA = a.viewer.documentOpenId;
    const key = await nativeConsentKey('Three', CODE);
    nativeGrants.answerConsent(idA, 'session', [key]);
    a.dispose();
    const handle = await createTestViewer('webgl', { desRunner: false });
    try {
      expect(handle.viewer.documentOpenId).not.toBe(idA);
      expect(nativeGrants.isGranted(handle.viewer.documentOpenId, key)).toBe(false);
    } finally {
      handle.dispose();
    }
  });
});
