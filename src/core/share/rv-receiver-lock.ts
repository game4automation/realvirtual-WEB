// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ModeId, ModeManager } from '../rv-mode-manager';
import { RECEIVER_MODES } from '../engine/rv-scene-settings-fields';
export { RECEIVER_MODES } from '../engine/rv-scene-settings-fields';

/** The one receiver mode set; the schema enum is guarded against this list. */
export type ReceiverMode = typeof RECEIVER_MODES[number];
export type ModeLockSource = 'deployment' | 'restricted' | 'share-link' | 'model' | 'demo';
export interface ReceiverLock { mode: ModeId; source: ModeLockSource }

export interface ReceiverLockInputs {
  deployment?: unknown;
  restricted?: boolean;
  /** Supplied by the link metadata reader (Phase 4). */
  linkMode?: unknown;
  modelMode?: unknown;
  demoViewer?: boolean;
  receiver: boolean;
  /** A mode absent from this build must fall through to the next source. */
  registered?: (mode: ModeId) => boolean;
}

export function effectiveReceiverLock(input: ReceiverLockInputs): ReceiverLock | null {
  const sources: ReadonlyArray<readonly [unknown, ModeLockSource]> = [
    [input.deployment, 'deployment'],
    [input.restricted ? 'viewer' : undefined, 'restricted'],
    [input.receiver ? input.linkMode : undefined, 'share-link'],
    [input.receiver ? input.modelMode : undefined, 'model'],
    [input.receiver && input.demoViewer ? 'viewer' : undefined, 'demo'],
  ];
  for (const [mode, source] of sources) {
    if (typeof mode === 'string' && mode.length > 0
        && (source === 'deployment' || (RECEIVER_MODES as readonly string[]).includes(mode))
        && (!input.registered || input.registered(mode))) {
      return { mode, source };
    }
  }
  return null;
}

/** Load facts, never inferred from a project's kind or from URL parameters. */
export interface ReceiverDocumentOrigin {
  shareBootSource?: unknown;
  hostedDeploy?: boolean;
  deliveredByDeployment?: boolean;
}

export function isReceiverDocument(origin: ReceiverDocumentOrigin): boolean {
  return ['share', 'share-encrypted', 'share-link-key', 'share-open', 'own-url'].some(s => s === origin.shareBootSource)
    || (origin.hostedDeploy === true && origin.deliveredByDeployment === true);
}

/** Origin and policy travel with a logical open, including internal reloads. */
export interface ReceiverOpenOptions {
  deliveredByDeployment?: boolean;
  demoViewer?: boolean;
  linkMode?: unknown;
  /** plan-2810 A3: a share package — save / copy / export / re-share locked for the whole open (D10). */
  exportLocked?: boolean;
}

/** The load must await mode entry before publishing completion to start layouts. */
export async function activateReceiverLock(modes: ModeManager, docGen: number, input: ReceiverLockInputs): Promise<boolean> {
  if (docGen !== modes.documentGeneration) return false;
  const lock = effectiveReceiverLock({ ...input, registered: mode => modes.has(mode) && modes.isAllowed(mode) });
  if (!lock) return true;
  const active = await modes.lock(lock.mode, { source: lock.source, docGen });
  return active && docGen === modes.documentGeneration;
}
