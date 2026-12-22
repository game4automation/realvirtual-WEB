// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Set only by data readers; never taken from command JSON. */
export interface NativeEditOptions {
  /** Internal edit lifetime, checked again when a queued op reaches execution. */
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  /** Command completion boundary: the value and its undo entry now exist. */
  onRecorded?: () => void;
  nativeCodeSource?: 'loaded-macro' | 'bytes';
  /** Final definition of an atomic Accept, already checked before execution.
   * Recheck it while writing its fields, rather than admitting temporary pairs. */
  nativeDefinition?: Readonly<Record<string, unknown>>;
}
