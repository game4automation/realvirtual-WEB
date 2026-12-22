// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureMotionCommandsRegistered } from '../src/core/hmi/motion-command-descriptors';
import type { RVViewer } from '../src/core/rv-viewer';

describe('motion.connectFollower without Private', () => {
  it('keeps the descriptor discoverable and refuses without activating a feature', async () => {
    const registry = new CommandRegistry(); ensureMotionCommandsRegistered(registry);
    const ensure = vi.fn(), viewer = { modes: { activeMode: 'hmi' },
      features: { isDeclared: () => false, ensure }, selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
    } as unknown as RVViewer;
    expect(registry.get('motion.connectFollower')).toMatchObject({ readOnly: false, toolClass: 'edit',
      scope: 'authoring', macro: true, argsSchema: { group: 'string', index: 'number' } });
    expect(await registry.execute('motion.connectFollower', { group: '#group', index: 0 }, { viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, kind: 'unavailable', reason: expect.stringContaining('commercial virtual PLC') });
    expect(ensure).not.toHaveBeenCalled();
  });
});
