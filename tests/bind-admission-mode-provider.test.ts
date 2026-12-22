// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModeManager, type ModeHost } from '../src/core/rv-mode-manager';

type Providers = { registerRefusalProvider?: (id: string, fn: () => string | null) => () => void };
// The red baseline has no registration seam. An absent seam installs nothing;
// tests still reach the DOMAIN assertion (switch refused / canonical reason),
// never a missing-export or "not a function" setup failure.
const install = (m: ModeManager, fn: () => string | null) =>
  (m as ModeManager & Providers).registerRefusalProvider?.('editor', fn) ?? (() => {});
function world() {
  const host: ModeHost = {
    viewer: {} as ModeHost['viewer'],
    pluginsForMode: vi.fn(() => ({ enable: [], disable: [], activateHooks: [], deactivateHooks: [] })),
    enablePlugin: vi.fn(), disablePlugin: vi.fn(), callPlugin: vi.fn(), setContext: vi.fn(), emit: vi.fn(),
  };
  const modes = new ModeManager(host).register({ id: 'hmi', label: 'HMI' }).register({ id: 'editor', label: 'Editor' });
  modes.setMode('hmi');
  vi.mocked(host.emit).mockClear(); vi.mocked(host.pluginsForMode).mockClear();
  return { modes, host };
}
beforeEach(() => localStorage.removeItem('rv-active-mode'));
describe('plan-2650 9.12: provider ownership and synchronous mode admission', () => {
  it.each(['setMode', 'setModeAsync', 'requestMode'] as const)('%s refuses before guards, generation, hooks and events', async method => {
    const { modes, host } = world(); install(modes, () => 'Bind refused');
    const exit = vi.fn(() => true), enter = vi.fn(() => true);
    modes.registerExitGuard('hmi', exit); modes.registerEnterGuard('editor', enter);
    const gen = (modes as unknown as { _modeRequestGen: number })._modeRequestGen;
    const result = await modes[method]('editor');
    expect(modes.activeMode, 'a refusal leaves the active workspace intact').toBe('hmi');
    if (method !== 'setMode') expect(result).toBe(false);
    expect(modes.lastRefusal).toBe('Bind refused');
    expect(exit).not.toHaveBeenCalled(); expect(enter).not.toHaveBeenCalled();
    expect(host.emit).not.toHaveBeenCalled(); expect(host.pluginsForMode).not.toHaveBeenCalled();
    expect(host.callPlugin).not.toHaveBeenCalled(); expect(host.disablePlugin).not.toHaveBeenCalled();
    expect((modes as unknown as { _modeRequestGen: number })._modeRequestGen).toBe(gen);
  });
  it('replacement is owner-safe, disposal removes only the current provider', () => {
    const { modes } = world(); const old = install(modes, () => 'Old refusal');
    const current = install(modes, () => 'Current refusal'); old();
    expect(modes.refusalReason('editor')).toBe('Current refusal');
    current(); expect(modes.refusalReason('editor')).toBeNull();
  });
  it('the same synchronous read starts no guards or asynchronous loading', () => {
    const { modes, host } = world(); const provider = vi.fn(() => 'Bind refused');
    install(modes, provider); const enter = vi.fn(async () => true); modes.registerEnterGuard('editor', enter);
    expect(modes.refusalReason('editor')).toBe('Bind refused');
    expect(provider).toHaveBeenCalledTimes(1); expect(enter).not.toHaveBeenCalled(); expect(host.emit).not.toHaveBeenCalled();
  });
  it('rechecks after an await and clears stale lastRefusal for the next guard refusal', async () => {
    const { modes, host } = world(); let reason: string | null = null;
    install(modes, () => reason);
    let release!: (ok: boolean) => void;
    const off = modes.registerEnterGuard('editor', () => new Promise<boolean>(r => { release = r; }));
    const entry = modes.setModeAsync('editor'); reason = 'Late refusal'; release(true);
    expect(await entry).toBe(false); expect(modes.lastRefusal).toBe('Late refusal');
    expect(host.emit).not.toHaveBeenCalled();
    off(); reason = null; modes.registerEnterGuard('editor', () => false);
    expect(await modes.setModeAsync('editor')).toBe(false); expect(modes.lastRefusal).toBeNull();
  });
  it.each(['deployment', 'restricted', 'restore'] as const)('%s exemption survives awaits without leaking to explicit requests', async source => {
    const { modes, host } = world(); install(modes, () => 'Bind refused');
    let release!: (ok: boolean) => void;
    const enter = vi.fn(() => new Promise<boolean>(r => { release = r; }));
    const off = modes.registerEnterGuard('editor', enter);
    if (source === 'restore') { localStorage.setItem('rv-active-mode', 'editor'); modes.restore(); }
    else void modes.lock('editor', { source });
    expect(enter, 'system admission reaches the existing enter guards').toHaveBeenCalledTimes(1);
    release(true);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(modes.activeMode).toBe('editor');
    expect(host.emit).toHaveBeenCalledWith('mode-changed', { from: 'hmi', to: 'editor' });
    off(); modes.unlock(); await modes.setModeAsync('hmi');
    expect(await modes.requestMode('editor')).toBe(false); expect(modes.lastRefusal).toBe('Bind refused');
  });
});
