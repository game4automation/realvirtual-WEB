// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry, commandRegistry } from '../src/core/hmi/rv-command-registry';
import { setAppConfig } from '../src/core/rv-app-config';
import { setShareEnabled } from '../src/core/share/rv-share-setting';
import { ensureShareCommandsRegistered } from '../src/core/share/share-commands';
import { clearShareDialog, shareDialogRequested } from '../src/core/share/share-dialog-store';
import { dialogPolicyApplies } from '../src/plugins/mcp-bridge/rv-mcp-command-dialog-policy';

const viewer = { modes: { activeMode: 'viewer' } } as RVViewer;
beforeEach(() => { setAppConfig({}); localStorage.removeItem('rv-share-enabled'); clearShareDialog(); });
afterEach(() => { setAppConfig({}); localStorage.removeItem('rv-share-enabled'); clearShareDialog(); });

describe('share.open', () => {
  for (const origin of ['ui', 'mcp'] as const) {
    it(`refuses disabled sharing through ${origin}`, async () => {
      const registry = new CommandRegistry(); ensureShareCommandsRegistered(registry);
      expect(registry.enabled('share.open', {}, viewer)).toEqual({ reason: 'Sharing is disabled in settings' });
      expect(await registry.execute('share.open', {}, { origin, viewer })).toEqual({
        ok: false, kind: 'disabled', reason: 'Sharing is disabled in settings',
      });
      expect(shareDialogRequested()).toBe(false);
    });

    it(`refuses the administrator lock through ${origin} despite a stored opt-in`, async () => {
      setShareEnabled(true); setAppConfig({ share: { allowed: false } });
      const registry = new CommandRegistry(); ensureShareCommandsRegistered(registry);
      expect(await registry.execute('share.open', {}, { origin, viewer })).toEqual({
        ok: false, kind: 'disabled', reason: 'Sharing is disabled by your administrator',
      });
      expect(shareDialogRequested()).toBe(false);
    });

    it(`requests the human dialog through ${origin} when enabled`, async () => {
      setShareEnabled(true);
      const registry = new CommandRegistry(); ensureShareCommandsRegistered(registry);
      expect(await registry.execute('share.open', {}, { origin, viewer })).toEqual({ ok: true, value: { opened: true } });
      expect(shareDialogRequested()).toBe(true);
      clearShareDialog(); expect(shareDialogRequested()).toBe(false);
    });
  }

  it('registers eagerly and once per registry, without undo, macros or a separate tool', async () => {
    const registry = new CommandRegistry();
    ensureShareCommandsRegistered(registry); ensureShareCommandsRegistered(registry);
    expect(registry.list()).toHaveLength(1);
    const descriptor = registry.get('share.open')!;
    expect(descriptor).toMatchObject({ label: 'Share this model', readOnly: false, toolClass: 'edit', scope: 'none', available: true, argsSchema: {} });
    expect(await descriptor.impl()).toBe(descriptor.eagerImpl);
    expect(descriptor.macro).not.toBe(true);
    expect(descriptor.undoLabel).toBeUndefined(); expect(descriptor.mcp).toBeUndefined();
    ensureShareCommandsRegistered(commandRegistry);
    expect(dialogPolicyApplies('web_execute', { command: 'share.open' })).toBe(true);
  });
});
