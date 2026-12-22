// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { SignalRenameViewerLike } from '../engine/rv-signal-rename';
import { isReleased } from '../rv-release-gate';

/** Await this before acquiring a transaction or changing an override. */
export async function signalScopeResetWouldRename(
  viewer: SignalRenameViewerLike | null | undefined, nodePath: string,
  changes: Record<string, Record<string, unknown>>,
): Promise<boolean> {
  if (!isReleased('signals.placementLocal')) return false;
  const body = await import('./signal-scope-reset.body');
  return body.signalScopeResetWouldRename(viewer, nodePath, changes);
}
