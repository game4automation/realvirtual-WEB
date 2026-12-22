// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it } from 'vitest';
import { makeSyncFixture, node, plc } from './helpers/signal-sync-fixture';
import { ensureOwnNodeIds } from '../src/core/engine/rv-node-id';
import { buildPlcIndex } from '../src/core/hmi/connect-plc-index';
import type { ConnectInterface } from '../src/core/hmi/connect-types';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { clearSignalUpdateHints, reportSignalUpdateHints } from '../src/plugins/connect-signal-update-hints';

afterEach(clearAllProblems);

it('offers only previews on open, reuses the address hint and retires stale offers without edits', () => {
  const legacy = 'Motor__Q0_0____Run';
  const f = makeSyncFixture(root => {
    node('Motor', root, plc('PLCOutputBool', legacy, { Comment: 'Main motor' }));
    node('Auto', root, plc('PLCInputBool', 'Auto', { Comment: '%I0.2 · Automatic' }));
    node('Speed', root, plc('PLCOutputFloat', 'Speed'));
    node('Mapped', root, plc('PLCOutputBool', 'Mapped'));
    ensureOwnNodeIds(root);
  });
  f.registry.registerDocument(f.root);
  const interfaces: ConnectInterface[] = [{ id: 'machine', type: 'S7', enabled: true, signals: [
    { type: 'PLCOutputBool', name: legacy, protocolAddress: '%Q0.0', comment: 'Run', record: false },
    { type: 'PLCOutputFloat', name: 'Speed', protocolAddress: 'QD2', comment: 'Line speed', record: false },
  ] }];
  const manager = { connectMappingsForTarget: (name: string) => name === 'Mapped' ? [{ signal: 'PLC.Run' }] : [] };
  Object.assign(f.viewer, { signalBindingManager: manager });
  const extras = () => JSON.stringify(f.root.children.map(n => n.userData.realvirtual));
  const before = [extras(), JSON.stringify(interfaces)];
  const refresh = () => reportSignalUpdateHints(f.viewer, interfaces);
  const findings = () => getProblems().filter(p => ['signal-update', 'signal-comment-address'].includes(p.code));
  refresh();
  f.store.setPlcIndex(buildPlcIndex(interfaces));
  refresh();
  refresh();
  expect(findings()).toHaveLength(4);
  expect(findings().every(p => p.severity === 'info')).toBe(true);
  expect(findings().map(p => p.action?.commandId).sort()).toEqual([
    'editor.signalAdoptPlcCommentsCheck', 'editor.signalMigrateAddressesCheck', 'editor.signalRename', undefined,
  ]);
  expect(findings().find(p => p.action?.commandId === 'editor.signalRename')?.action?.args)
    .toMatchObject({ newName: 'Motor', dryRun: true });
  expect([extras(), JSON.stringify(interfaces)]).toEqual(before);
  f.store.setPlcIndex(undefined);
  refresh();
  expect(findings()).toHaveLength(2);
  clearSignalUpdateHints();
  expect(findings().map(p => p.code)).toEqual(['signal-comment-address']); // owned by P3 teardown
});
