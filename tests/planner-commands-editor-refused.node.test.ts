// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Regression (Thomas 10.12.2026): the planner's placement commands act on the planner's
 * placement model, not on the asset editor's document. In the editor a placed part was
 * saved inline without its reference, and a removal left the node in the document.
 * These commands refuse there and direct callers to the editor document commands.
 */
import { describe, expect, it } from 'vitest';
import {
  PLACEMENT_IN_ASSET_EDITOR_REFUSED,
  createPlannerCommandDescriptors,
} from '../src/plugins/layout-planner/planner-commands';
import type { CommandContext, CommandImpl } from '../src/core/hmi/rv-command-registry';

const REFUSED = ['layout.place', 'layout.move', 'layout.remove', 'layout.snapAttach'];

function ctxIn(activeMode: string): CommandContext {
  const viewer = { modes: { activeMode }, getPlugin: () => undefined };
  return { viewer, doc: null, mode: activeMode, handle: null, selection: [] } as unknown as CommandContext;
}

async function implOf(id: string): Promise<CommandImpl<never, unknown>> {
  const d = createPlannerCommandDescriptors().find((x) => x.id === id);
  if (!d) throw new Error(`no descriptor ${id}`);
  return (await d.impl()) as CommandImpl<never, unknown>;
}

describe('planner placement commands in the asset editor', () => {
  it.each(REFUSED)('%s refuses in the asset editor with the reason', async (id) => {
    const impl = await implOf(id);
    expect(impl.enabled(ctxIn('editor'), {} as never)).toEqual({ reason: PLACEMENT_IN_ASSET_EDITOR_REFUSED, kind: 'refused' });
    for (const command of ['editor.placeAsset', 'editor.delete', 'editor.rename', 'editor.transform']) {
      expect(PLACEMENT_IN_ASSET_EDITOR_REFUSED).toContain(command);
    }
  });

  it.each(REFUSED)('%s keeps its own answer outside the editor', async (id) => {
    const impl = await implOf(id);
    const verdict = impl.enabled(ctxIn('planner'), {} as never);
    expect(verdict === true ? verdict : (verdict as { reason: string }).reason).not.toBe(PLACEMENT_IN_ASSET_EDITOR_REFUSED);
  });

  it('the eager impl carries the same refusal (the path a button takes)', () => {
    const d = createPlannerCommandDescriptors().find((x) => x.id === 'layout.place') as { eagerImpl?: CommandImpl<never, unknown> };
    expect(d.eagerImpl?.enabled(ctxIn('editor'), {} as never)).toEqual({ reason: PLACEMENT_IN_ASSET_EDITOR_REFUSED, kind: 'refused' });
  });

  it('planner commands outside the four are not wrapped', () => {
    const d = createPlannerCommandDescriptors().find((x) => x.id === 'layout.setParams') as { eagerImpl?: CommandImpl<never, unknown> };
    const verdict = d.eagerImpl?.enabled(ctxIn('editor'), {} as never);
    expect(verdict === true ? verdict : (verdict as { reason: string } | undefined)?.reason).not.toBe(PLACEMENT_IN_ASSET_EDITOR_REFUSED);
  });
});
