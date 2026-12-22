// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it } from 'vitest';
import { RVPlcRunner } from '@rv-private/plc/rv-plc-runner';
import { muDataPathStation } from './helpers/mu-data-path-station';
import { canonicalMuDataText } from '../src/core/engine/rv-mu-data-doc-types';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';

const cleanup: (() => void)[] = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(off => off()); resetProblemsForTests(); });

it('carries a 1 KB subtree from MU document through Reader and PLCInputText into a Virtual PLC STRING', async () => {
  // Each string stays inside the document's 256-unit scalar limit.
  const subtree = { z: 'z'.repeat(246), a: 'a'.repeat(246), nested: { z: 'x'.repeat(246), a: 'b'.repeat(246) } };
  const json = canonicalMuDataText(subtree);
  expect(json.ok).toBe(true);
  if (!json.ok) throw new Error(json.reason);
  expect(json.bytes).toBe(1024);
  const h = muDataPathStation({ Data: JSON.stringify({ order: subtree }) }, {}, { Field: 'order' });
  cleanup.push(h.dispose);
  h.reader.DataText = h.signal('ScanJson', '', 'PLCInputText');
  h.signalStore.setTextLimit('ScanJson', 2048); h.reader.reapplyConfig();
  const runner = new RVPlcRunner(h.signalStore, { scanDeadlineMs: 50 }); cleanup.push(() => runner.dispose());
  expect(await runner.deploy(`PROGRAM Main
    VAR_EXTERNAL input : STRING(2048); (* @signal: ScanJson *) END_VAR
    VAR seen : STRING(2048); END_VAR
    seen := input;
    END_PROGRAM`)).toEqual([]);
  // Local VAR values are returned to watch only while the online view is enabled.
  runner.setOnlineView(true);
  await runner.run(); h.read(); runner.tick(1 / 60);
  expect(h.feedback('ReadOK')).toBe(true); expect(h.signalStore.getText('ScanJson')).toBe(json.text);
  expect(runner.watch().get('input')).toBe(json.text); expect(runner.watch().get('seen')).toBe(json.text);
  expect(runner.snapshotState().mem?.get('seen')).toBe(json.text); expect(runner.state).toBe('running');
  expect(getProblems()).toEqual([]);
});
