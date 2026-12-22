// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Compatibility exports; scene op payloads and folding live together. */
export {
  assertRootComponentField, rootComponentsBeforeOps, rootComponentsFromOps, writeRootComponentPatch,
} from './rv-scene-edits';
export type { SetRootComponentFieldOp, RootComponentPatch } from './rv-scene-edits';
