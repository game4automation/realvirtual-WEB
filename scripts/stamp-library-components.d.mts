// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

export const LIBRARY_COMPONENT_DEFAULTS: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
export interface StampOptions { type?: string | null; defaultsFromSchema?: boolean }
export interface StampResult {
  buffer: Buffer;
  changed: boolean;
  summary: { nodeIds: number; collisions: number; bodyInserted: boolean; payload: string | null };
}
export function stampLibraryComponent(bytes: Buffer, options?: StampOptions): StampResult;
export function runStampCli(args: string[], log?: (message: string) => void): {
  plans: Array<StampResult & { file: string; metadataChanged: boolean; componentTypeChanged: boolean }>;
  manifestChanged: boolean;
};
