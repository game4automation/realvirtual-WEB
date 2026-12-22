// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2572 Phase 3 (R2 gap): the editor test run's typed viewer event and the
 * awaitable "before the test ends" hook list of SimulationRuntime.
 *
 * `emit` does not await listeners, so the test owner awaits
 * `runBeforeEditorTestEnd()` before it ends the run and reloads the authoring
 * scene. These tests pin the order, the isolation of a failing hook and the
 * release of a hook.
 */
import { describe, test, expect, vi } from 'vitest';
import { SimulationRuntime } from '../src/core/engine/rv-simulation-runtime';
import type { SimulationLoop } from '../src/core/engine/rv-simulation-loop';

function makeRuntime() {
  const emitted: Array<{ event: string; data: unknown }> = [];
  const loop = { setIntegrationEnabled: vi.fn() } as unknown as SimulationLoop;
  const runtime = new SimulationRuntime({
    getLoop: () => loop,
    getKernel: () => null,
    emit: (event, data) => { emitted.push({ event, data }); },
  });
  runtime._setAttached(false); // a detached workspace mode, as in the editor
  emitted.length = 0;
  return { runtime, emitted };
}

describe('SimulationRuntime editor-test event and hooks (plan-2572)', () => {
  test('editor-test-changed fires once per edge, never for an ignored begin or a repeated end', () => {
    const { runtime, emitted } = makeRuntime();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    runtime.beginEditorTest();
    runtime.beginEditorTest();   // ignored second owner
    runtime.endEditorTest();
    runtime.endEditorTest();     // idempotent
    warn.mockRestore();

    expect(emitted).toEqual([
      { event: 'runtime-attach-changed', data: { attached: true } },
      { event: 'editor-test-changed', data: { active: true } },
      { event: 'runtime-attach-changed', data: { attached: false } },
      { event: 'editor-test-changed', data: { active: false } },
    ]);
  });

  test('runBeforeEditorTestEnd awaits every hook in order while the test is still active', async () => {
    const { runtime } = makeRuntime();
    const order: string[] = [];
    const offA = runtime.beforeEditorTestEnd(async () => {
      await new Promise(r => setTimeout(r, 5));
      order.push(`a:${runtime.isEditorTestActive}`);
    });
    runtime.beforeEditorTestEnd(() => { throw new Error('boom'); });
    runtime.beforeEditorTestEnd(() => { order.push('c'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await runtime.runBeforeEditorTestEnd();          // no test active: nothing runs
    expect(order).toEqual([]);

    runtime.beginEditorTest();
    await runtime.runBeforeEditorTestEnd();
    expect(order).toEqual(['a:true', 'c']);           // a awaited before c; the throw did not stop c
    expect(warn).toHaveBeenCalledTimes(1);

    offA();
    order.length = 0;
    await runtime.runBeforeEditorTestEnd();
    expect(order).toEqual(['c']);                     // a released hook no longer runs
    runtime.endEditorTest();
    warn.mockRestore();
  });

  test('runBeforeEditorTestEndSync calls every hook synchronously, without awaiting', async () => {
    const { runtime } = makeRuntime();
    const order: string[] = [];
    let asyncDone = false;
    runtime.beforeEditorTestEnd(async () => { order.push('a'); await Promise.resolve(); asyncDone = true; });
    runtime.beforeEditorTestEnd(() => { order.push('b'); });
    runtime.runBeforeEditorTestEndSync();              // inactive: nothing
    expect(order).toEqual([]);
    runtime.beginEditorTest();
    runtime.runBeforeEditorTestEndSync();
    expect(order).toEqual(['a', 'b']);                // both called before return
    expect(asyncDone).toBe(false);                    // not awaited
    await Promise.resolve();
    runtime.endEditorTest();
  });
});
