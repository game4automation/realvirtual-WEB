// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * session-command-impl — the lazy bodies of `session.loadGlb`, `session.saveGlb` and `session.reset`
 * (plan-2852 P1b B). The rule lives here, on the arguments (commands-mcp 1); the origin only decides
 * whether a person is there to answer a question or to take a download.
 */

import { CommandError, type CommandContext, type CommandEnabled, type CommandImpl } from './rv-command-registry';
import type { SessionLoadGlbArgs, SessionResetArgs, SessionSaveGlbArgs } from './session-command-descriptors';
import {
  hasSessionOrigin, isSessionFile, loadSessionGlb, resetSession, saveSessionGlb, sessionSaveRefusal,
  type SessionOpenOutcome,
} from './session-file';

/** The one sentence for a file that did not arrive as a file (MCP, batch, macro, JSON). */
export const SESSION_FILE_ARG_REASON = 'A file cannot be handed over through MCP, a batch or a macro. Use Load GLB in the application.';
export const SESSION_RESET_UNAVAILABLE = 'Reset needs a session-only application with a start model.';

/** A click or key has a person in front of the screen; MCP, batch and signals do not. */
const interactive = (ctx: CommandContext): boolean => ctx.origin === 'ui' || ctx.origin === 'shortcut';

export const sessionLoadGlbImpl: CommandImpl<SessionLoadGlbArgs, SessionOpenOutcome> = {
  enabled(_ctx, args): CommandEnabled {
    return isSessionFile((args as { file?: unknown } | null | undefined)?.file)
      ? true : { reason: SESSION_FILE_ARG_REASON, kind: 'invalid-args' };
  },
  async run(ctx, args) {
    if (!isSessionFile(args?.file)) throw new CommandError(SESSION_FILE_ARG_REASON, undefined, 'invalid-args');
    if (!interactive(ctx)) throw new CommandError(SESSION_FILE_ARG_REASON, undefined, 'refused');
    return loadSessionGlb(args.file);
  },
};

export const sessionSaveGlbImpl: CommandImpl<SessionSaveGlbArgs, { fileName: string; bytes: number; downloaded: boolean }> = {
  enabled(): CommandEnabled {
    const reason = sessionSaveRefusal();
    return reason ? { reason, kind: 'refused' } : true;
  },
  run(ctx) {
    // MCP gets name and size only: the file stays with the browser, and nothing is marked saved.
    return saveSessionGlb(ctx.viewer, { download: interactive(ctx) });
  },
};

export const sessionResetImpl: CommandImpl<SessionResetArgs, SessionOpenOutcome> = {
  enabled(): CommandEnabled {
    return hasSessionOrigin() ? true : { reason: SESSION_RESET_UNAVAILABLE, kind: 'unavailable' };
  },
  async run(ctx, args) {
    if (!hasSessionOrigin()) throw new CommandError(SESSION_RESET_UNAVAILABLE, undefined, 'unavailable');
    const confirmed = args?.confirm === true;
    // Without a person to ask, only an explicit `confirm: true` discards the work (mcp-dialog-policy).
    if (!interactive(ctx) && !confirmed) {
      throw new CommandError('Reset discards every change since the start. Call it again with confirm: true.', undefined, 'refused');
    }
    return resetSession({ ask: !confirmed });
  },
};
