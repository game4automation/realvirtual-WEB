// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { nativeLifecycleHooks } from './rv-native-lifecycle-hooks';
import * as nativeDocumentState from './rv-native-document-state';

/** Creation intent loads with the existing empty-GLB join, never startup.
 * Byte-seeded copies must not acquire permission to author native code. */
export function markSceneDocumentCreation(backend: object, documentId: string, bytes?: Uint8Array): void {
  if (bytes === undefined) nativeDocumentState.rememberNewEmptyDocument(backend, documentId);
}
nativeLifecycleHooks.markCreation = markSceneDocumentCreation;
