// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * session-drop-rule — where a dropped GLB goes on a session-only page (plan-2852 P1b B, D27).
 *
 * One .glb that realvirtual wrote (it carries the document stamp) replaces the document: `session.loadGlb`,
 * with the question "Replace the current model?". Any other GLB stays what it always was — Add CAD as a part.
 * Everything else (several files, folders, other formats, a normal page) takes the ordinary import path.
 */

import { commandRegistry } from '../../core/hmi/rv-command-registry';
import { ensureSessionCommandsRegistered } from '../../core/hmi/session-command-descriptors';
import { peekGlbKind } from '../../core/hmi/session-glb-kind';
import { isSessionOnly } from '../../core/rv-session-policy';

/** True when the drop is one realvirtual document GLB on a session-only page. */
export async function dropIsSessionDocument(files: readonly File[]): Promise<boolean> {
  if (!isSessionOnly() || files.length !== 1 || !/\.glb$/i.test(files[0].name)) return false;
  return (await peekGlbKind(files[0])) === 'realvirtual';
}

/** Hand the file to `session.loadGlb` as a click would; its own question, finding and rollback apply. */
export async function loadDroppedSessionDocument(file: File): Promise<void> {
  ensureSessionCommandsRegistered();
  await commandRegistry.execute('session.loadGlb', { file }, { origin: 'ui' });
}
