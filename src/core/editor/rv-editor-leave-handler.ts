// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-editor-leave-handler — the open seam through which a mode switch that has
 * NO dialog (the `workspace.setMode` command, i.e. an agent or a macro) asks
 * the asset editor what happens to its unsaved document (LOP #450).
 *
 * The UI path leaves the editor through `requestMode`, whose exit guard asks the
 * human (Save / Discard / Cancel). A command cannot ask. Without this seam the
 * guard-free switch flushed a crash-recovery draft and put the PREVIOUS scene
 * back, so the build an agent had just made vanished from the target mode.
 *
 * The editor plugin (private) installs the handler while it is initialised; the
 * public core only calls it. Without an editor (community build) there is no
 * handler and nothing to ask. The origin of the call never changes the answer
 * (commands-mcp rule 1): the handler is reached only by the command, the
 * dropdown keeps its dialog.
 */

/** What the editor decided about its unsaved document when a command leaves it. */
export type EditorLeaveVerdict =
  /**
   * The switch may go on. `saved` is set when the document was written just now and
   * names it: the caller opens THAT document in the target mode. Absent = nothing was
   * at stake (clean, bound to the scene, no document), switch as usual.
   */
  | {
    readonly ok: true;
    readonly saved?: { readonly name: string; readonly documentId?: string; readonly path?: string };
  }
  /** The switch is refused: the document stays open and unsaved. */
  | { readonly ok: false; readonly error: string; readonly remedy: string };

export type EditorLeaveHandler = () => Promise<EditorLeaveVerdict>;

let _handler: EditorLeaveHandler | null = null;

/** Install (or clear with `null`) the handler. Returns a function that clears it again. */
export function setEditorLeaveHandler(handler: EditorLeaveHandler | null): () => void {
  _handler = handler;
  return () => { if (_handler === handler) _handler = null; };
}

export function getEditorLeaveHandler(): EditorLeaveHandler | null {
  return _handler;
}
