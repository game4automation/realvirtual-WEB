// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { bindFixture, enterEditor } from './helpers/bind-admission-fixture';
const boot = bindFixture();
it('plan-2650 9.2: logic gated does not refuse a document bind', { timeout: 120_000 }, async () => {
  const w = await boot();
  w.viewer.logicRunState = 'gated';
  expect(w.viewer.modes.refusalReason('editor')).toBeNull();
  expect(w.viewer.logicRunState).toBe('gated');
  const living = w.store.document;
  const doc = await enterEditor(w);
  expect(doc.document).toBe(living);
  expect(w.store.projectionSuspended).toBe(true);
  // Reprojection loads a fresh local authored GLB and recalculates its trust
  // verdict. Editor mode still prevents execution through the detached runtime.
  expect(w.viewer.runtime.isAttached).toBe(false);
});
