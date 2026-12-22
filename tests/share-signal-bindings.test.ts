// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { createSignalWriter } from '../src/core/engine/rv-signal-store';
import { decryptModelData, initFragmentSecret, resetFragmentSecretForTests } from '../src/core/hmi/password-gate';
import { bytesToBase64Url, encryptGlb, FRAGMENT_BYTES, randomBytes } from '../src/core/persistence/rv-crypto-utils';
import { RV_SIG_PLACEHOLDER } from '../src/core/persistence/rv-sig-verify';
import { signatureUnlockKey } from '../src/core/rv-sig-store';
import { bootSharedGlb } from '../src/core/share/rv-share-boot';
import { setSharedGlbDecryptor } from '../src/core/share/rv-share-decrypt';
import { clearSharedGlb } from '../src/core/share/rv-share-store';
import { SignalBindPlugin } from '../src/plugins/signal-bind/SignalBindPlugin';
import { createTestViewer } from './helpers/create-test-viewer';
import { shareGlbBytes } from './helpers/share-glb-fixture';

function driveGlb(gated: boolean) {
  const command = { componentAddress: '#axis', kind: 'direct-property', direction: 'plcOutput', enabled: true };
  return shareGlbBytes({
    scenes: [{ nodes: [0, 1, 2], extras: gated ? { rv_sig: RV_SIG_PLACEHOLDER } : {} }],
    nodes: [
      { name: 'Axis', extras: { realvirtual: {
        NodeId: 'axis', Drive: { Direction: 'LinearX' }, Drive_Simple: {},
        SignalLinks: { Mappings: [
          { ...command, slot: 'Forward', sourceKind: 'internal', sourceAddress: '#go', signal: 'Go' },
          { ...command, slot: 'Backward', sourceKind: 'connect', interfaceId: 'plc', signal: 'Reverse' },
          { componentAddress: '#axis', kind: 'direct-feedback', slot: 'IsAtPosition', enabled: true,
            direction: 'plcInput', sourceKind: 'internal', sourceAddress: '#pos', signal: 'Position' },
        ] },
      } } },
      { name: 'Go', extras: { realvirtual: { NodeId: 'go', PLCOutputBool: { Name: 'Go', Status: { Value: false } } } } },
      { name: 'Position', extras: { realvirtual: { NodeId: 'pos', PLCInputFloat: { Name: 'Position', Status: { Value: 0 } } } } },
    ],
  });
}

it.each([
  { encrypted: true, gated: false },
  { encrypted: true, gated: true },
  { encrypted: false, gated: false },
  { encrypted: false, gated: true },
])('Thomas 2026-12-14: only key + password enable external links at boot (encrypted $encrypted, signature gate $gated)', async ({ encrypted, gated }) => {
  const fragment = randomBytes(FRAGMENT_BYTES);
  const plain = driveGlb(gated);
  const payload = encrypted ? await encryptGlb(plain, 'password', fragment, { iterations: 1000 }) : plain;
  const handle = await createTestViewer('webgl', { desRunner: false, plannerSignalLinking: true });
  const { viewer } = handle;
  const restore = setSharedGlbDecryptor(bytes => decryptModelData(bytes, { cancellable: true }));
  const unlockKey = signatureUnlockKey('cell');
  try {
    resetFragmentSecretForTests();
    if (encrypted) {
      window.location.hash = '#k=' + bytesToBase64Url(fragment) + '&pw=password';
      initFragmentSecret();
    }
    localStorage.removeItem(unlockKey);
    viewer.use(new SignalBindPlugin());
    const url = encrypted ? 'https://files.example.org/cell.rve.glb' : 'https://files.example.org/cell.glb';
    const outcome = await bootSharedGlb(viewer, url, {
      fetch: { fetchImpl: async () => new Response(payload) },
    });
    expect(outcome).toEqual({ ok: true });
    expect(viewer.modelProvenance.source).toBe(encrypted ? 'share-encrypted' : 'own-url');
    // The plain share starts internal-only, then replays the same bytes with explicit consent.
    for (const trusted of encrypted ? [true] : [false, true]) {
      if (!encrypted && trusted) await viewer.allowCurrentModelLiveConnections();
      expect(viewer.modelProvenance.trusted).toBe(trusted);
      if (gated) {
        expect(viewer.logicRunState).toBe('gated');
        expect(viewer.signalBindingManager).toBeNull();
        expect(await viewer.activateGatedLogic()).toBe(true);
        // Exercise late activation again on the consent replay.
        localStorage.removeItem(unlockKey);
      }
      expect(viewer.signalBindingManager).not.toBeNull();
      const store = viewer.signalStore!;
      const manager = viewer.signalBindingManager!;
      expect(manager.getLinkedSourceNames().has('Reverse')).toBe(trusted);
      const drive = viewer.drives[0];
      const writer = createSignalWriter(store, 'test-plc', 'component');
      store.register('Reverse', '__iface__/Reverse', false, 'PLCOutputBool');
      store.registerSignalProvider({ interfaceId: 'plc', signal: 'Reverse' }, true);
      manager.tick(1 / 60);
      writer.set('Go', true);
      expect(drive.jogForward).toBe(true);
      writer.set('Go', false);
      expect(drive.jogForward).toBe(false);
      writer.set('Reverse', true);
      expect(drive.jogBackward).toBe(trusted);
      drive.StartPosition = 12;
      drive.reset();
      expect(store.get('Position')).toBe(12);
    }
  } finally {
    restore();
    resetFragmentSecretForTests();
    handle.dispose();
    clearSharedGlb();
    localStorage.removeItem(unlockKey);
  }
}, 90_000);
