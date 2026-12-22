// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export function isWasmCompanionPath(path: string): boolean;
export function wasmOwnerPath(path: string): string;
export function copyWasmCompanions(source: string, destination: string): void;
export function stageWasmSourceTree(source: string, destination: string, allowPath?: (relativePath: string) => boolean): void;
