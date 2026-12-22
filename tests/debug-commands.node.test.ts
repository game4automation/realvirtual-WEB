// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * debug-commands.node.test.ts — plan-2467: `debug.setCategories` switches the
 * rv-debug categories at runtime (round trip through `debug.categories`), an
 * optional `durationSec` puts the previous state back (fake timers), unknown
 * categories are refused, and both are runtime commands (no undo, no macro;
 * set = edit, read = read).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry, type ExecuteResult } from '../src/core/hmi/rv-command-registry';
import { createDebugCommandDescriptors, getDebugCategories, setDebugCategories, _resetDebugCommandState } from '../src/core/hmi/debug-commands';
import { isDebugEnabled, isVerboseEnabled } from '../src/core/engine/rv-debug';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

type State = { categories: string[]; verbose: boolean; previous?: { categories: string[]; verbose: boolean }; revertsInSec?: number };

function setup() {
  const registry = new CommandRegistry();
  for (const d of createDebugCommandDescriptors()) registry.register(d);
  const exec = <T>(id: string, args: Record<string, unknown> = {}) => registry.execute<T>(id, args, { origin: 'mcp', viewer: {} as never });
  const run = async <T = State>(id: string, args: Record<string, unknown> = {}) => {
    const r: ExecuteResult<T> = await exec<T>(id, args);
    if (!r.ok) throw new Error(r.reason);
    return r.value;
  };
  return { exec, run };
}

beforeEach(() => { setDebugCategories([], false); });
afterEach(() => { _resetDebugCommandState(); setDebugCategories([], false); vi.useRealTimers(); });

describe('plan-2467 debug.setCategories', () => {
  it('round trip: set, read back, switch off with "none"', async () => {
    const { run } = setup();
    const set = await run('debug.setCategories', { categories: ['signal', 'drive'], verbose: true });
    expect(set.previous).toEqual({ categories: [], verbose: false });
    expect(set).toMatchObject({ categories: ['drive', 'signal'], verbose: true });
    expect(isDebugEnabled('signal') && isDebugEnabled('drive') && isVerboseEnabled()).toBe(true);
    expect(await run('debug.categories')).toMatchObject({ categories: ['drive', 'signal'], verbose: true });
    await run('debug.setCategories', { categories: 'none' });
    expect(getDebugCategories()).toEqual([]);
    expect(isVerboseEnabled()).toBe(true); // verbose untouched when omitted
    await run('debug.setCategories', { categories: 'all', verbose: false });
    expect(getDebugCategories()).toContain('plugins');
  });

  it('refuses unknown categories and bad durations before anything changes', async () => {
    const { exec } = setup();
    const bad = await exec('debug.setCategories', { categories: ['signal', 'bogus'] });
    expect(!bad.ok && bad.reason).toMatch(/Unknown debug categories: bogus/);
    expect((await exec('debug.setCategories', { categories: ['signal'], durationSec: 0 })).ok).toBe(false);
    expect((await exec('debug.setCategories', { categories: 'some' })).ok).toBe(false);
    expect(getDebugCategories()).toEqual([]);
  });

  it('durationSec reverts to the state before the first timed call', async () => {
    vi.useFakeTimers();
    const { run } = setup();
    setDebugCategories(['loader'], false);
    const first = await run('debug.setCategories', { categories: ['signal'], durationSec: 30 });
    expect(first.revertsInSec).toBe(30);
    vi.advanceTimersByTime(10_000);
    await run('debug.setCategories', { categories: ['signal', 'sensor'], verbose: true, durationSec: 30 });
    vi.advanceTimersByTime(29_000);
    expect(getDebugCategories()).toEqual(['sensor', 'signal']);
    vi.advanceTimersByTime(1_000);
    expect(getDebugCategories()).toEqual(['loader']);
    expect(isVerboseEnabled()).toBe(false);
  });

  it('runtime commands: no undo step, no macro line; set = edit, read = read', () => {
    const ds = createDebugCommandDescriptors();
    for (const d of ds) { expect(d.undoLabel).toBeUndefined(); expect(d.macro).toBeUndefined(); }
    expect(Object.fromEntries(ds.map((d) => [d.id, commandClassOf(d)]))).toEqual({ 'debug.setCategories': 'edit', 'debug.categories': 'read' });
  });
});
