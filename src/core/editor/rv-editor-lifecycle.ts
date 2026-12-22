// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-editor-lifecycle — "has the asset editor finished entering or leaving?"
 *
 * The editor runs its mode activation and deactivation as a queue of async
 * bodies (the way back reloads the scene it borrowed). A mode switch commits
 * long before that body ends, so a caller that leaves the editor and then acts
 * on the scene — the project switch's unload (decision 2026-11-13) — would race
 * the editor's own scene restore. The editor, wherever it is implemented,
 * reports the tail of its queue here; core waits on it without importing the
 * editor (tier boundary: core never imports commercial code).
 *
 * Without an editor this is always settled.
 */

import type { ProjectSwitchModes } from '../hmi/projects/unload-after-project-switch';

let tail: Promise<void> = Promise.resolve();

/** Record the tail of the editor's lifecycle queue. A rejection counts as settled. */
export function trackEditorLifecycle(queue: Promise<unknown>): void {
  tail = queue.then(() => undefined, () => undefined);
}

/** Resolves once the last recorded editor activation / deactivation has finished. */
export function whenEditorLifecycleSettled(): Promise<void> {
  return tail;
}

/** Leave the editor into `target` and wait until its way back has finished. */
export async function settleEditorSwitch(modes: ProjectSwitchModes, target: string, current?: () => boolean): Promise<boolean> {
  if (current?.() === false) return false;
  if (target !== 'editor') modes.setRestriction?.(null);
  if (modes.switchMode) {
    if (!await modes.switchMode(target, { current })) return false;
  } else if (modes.setModeAsync) {
    if (!await modes.setModeAsync(target, { current })) return false;
  } else {
    modes.setMode?.(target, { current });
  }
  await whenEditorLifecycleSettled();
  return modes.activeMode === target;
}
