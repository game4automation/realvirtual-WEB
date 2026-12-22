// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { ImportFormatDeclaration } from './rv-import-format-types';
import { readLocalStorage } from '../rv-safe-storage';
export type { ImportStage, ImportSignature, ImportFormatDeclaration, RegisteredImportFormat, ImportSniffResult } from './rv-import-format-types';

/** True only when every declared format is explicitly switched off; inaccessible storage defaults on. */
export function declaredFormatsSwitchedOff(formats: readonly ImportFormatDeclaration[]): boolean {
  return formats.length > 0 && formats.every(({ killSwitch }) => {
    if (!killSwitch) return false;
    const value = readLocalStorage(killSwitch.key);
    return value !== null && killSwitch.off.includes(value);
  });
}

/** Eager metadata store; the loader checks kill switches, the lazy format list validates and filters. */
export class ImportFormatRegistry {
  private readonly entries = new Map<string, readonly ImportFormatDeclaration[]>();
  declare(owner: string, formats: readonly ImportFormatDeclaration[]): void {
    this.entries.set(owner, formats);
  }
  removeOwner(owner: string): void { this.entries.delete(owner); }
  raw(): readonly (readonly [string, readonly ImportFormatDeclaration[]])[] { return [...this.entries]; }
}
export const importFormatRegistry = new ImportFormatRegistry();
