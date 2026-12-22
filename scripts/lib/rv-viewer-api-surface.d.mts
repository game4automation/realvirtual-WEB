// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export const VIEWER_MODULE: string;

export interface ViewerApiSurface {
  exports: string[];
  instance: string[];
  static: string[];
}

export function readViewerApiSurface(root: string): {
  surface: ViewerApiSurface;
  anyCount: number;
  anyEntries: string[];
  typescript: string;
};
