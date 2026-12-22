// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export const TARGETS: readonly { id: string; literal: RegExp }[];

export interface DiscoveredGuard { guard: string; target: string; raw: boolean }

export interface GuardInventoryEntry {
  guard: string;
  target: string;
  reads: 'raw-import' | 'path';
  role: string;
  scans: string[];
  assertsAbsence: boolean;
  governs: string[];
  anchors: string[];
}

export const DESTINATIONS: Readonly<Record<string, (path: string) => boolean>>;
export function destinationFiles(root: string, target: string): string[];
export function candidateFiles(root: string): string[];
export function guardNamesScan(source: string, file: string): boolean;
export function targetLiterals(source: string): { target: string; literal: string; raw: boolean }[];
export function discoverGuards(root: string): DiscoveredGuard[];
export function anchorsOf(guardText: string, targetText: string): string[];
export function assertsAbsence(guardText: string, target?: string): boolean;
export function buildInventory(root: string, previous?: readonly Partial<GuardInventoryEntry>[]): GuardInventoryEntry[];
