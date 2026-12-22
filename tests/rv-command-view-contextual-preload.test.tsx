// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2592 phase 3 fix round: a command view bound to a viewer preloads its contextual
 * implementation (`forContext`) for THAT viewer. Before, the view preloaded without a
 * viewer; with no attached/active viewer (a second viewer, a test rig) the preload was
 * refused, the view stayed "Loading…" and the ContextToolbar hid the action for good.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import { COMMAND_LOADING_REASON, CommandRegistry, type CommandContext, type CommandImpl } from '../src/core/hmi/rv-command-registry';
import { useCommandView } from '../src/core/hmi/rv-command-view';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';

function fakeViewer(name: string): RVViewer {
  return { name, modes: { activeMode: 'planner' }, selectionManager: { getSnapshot: () => ({ selectedPaths: [] as string[] }) } } as unknown as RVViewer;
}

/** The dispatch shape of a contextual command (mechanism-planner-dispatch): the body exists only after forContext. */
function contextual(seen: RVViewer[]): CommandImpl<never, unknown> {
  let body: CommandImpl<never, unknown> | undefined;
  return {
    async forContext(ctx: CommandContext) {
      seen.push(ctx.viewer);
      body = { enabled: (c) => (c.viewer === ctx.viewer ? true : { reason: 'other viewer' }), run: () => ({}) };
      return body;
    },
    enabled: (ctx, args) => body?.enabled(ctx, args) ?? { reason: COMMAND_LOADING_REASON },
    run: () => { throw new Error('not loaded'); },
  };
}

function Probe({ registry, viewer }: { registry: CommandRegistry; viewer: RVViewer }) {
  const view = useCommandView({ id: 'test.contextual', args: () => ({}), viewer }, registry);
  return <span data-testid="state">{view.disabled ? `disabled:${view.reason}` : 'enabled'}</span>;
}

afterEach(() => { cleanup(); setActiveAssetContext(null); });

describe('useCommandView preloads a contextual command for its own viewer', () => {
  it('without an attached or active viewer the view resolves for its viewer and becomes enabled', async () => {
    setActiveAssetContext(null);
    const registry = new CommandRegistry(), seen: RVViewer[] = [], viewer = fakeViewer('B');
    const impl = contextual(seen);
    registry.register({ id: 'test.contextual', label: 'Contextual', readOnly: false, scope: 'none', available: true,
      unavailableReason: 'unavailable', argsSchema: {}, impl: async () => impl });
    const { getByTestId } = render(<Probe registry={registry} viewer={viewer} />);
    await waitFor(() => expect(getByTestId('state').textContent).toBe('enabled'));
    expect(seen).toEqual([viewer]);
  });

  it('with another viewer attached, the view still resolves for its own viewer', async () => {
    const registry = new CommandRegistry(), seen: RVViewer[] = [], own = fakeViewer('B'), attached = fakeViewer('A');
    registry.attachViewer(attached);
    const impl = contextual(seen);
    registry.register({ id: 'test.contextual', label: 'Contextual', readOnly: false, scope: 'none', available: true,
      unavailableReason: 'unavailable', argsSchema: {}, impl: async () => impl });
    const { getByTestId } = render(<Probe registry={registry} viewer={own} />);
    await waitFor(() => expect(getByTestId('state').textContent).toBe('enabled'));
    expect(seen).toEqual([own]);
  });
});
