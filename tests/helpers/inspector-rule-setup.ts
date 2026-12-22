// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, vi } from 'vitest';
import { act, cleanup } from '@testing-library/react';
import { loadRuleAdapters } from '../../src/core/hmi/rv-inspector-adapters';

export let inspectorRuleModules: Promise<void> | undefined;
export function warmInspectorRuleModules(): Promise<void> {
  return inspectorRuleModules ??= (async () => {
    await loadRuleAdapters();
    await import('../../src/core/hmi/rv-field-groups');
  })();
}


export function setupInspectorRuleClock() {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { cleanup(); vi.clearAllTimers(); vi.useRealTimers(); });
}

export async function prepareInspectorRules(metadataCalled: Promise<void>) {
  // Adapter and group imports followed by the mocked metadata invocation expose loader readiness.
  await act(async () => {
    await warmInspectorRuleModules();
    // ComponentSection's loadGroups is private on this branch; the mock signals its invocation.
    await metadataCalled;
  });
}

export async function releaseInspectorDraft() {
  // watchSection's zero-delay release inspects the editor's committed refusal state.
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}
