// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { ImportFileGroup } from './rv-import-provider';

/** Optional diagnostics from asynchronous, content-based file grouping (plan-2639 D10). */
export type ImportGroupResult = { groups: ImportFileGroup[]; ignored?: File[]; notices?: ImportNotice[] };
/** What `CadImportProvider.group` may return; legacy synchronous providers remain valid. Type-only module: not in the eager graph. */
export type GroupOut = ImportFileGroup[] | Promise<ImportFileGroup[] | ImportGroupResult>;

export type ImportStage = 'development' | 'beta' | 'stable';
export type ImportOptionValue = string | number | boolean;
export interface ImportOptionField {
  key: string;
  label: string;
  type: 'bool' | 'number' | 'enum' | 'string';
  default: ImportOptionValue;
  modes?: readonly ('editor' | 'planner')[];
  help?: string;
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  values?: readonly { value: ImportOptionValue; label: string }[];
  when?: { key: string; equals: ImportOptionValue } | { companion: string };
  capability?: 'connect-convert';
  required?: boolean;
  unsetValue?: ImportOptionValue;
  path?: string;
}
export interface ImportNotice {
  severity: 'info' | 'warning' | 'error';
  text: string;
  setDefault?: { key: string; value: ImportOptionValue };
  blocks?: boolean;
}
export interface ImportSignature { offset: number; ascii?: string; hex?: string }
export interface ImportFormatDeclaration {
  id: string;
  label: string;
  extensions: readonly string[];
  signatures?: readonly ImportSignature[];
  sniff?: 'body';
  stage?: ImportStage;
  hint?: string;
  foreign?: readonly { label: string; signatures: readonly ImportSignature[]; refusal: string }[];
  companions?: readonly string[];
  gate?: string;
  killSwitch?: { key: string; off: readonly string[] };
}
export interface RegisteredImportFormat extends ImportFormatDeclaration { owner: string; stage: ImportStage }
export type ImportSniffResult = { formatId: string } | { refused: { label: string; refusal: string } } | null;

