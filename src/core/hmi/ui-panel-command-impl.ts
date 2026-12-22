// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';
import { commandRefusal } from '../rv-app-profile';
import { boolArg, pos2, rect4, stringArg } from './command-arg-validation';
import { getPanelState, setPanelCollapsed, setPanelGeometry, setPanelPosition } from './floating-panel-store';
import { mountedPanels, panelOpeners, registerPanelOpener, type PanelOpener } from './panel-registry';
import { getProblems } from './problems-store';
import { isProblemsPanelOpen, setProblemsPanelOpen, showProblems, subscribeProblemsPanelOpen } from './ProblemsPanel';
import { closeStatsHub, isStatsHubOpen, openStatsHub, subscribeStatsHub } from '../stats/stats-hub-store';
import {
  isEventQueueWindowOpen, setEventQueueWindowOpen, subscribeEventQueueWindow,
} from '../../plugins/sim-controller/event-queue-window-store';
import type { UiPanelArgs, UiPanelOpenArgs } from './ui-panel-commands';

export const uiPanel: CommandImpl<UiPanelArgs> = {
  enabled: () => true,
  run: (_ctx, args) => {
    stringArg('panelId', args?.panelId);
    if (args.rect === undefined && args.pos === undefined && args.collapsed === undefined) {
      throw new CommandError('At least one of rect, pos or collapsed is required');
    }
    // Validate the whole request before writing either field.
    if (args.rect !== undefined && args.pos !== undefined) throw new CommandError('rect and pos are mutually exclusive');
    if (args.pos !== undefined) pos2('pos', args.pos);
    if (args.rect !== undefined) rect4('rect', args.rect);
    if (args.collapsed !== undefined) boolArg('collapsed', args.collapsed);
    if (args.pos !== undefined) setPanelPosition(args.panelId, args.pos);
    if (args.rect !== undefined) setPanelGeometry(args.panelId, args.rect);
    if (args.collapsed !== undefined) setPanelCollapsed(args.panelId, args.collapsed);
    return { panelId: args.panelId, rect: args.rect, pos: args.pos, collapsed: args.collapsed };
  },
};


/**
 * A user's own gesture (toggle, X, Escape, shortcut) as opposed to an agent or
 * a replay. Used only to attribute a remembered preference (Problems), never to
 * decide whether a request may run (commands-mcp 1).
 */
const byUser = (ctx: CommandContext): boolean => ctx.origin === 'ui' || ctx.origin === 'shortcut';

/** Core tool windows whose open state lives in a store; other modules register theirs (panel-registry). */
const CORE_OPENERS: Readonly<Record<string, PanelOpener>> = {
  // Problems (plan-2578 P4): its toggle, X and Escape run these commands. The
  // user's own open/close is remembered (problems-store) — exactly what the
  // direct toggle and X did; an agent's open/close is not.
  'problems': {
    kind: 'tool',
    title: 'Problems',
    isOpen: () => isProblemsPanelOpen(),
    subscribe: subscribeProblemsPanelOpen,
    setOpen: (open, _target, ctx) => {
      if (!open) return setProblemsPanelOpen(false, byUser(ctx));
      if (getProblems().length === 0) return 'No problems to show';
      showProblems({ remember: byUser(ctx) });
    },
  },
  'stats-hub': {
    kind: 'tool', title: 'Statistics', isOpen: isStatsHubOpen, subscribe: subscribeStatsHub,
    setOpen: (open) => (open ? openStatsHub() : closeStatsHub()),
  },
  'des-event-queue': {
    kind: 'tool', title: 'Event Queue', isOpen: isEventQueueWindowOpen, subscribe: subscribeEventQueueWindow,
    setOpen: (open) => setEventQueueWindowOpen(open),
  },
};
for (const [id, opener] of Object.entries(CORE_OPENERS)) registerPanelOpener(id, opener);
/** Windows of the commercial experiment manager: `commercial-feature` while it is not installed. */
const COMMERCIAL_PANEL_IDS = ['des-experiment-matrix', 'des-matrix-runs'];

const openerOf = (id: string): PanelOpener | undefined => panelOpeners.get(id) ?? CORE_OPENERS[id];

export function listPanels() {
  const ids = new Set([...Object.keys(CORE_OPENERS), ...panelOpeners.keys(), ...mountedPanels.keys()]);
  return [...ids].sort().map((panelId) => {
    const m = mountedPanels.get(panelId);
    const opener = openerOf(panelId), target = opener?.currentTarget?.();
    // A docked window or an overlay is no mounted FloatingPanel: its opener knows (plan-2578 W11).
    const open = m?.open ?? opener?.isOpen?.() ?? false;
    return { panelId, title: m?.title ?? opener!.title, open, openable: !!opener,
      ...(opener?.kind === undefined ? {} : { kind: opener.kind }),
      ...(target === undefined ? {} : { target }) };
  });
}

export const uiPanelList: CommandImpl<never> = {
  enabled: () => true,
  run: () => ({ panels: listPanels() }),
};

function refuseUnknown(panelId: string, mounted: boolean): never {
  if (COMMERCIAL_PANEL_IDS.includes(panelId)) {
    throw new CommandError('experiment manager is a commercial module (realvirtual Commercial)',
      { module: 'des-experiments', panelId }, 'commercial-feature');
  }
  throw new CommandError(mounted ? `Panel '${panelId}' has no opener: open it from its own button` : `Unknown panel '${panelId}'`,
    { panels: listPanels().map(p => p.panelId) });
}

type PanelRequest = 'open' | 'close' | 'toggle';

/**
 * Whether the addressed window is open, for `ui.panel.toggle`: the opener's
 * `isOpen(target)` when it has one; else an `instances()` entry for exactly that
 * target; else the mounted window (with a target only while the opener's current
 * target is that target — a second target retargets, it does not close).
 */
function isPanelOpen(panelId: string, opener: PanelOpener | undefined, target: string | undefined): boolean {
  if (opener?.isOpen) return opener.isOpen(target);
  const instances = opener?.instances?.();
  if (instances && target !== undefined) return instances.some(i => i.target === target && (i.open ?? mountedPanels.get(i.panelId)?.open ?? false));
  const m = mountedPanels.get(opener?.currentPanelId?.(target) ?? panelId);
  if (!m?.open) return false;
  return target === undefined || opener?.currentTarget === undefined || opener.currentTarget() === target;
}

async function setOpen(ctx: CommandContext, args: UiPanelOpenArgs | undefined, request: PanelRequest): Promise<{ panelId: string; open: boolean; collapsed?: boolean }> {
  const refusal = commandRefusal(`ui.panel.${request}`, args, ctx.viewer);
  if (refusal !== null) throw new CommandError(refusal, undefined, 'unavailable');
  const panelId = stringArg('panelId', args?.panelId);
  let target = args?.target === undefined ? undefined : stringArg('target', args.target);
  // `stale`, so a view's request is re-dispatched once against the current context (register-window).
  if (ctx.signal?.aborted || ctx.isCurrent?.() === false) throw new CommandError('The document changed before opening the panel', undefined, 'stale');
  let opener = openerOf(panelId);
  const m = mountedPanels.get(panelId);
  // A mounted view of a registered window (a multi-instance window's instance
  // id) is answered by its opener and target, never by a direct close of the
  // view. Without its opener the window is unavailable: a refusal that changes
  // nothing (commands-mcp 2; the "unavailable" answer of tier-boundary 6).
  let openerId = panelId;
  if (!opener && m?.window) {
    openerId = m.window.panelId;
    opener = openerOf(openerId);
    if (target === undefined) target = m.window.target;
    if (!opener) {
      throw new CommandError(`Window '${openerId}' is unavailable: its feature or plugin is off`,
        { panelId: openerId }, 'unavailable');
    }
  }
  // A window that exists only for a target refuses an addressless open or
  // toggle BEFORE the toggle is derived (Codex N1): without this, a toggle with
  // no target would close whatever target is shown.
  if (target === undefined && request !== 'close' && opener?.targetRequired) {
    throw new CommandError(opener.targetRequired, { panelId: openerId }, 'invalid-args');
  }
  // Toggle: the window with exactly this target closes, anything else opens (or
  // retargets, or adds an instance for a multi-instance opener) — W2/W3.
  const open = request === 'toggle' ? !isPanelOpen(openerId, opener, target) : request === 'open';
  if (opener && !open) {
    // W5: the one capability that turns the closing half of a toggle into a
    // collapse — the ControlWindow / operator panel. `ui.panel.close` on it
    // still answers with its refusal below.
    if (request === 'toggle' && opener.collapseInsteadOfClose) {
      const id = opener.currentPanelId?.(target) ?? openerId;
      const collapsed = !getPanelState(id).collapsed;
      setPanelCollapsed(id, collapsed);
      return { panelId, open: true, collapsed };
    }
    // Any other surface that may not close says why and nothing runs
    // (commands-mcp 2, W11) — for a close and for a toggle alike.
    const closeRefusal = opener.closeRefusal?.(target);
    if (closeRefusal) throw new CommandError(closeRefusal, { panelId }, 'refused');
  }
  if (opener) {
    const refusal = await opener.setOpen(open, target, ctx);
    if (typeof refusal === 'string') throw new CommandError(refusal, { panelId });
  } else if (open || !m) {
    refuseUnknown(panelId, !!m);
  } else if (m.open) {
    // A mounted legacy window without an opener (W11 inventory) closes through
    // its own close button's callback.
    if (!m.close) throw new CommandError(`Panel '${panelId}' cannot be closed`, { panelId });
    m.close();
  }
  return { panelId, open };
}

export const uiPanelOpen: CommandImpl<UiPanelOpenArgs> = { enabled: () => true, run: (ctx, args) => setOpen(ctx, args, 'open') };
export const uiPanelClose: CommandImpl<UiPanelOpenArgs> = { enabled: () => true, run: (ctx, args) => setOpen(ctx, args, 'close') };
export const uiPanelToggle: CommandImpl<UiPanelOpenArgs> = { enabled: () => true, run: (ctx, args) => setOpen(ctx, args, 'toggle') };
