// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach } from 'vitest';
import { nativeConsentKey } from '../../src/core/engine/rv-native-consent-key';
import { nativeGrants } from '../../src/core/project/rv-native-grants';

let nextOpenId = 100_000;
const openings: number[] = [];
afterEach(() => { for (const id of openings.splice(0)) nativeGrants.closeOpening(id); });

/** Synthetic grants for isolated geometry/workflow tests. Lifecycle and consent
 * gate tests use nativeEditFixture with real document openings and GLB bytes. */
export async function prepareNativeOpening(viewer: object, code?: string, granted = true): Promise<number> {
  const id = ++nextOpenId;
  Object.assign(viewer, { documentOpenId: id }); openings.push(id);
  if (granted) {
    nativeGrants.markNewEmptyModel(id);
    if (code !== undefined) await allowNativeTestCode(viewer, code);
  } else if (code !== undefined) nativeGrants.admitFromBytes(id, [await nativeConsentKey('Three', code)]);
  return id;
}

export async function allowNativeTestCode(viewer: object, code: string): Promise<void> {
  const id = (viewer as { documentOpenId: number }).documentOpenId;
  nativeGrants.admitFromEdit(id, await nativeConsentKey('Three', code));
}
