// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
export interface SchemaValueFinding {
  file: string;
  node: string;
  source: string;
  component: string;
  field: string;
  value: string;
  reason: string;
}
export function readGlbJson(buffer: Uint8Array | ArrayBuffer): { nodes?: Array<{ name?: string; extras?: Record<string, unknown> }> };
export function checkSchemaValues(json: object, file?: string): SchemaValueFinding[];
export function assertNoSchemaValueViolations(json: object, label: string): void;
export function scanGlbSchemaValues(roots: string[]): { checked: number; encrypted: string[]; findings: SchemaValueFinding[]; errors: Array<{ file: string; reason: string }> };
