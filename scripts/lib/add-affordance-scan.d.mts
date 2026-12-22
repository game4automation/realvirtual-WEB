// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export interface AddAffordanceFinding {
  line: number;
  kind: 'icon' | 'text';
  name: string;
}

export interface AddAffordanceTreeFinding extends AddAffordanceFinding {
  file: string;
}

export interface AddAffordanceException {
  file: string;
  kind: string;
  name: string;
  count: number;
  reason: string;
}

export interface AddAffordanceGroupedHit {
  file: string;
  kind: string;
  name: string;
  lines: number[];
  allowed: number;
}

export declare const ADD_ICON_NAMES: ReadonlySet<string>;
export declare const ADD_BUILDING_BLOCK: 'AddActionButton';
export declare function scanAddAffordances(source: string, fileName?: string): AddAffordanceFinding[];
export declare function scanTree(root: string, srcDir: string, options?: { skip?: string[] }): AddAffordanceTreeFinding[];
export declare function compareWithExceptions(
  findings: readonly AddAffordanceTreeFinding[],
  exceptions: readonly AddAffordanceException[],
): {
  unexplained: AddAffordanceGroupedHit[];
  stale: AddAffordanceException[];
  missingReason: AddAffordanceException[];
};
/** Frozen keys of an exception list: `"file|kind|name"` -> highest allowed count. */
export declare function checkExceptionBaseline(
  exceptions: readonly AddAffordanceException[],
  baseline: Readonly<Record<string, number>>,
): Array<{ key: string; problem: string }>;
