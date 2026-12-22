// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../../core/rv-viewer';
import { canvasesToRvImages, saveCanvasToProject } from './rv-frame-capture';

/** Reached only when an image tool explicitly receives draftId. */
export async function captureDraftImage(viewer: RVViewer | null | undefined, draftId: string, source: string, height?: number, savePath?: string): Promise<string> {
  try {
    if (!viewer) throw new Error('No viewer');
    if (typeof draftId !== 'string' || !draftId.trim()) throw new Error('draftId must be a non-empty string');
    const { renderBlueprintMosaic } = await import('@rv-private/geometry/rv-blueprint-mosaic');
    const { canvas, ...sidecar } = renderBlueprintMosaic(viewer, draftId, height);
    const saved = savePath?.trim() ? await saveCanvasToProject(canvas, savePath) : {};
    return canvasesToRvImages([{ canvas, mime: 'image/png', channel: 'mosaic' }], { ...sidecar, ...saved }, source);
  } catch (e) {
    return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
  }
}
