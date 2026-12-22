// SPDX-License-Identifier: AGPL-3.0-only

// Empty documents and signals-only documents fit well below 64 KiB. Larger
// rows keep their existing mode without an extra body read or geometry decode.
export const EMPTY_DOCUMENT_MAX_BYTES = 64 * 1024;

export function mayBeEmptyDocument(sizeBytes?: number): boolean {
  return sizeBytes === undefined || sizeBytes <= EMPTY_DOCUMENT_MAX_BYTES;
}
