// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAssetReference } from '../src/core/engine/rv-asset-reference';
import * as payloads from '../src/core/hmi/scene/rv-integrate-payload';
import { integrationTrustWorld, resetIntegrationTrustWorld } from './helpers/reference-integrate-trust-world';
import { setVariantInScene } from '../src/core/hmi/rv-run-lease';

vi.mock('../src/core/hmi/scene/rv-integrate-payload', async original => {
  const actual = await original<typeof import('../src/core/hmi/scene/rv-integrate-payload')>();
  return { ...actual, storePayload: vi.fn(actual.storePayload) };
});
let world: Awaited<ReturnType<typeof integrationTrustWorld>> | undefined;
beforeEach(async () => { await resetIntegrationTrustWorld(); vi.mocked(payloads.storePayload).mockClear(); });
afterEach(async () => { await world?.dispose(); world = undefined; setVariantInScene(false); vi.restoreAllMocks(); });

async function unchangedRefusal(code: string, recursive = false, beforeRead = true) {
  const w = world!; const before = [...await w.bake()];
  const ops = [...w.store.document.ops]; const stats = w.sw.stats();
  const read = vi.spyOn(w.viewer.placements, 'decodeFreshModel');
  await expect(w.sw.integrate(['p'], { recursive }), `code=${code}, recursive=${recursive}, stats=${JSON.stringify(stats)}`)
    .rejects.toMatchObject({ code });
  expect([...await w.bake()], `document bytes after ${code}`).toEqual(before);
  expect(w.store.document.ops, `op log after ${code}`).toEqual(ops);
  expect(w.sw.stats(), `marker cache after ${code}`).toEqual(stats);
  expect(w.sw.payloadBytes.size, `held payloads after ${code}`).toBe(0);
  expect(payloads.storePayload, `content-addressed writes after ${code}`).not.toHaveBeenCalled();
  if (beforeRead) expect(read, `fresh source reads after ${code}`).not.toHaveBeenCalled();
  else expect(read, `late refusal ${code} after source capture`).toHaveBeenCalled();
  expect(getAssetReference(w.find('p')!), `reference retained after ${code}`).not.toBeNull();
}

describe('integration trust before any marker or payload write', () => {
  it.each(['online', 'local', 'project'] as const)('integrates an unsigned %s part in an unsigned own document', async origin => {
    world = await integrationTrustWorld({ origin });
    const p = world.find('p');
    expect(p, `${origin}: placement exists, progress=${JSON.stringify(world.viewer.placements.progress)}`).toBeDefined();
    const instance = world.viewer.placements.instanceOf(p!);
    expect(instance?.baked.signatureState, `${origin}: actual loaded verdict`).toBe('none');
    await world.sw.integrate(['p']); await world.viewer.whenSceneReady();
    expect(world.find('p')?.userData.realvirtual?.IntegratedReference, `${origin}: archive after integration`).toBeDefined();
    expect(world.viewer.registry!.auditIdIndex(), `${origin}: id index`).toEqual({ unindexed: [], stale: [], wrong: [] });
  });

  it('refuses a broken inner part in recursive mode without writing or changing the document', async () => {
    world = await integrationTrustWorld({ nestedBroken: true });
    const inner = world.find('inner-placement');
    const verdict = inner && world.viewer.placements.instanceOf(inner)?.baked.signatureState;
    expect(verdict, `inner actual verdict=${verdict}`).toMatch(/invalid|unverifiable/);
    await unchangedRefusal('integration-logic-gated', true);
  });

  it('also checks a retained inner reference whose containing trust boundary disappears', async () => {
    world = await integrationTrustWorld({ nestedBroken: true });
    await unchangedRefusal('integration-logic-gated', false);
  });

  it.each(['disabled', 'loading', 'missing'] as const)('refuses a %s reference before source capture', async reason => {
    world = await integrationTrustWorld({ disabled: reason === 'disabled' });
    if (reason === 'loading') vi.spyOn(world.viewer.placements, 'state', 'get').mockReturnValue('materializing');
    if (reason === 'missing') vi.spyOn(world.viewer.placements, 'instanceOf').mockReturnValue(null);
    await unchangedRefusal(reason === 'disabled' ? 'integration-disabled-reference' : `integration-reference-${reason}`);
  });

  it('refuses a gated document and succeeds after explicit release when part and document trust match', async () => {
    world = await integrationTrustWorld({ bothBroken: true });
    expect(world.viewer.logicRunState, `document state=${world.viewer.getSignatureState()}`).toBe('gated');
    await unchangedRefusal('integration-logic-gated');
    const activated = await world.viewer.activateGatedLogic();
    expect(activated, `release result=${activated}, run=${world.viewer.logicRunState}`).toBe(true);
    await world.sw.integrate(['p']); await world.viewer.whenSceneReady();
    expect(world.find('p')?.userData.realvirtual?.IntegratedReference, 'released matching-trust part integrated').toBeDefined();
  });

  it('uses the loader verdict for a signed document and refuses a weaker part even after release', async () => {
    world = await integrationTrustWorld();
    // rv-sig-verify.test.ts generates Ed25519 keys but passes a test root only
    // to verifyRvSigDirect. Viewer loads pin the production root; its private
    // key (and a reusable signed document fixture) is not available in tests.
    vi.spyOn(world.viewer, 'getSignatureState').mockReturnValue('valid');
    await unchangedRefusal('integration-logic-gated');
    vi.spyOn(world.viewer, 'allowUntrustedLogic', 'get').mockReturnValue(true);
    await unchangedRefusal('integration-trust-lower');
  });

  it('keeps an accepted marker saveable when persistent payload storage throws', async () => {
    world = await integrationTrustWorld();
    vi.mocked(payloads.storePayload).mockRejectedValueOnce(new Error('storage failed after acceptance'));
    await expect(world.sw.integrate(['p']), 'persistent storage failure is a warning after acceptance').resolves.toBeUndefined();
    const marker = world.store.document.ops.at(-1)!;
    expect(marker.kind, `accepted marker kind=${marker.kind}`).toBe('integrateReference');
    expect(world.sw.payloadBytes.size, 'accepted payload remains in session memory').toBe(1);
    expect((await world.bake()).byteLength, 'next planner bake succeeds from the committed base').toBeGreaterThan(0);
    const { getProblems } = await import('../src/core/hmi/problems-store');
    expect(getProblems().filter(p => p.code === 'integration-payload-session-only'), 'one persistence warning').toHaveLength(1);
  });

  it('refuses an active variant before touching bytes or payloads', async () => {
    world = await integrationTrustWorld(); setVariantInScene(true);
    await unchangedRefusal('integration-variant-active');
  });

  it('rechecks trust in the op queue and leaves no persistent payload after a late revocation', async () => {
    world = await integrationTrustWorld();
    const w = world; const apply = w.store.applyOp.bind(w.store);
    vi.spyOn(w.store, 'applyOp').mockImplementationOnce(async op => {
      vi.spyOn(w.viewer, 'getSignatureState').mockReturnValue('valid');
      await apply(op);
    });
    await unchangedRefusal('integration-logic-gated', false, false);
  });
});
