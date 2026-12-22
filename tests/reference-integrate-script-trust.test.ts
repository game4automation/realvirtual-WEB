// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Real WebComponentPlugin permission, byte loader and document history. */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { integrationTrustWorld, resetIntegrationTrustWorld } from './helpers/reference-integrate-trust-world';
import { computeWebComponentNodePath } from '../src/core/engine/rv-web-component-registry';
import { getProblems } from '../src/core/hmi/problems-store';
import { _resetCodeConsentForTests, scriptOriginConsentKey, setCodeConsent } from '../src/core/project/rv-code-consent';

let world: Awaited<ReturnType<typeof integrationTrustWorld>> | undefined;
beforeEach(async () => { await resetIntegrationTrustWorld(); _resetCodeConsentForTests(); });
afterEach(async () => { await world?.dispose(); world = undefined; _resetCodeConsentForTests(); });

it('refuses an actually running foreign online script even with the local preference and origin consent enabled', async () => {
  setCodeConsent(scriptOriginConsentKey('https://library.test'), true);
  world = await integrationTrustWorld({ origin: 'online', scripts: true });
  const script = world.find('trust-script')!; const plugin = world.scripts!;
  const path = computeWebComponentNodePath(script);
  expect(plugin.scriptsAllowed, 'local script preference is enabled').toBe(true);
  expect(plugin.scriptsAllowedFor(path), `real foreign permission at ${path}`).toBe(true);
  expect(plugin.instances.some(i => i.node === script && i.ok), `real running script at ${path}`).toBe(true);
  const before = [...await world.bake()]; const ops = [...world.store.document.ops]; const stats = world.sw.stats();
  await expect(world.sw.integrate(['p']), `foreign script ${path} would lose its origin boundary`)
    .rejects.toMatchObject({ code: 'integration-trust-lower' });
  expect([...await world.bake()], 'foreign script refusal preserves exact document bytes').toEqual(before);
  expect(world.store.document.ops, 'foreign script refusal preserves op log').toEqual(ops);
  expect(world.sw.stats(), 'foreign script refusal adds no marker').toEqual(stats);
  expect(world.sw.payloadBytes.size, 'foreign script refusal holds no payload').toBe(0);
  expect(getProblems().filter(p => p.code === 'integration-trust-lower'), 'one centrally reported refusal').toHaveLength(1);
});

it('refuses redo after undo and real script-permission revocation, preserving the scene and both history branches', async () => {
  world = await integrationTrustWorld({ scripts: true }); const plugin = world.scripts!;
  await world.sw.integrate(['p']); await world.viewer.whenSceneReady(); await plugin.whenWired();
  await world.store.undo(); await world.viewer.whenSceneReady(); await plugin.whenWired();
  await plugin.setAllowScripts(false);
  const script = world.find('trust-script')!; const path = computeWebComponentNodePath(script);
  expect(plugin.scriptsAllowedFor(path), `revoked actual permission at ${path}`).toBe(false);
  const before = [...await world.bake()]; const ops = [...world.store.document.ops]; const redo = [...world.store.document.redoBranch()];
  const stats = world.sw.stats();
  await expect(world.store.redo(), 'redo must recheck the live placement permission').rejects.toMatchObject({ code: 'integration-logic-gated' });
  expect([...await world.bake()], 'refused redo document bytes').toEqual(before);
  expect(world.store.document.ops, 'refused redo leaves current history intact').toEqual(ops);
  expect(world.store.document.redoBranch(), 'refused redo remains available in its branch').toEqual(redo);
  expect(world.sw.stats(), 'refused redo does not alter cached bases').toEqual(stats);
  expect(getProblems().filter(p => p.code === 'integration-logic-gated' && p.id.startsWith('integrate:')), 'one refused-redo Problems entry').toHaveLength(1);
});
