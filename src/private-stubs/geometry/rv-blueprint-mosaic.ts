// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../../core/rv-viewer';
export function renderBlueprintMosaic(_viewer: RVViewer, _draftId: string, _height?: number): {
  canvas: HTMLCanvasElement; draftId: string; views: string[]; frame: { unit: string; up: string; space: string };
} {
  throw new Error('Blueprint draft mosaic unavailable in this edition');
}
