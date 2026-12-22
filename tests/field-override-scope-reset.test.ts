// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { revertReferenceOverride } from '../src/core/hmi/rv-field-override';
import { registerFieldWriteCommand } from '../src/core/engine/rv-component-registry';
import { revertComponentOverride, writeOverride } from '../src/core/ops/rv-reference-guard';
import type { RVViewer } from '../src/core/rv-viewer';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { makeRenameFixture, node, plc } from './helpers/signal-rename-fixture';
vi.mock('../src/core/ops/rv-reference-guard', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/ops/rv-reference-guard')>(),
  overrideTargetOf: () => ({ referenceNode: {}, address: '#signal' }),
  fieldOverrideTargetOf: () => ({ referenceNode: {}, address: '#signal' }),
  overriddenFieldsOf: () => ['Comment', 'Global'],
  writeOverride: vi.fn(), revertComponentOverride: vi.fn(),
}));
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); setActiveEditTarget(null); });
describe('reference reset preflight (P2-17)', () => {
  for (const gate of [false, true]) for (const pairs of [false, true]) {
    it.each([undefined, 'Global'])(`checks actual runtime names before removing an override (gate=${gate}, pairs=${pairs}, field=%s)`, async field => {
      vi.stubGlobal('__RV_RELEASED_GATES__', gate ? ['signals.placementLocal'] : []);
      const f = makeRenameFixture(root => node('Start', pairs ? node('P', root, { LayoutObject: {} }) : root,
        plc('PLCInputBool', 'Start', { Global: true })));
      const path = pairs ? 'Asset/P/Start' : 'Asset/Start';
      const off = registerFieldWriteCommand('PLCInputBool', 'Global', 'signal.scopeField.set', () => gate);
      const viewer = Object.assign(f.viewer, { modes: { activeMode: 'hmi' }, markRenderDirty() {} }) as unknown as RVViewer;
      setActiveEditTarget({ available: true, persistsTo: 'none', inheritedFieldValue: () => false,
        setField() {}, unsetField() {}, async withTransaction(_label, fn) { await fn(); } });
      const before = JSON.stringify(f.root.toJSON());
      try {
        const result = await revertReferenceOverride(viewer, path, 'PLCInputBool', field);
        if (gate && pairs) {
          expect(result).toBe(false);
          expect(writeOverride).not.toHaveBeenCalled();
          expect(revertComponentOverride).not.toHaveBeenCalled();
        } else {
          expect(result).not.toBe(false);
          expect(field ? writeOverride : revertComponentOverride).toHaveBeenCalledTimes(1);
        }
        expect(JSON.stringify(f.root.toJSON())).toBe(before);
      } finally { off(); }
    });
  }
});
