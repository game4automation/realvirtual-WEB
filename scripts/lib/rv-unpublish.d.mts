// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export interface PreviewOptions {
  zone: string;
  code: string;
  registrations: Array<{ storageZone: string; target: string } | null>;
  list(prefix: string): Promise<unknown>;
}
export function previewUnpublish(options: PreviewOptions): Promise<string>;
