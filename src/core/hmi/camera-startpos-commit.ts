// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * camera-startpos-commit — the start-view change as a `setCamera` op in the
 * document the caller captured (plan-2343 R2-7). localStorage is written only
 * by the op's forward executor once the document admitted it; `prev` is read in
 * the op's queue slot. Without a SceneStore (embed, tests) the value is written
 * directly. Loaded on use, off the start path.
 */

import type { ModelCameraStart } from './camera-startpos-types';
import { clearStartPos, loadStartPos, saveStartPos } from './camera-startpos-store';
import type { SceneStore } from './scene/scene-store';
import { freshOpId } from '../ops/rv-op-utils';
import type { CameraStartActionResult } from '../../plugins/camera-startpos-plugin';

export async function commitCameraStart(
  sceneStore: SceneStore | null, key: string, preset: ModelCameraStart | null,
): Promise<CameraStartActionResult> {
  if (!sceneStore) {
    if (!preset) { clearStartPos(key); return 'ok'; }
    return saveStartPos(key, preset) ? 'ok' : 'save-failed';
  }
  try {
    const applied = await sceneStore.applyPlanned(() => ({
      op: { id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'setCamera', preset, prev: loadStartPos(key) },
      result: true,
    }));
    if (applied === null) return 'refused';
  } catch (e) {
    console.warn('[camera-startpos] start view not changed:', e);
    return 'refused';
  }
  // The executor swallows a storage failure (quota); report it honestly.
  if (preset && loadStartPos(key)?.savedAt !== preset.savedAt) return 'save-failed';
  return 'ok';
}