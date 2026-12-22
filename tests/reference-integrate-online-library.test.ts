// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it } from 'vitest';
import { ONLINE_LIBRARY_COPY_NOTICE, onlineLibraryCopyRefusal } from '../src/core/library/library-copy-policy';
import { copyLibraryDocumentIntoProject } from '../src/core/library/library-copy-into-project';
import { sceneOnlineLibraryCopyRefusal } from '../src/core/library/scene-library-copy-policy';
import { integrationTrustWorld, resetIntegrationTrustWorld, TRUST_LIBRARY } from './helpers/reference-integrate-trust-world';

let world: Awaited<ReturnType<typeof integrationTrustWorld>> | undefined;
beforeEach(resetIntegrationTrustWorld);
afterEach(async () => { await world?.dispose(); world = undefined; });

it('allows the E5 / 9.8 integration exception and retains the original copy and embed-export refusals', async () => {
  world = await integrationTrustWorld({ origin: 'online' });
  expect(onlineLibraryCopyRefusal(TRUST_LIBRARY), 'online source before integration').toBe(ONLINE_LIBRARY_COPY_NOTICE);
  expect(await copyLibraryDocumentIntoProject(TRUST_LIBRARY.sourceId, 'part'), 'Copy into project before integration')
    .toEqual({ kind: 'error', message: ONLINE_LIBRARY_COPY_NOTICE });
  await expect(world.store.exportSceneGlb({ embedReferences: true }), 'embedding while online reference exists')
    .rejects.toThrow(ONLINE_LIBRARY_COPY_NOTICE);
  await world.sw.integrate(['p']); await world.viewer.whenSceneReady();
  expect(world.find('p')?.userData.realvirtual?.IntegratedReference, 'online integration has archive').toBeDefined();
  expect(sceneOnlineLibraryCopyRefusal(world.viewer.currentModelRoot), 'integrated own content carries no active online reference').toBeNull();
  const exported = await world.store.exportSceneGlb({ embedReferences: true });
  expect(exported?.byteLength, `embed export after integration: size=${exported?.byteLength}`).toBeGreaterThan(0);
  expect(onlineLibraryCopyRefusal(TRUST_LIBRARY), 'original online source is still protected').toBe(ONLINE_LIBRARY_COPY_NOTICE);
  expect(await copyLibraryDocumentIntoProject(TRUST_LIBRARY.sourceId, 'part'), 'Copy into project after integration')
    .toEqual({ kind: 'error', message: ONLINE_LIBRARY_COPY_NOTICE });
});

it('refuses a logic-gated online part with unchanged bytes and no marker or held payload', async () => {
  world = await integrationTrustWorld({ origin: 'online', partBroken: true });
  const before = [...await world.bake()]; const stats = world.sw.stats();
  const verdict = world.viewer.placements.instanceOf(world.find('p')!)?.baked.signatureState;
  expect(verdict, `online actual verdict=${verdict}`).toMatch(/invalid|unverifiable/);
  await expect(world.sw.integrate(['p']), `online gated verdict=${verdict}`).rejects.toMatchObject({ code: 'integration-logic-gated' });
  expect([...await world.bake()], 'online document byte equality after refusal').toEqual(before);
  expect(world.sw.stats(), 'online marker cache after refusal').toEqual(stats);
  expect(world.sw.payloadBytes.size, 'online held payloads after refusal').toBe(0);
});
