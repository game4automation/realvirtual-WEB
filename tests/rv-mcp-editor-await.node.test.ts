// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * LOP #450, half 2 - `web_editor_open` waits for the editor by SIGNAL: a failed
 * or handed-back activation and a dialog only a person can answer end the wait
 * with the real reason. The clock is fake and only advances in `sleep`, so a
 * failure answered before the budget can only have come from the signal.
 */

import { describe, expect, it } from 'vitest';
import type { ActiveAssetContext } from '../src/core/editor/active-asset-store';
import { awaitEditorContext, type EditorAwaitProbe } from '../src/plugins/mcp-bridge/rv-mcp-editor-await';

const CTX = { doc: { id: 'doc-new' } } as unknown as ActiveAssetContext;
const OLD = { doc: { id: 'old' } } as unknown as ActiveAssetContext;

function probe(over: Partial<EditorAwaitProbe> = {}) {
  let t = 0;
  const sleeps: number[] = [];
  const p: EditorAwaitProbe = {
    context: () => null,
    activeMode: () => 'editor',
    pendingDialog: () => null,
    now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    ...over,
  };
  return { p, sleeps, elapsed: () => t };
}

describe('awaitEditorContext', () => {
  it('returns the context as soon as it is there', async () => {
    const { p } = probe({ context: () => CTX });
    expect(await awaitEditorContext(p, 'old')).toEqual({ ctx: CTX });
  });

  it('ignores the previous document and waits for the new one', async () => {
    let calls = 0;
    const { p } = probe({ context: () => (++calls < 4 ? OLD : CTX) });
    expect(await awaitEditorContext(p, 'old')).toEqual({ ctx: CTX });
  });

  it('a slow load keeps its full budget', async () => {
    let calls = 0;
    const { p, elapsed } = probe({ context: () => (++calls > 500 ? CTX : null) });
    expect(await awaitEditorContext(p, undefined, 110_000)).toEqual({ ctx: CTX });
    expect(elapsed()).toBeGreaterThan(60_000);
  });

  it('answers at once, with the reason, when the editor mode was handed back', async () => {
    const { p, sleeps } = probe({ activeMode: () => 'hmi' });
    const r = await awaitEditorContext(p, undefined, 110_000);
    expect('error' in r && r.error).toMatch(/editor mode was left.*active mode: hmi.*Problems/s);
    expect(sleeps).toHaveLength(0);
  });

  it('answers at once when a dialog waits for a person, naming it', async () => {
    const { p, sleeps } = probe({ pendingDialog: () => 'draft-replay-failed' });
    const r = await awaitEditorContext(p, undefined, 110_000);
    expect('error' in r && r.error).toMatch(/dialog "draft-replay-failed"/);
    expect(sleeps).toHaveLength(0);
  });

  it('a failure that appears mid-wait ends the wait there', async () => {
    let mode = 'editor';
    let polls = 0;
    const { p, elapsed } = probe({ activeMode: () => { if (++polls === 6) mode = 'hmi'; return mode; } });
    const r = await awaitEditorContext(p, undefined, 110_000);
    expect('error' in r).toBe(true);
    expect(elapsed()).toBeLessThan(2_000);
  });

  it('a stalled load still ends at the budget, with a message that says so', async () => {
    const { p } = probe();
    const r = await awaitEditorContext(p, undefined, 5_000);
    expect('error' in r && r.error).toMatch(/did not activate within 5 s/);
  });
});
