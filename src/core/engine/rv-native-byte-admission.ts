// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { NativeByteInput } from './rv-native-byte-inventory';
import { hasNativeByteInput } from './rv-native-code-probe';
export { hasNativeByteInput };
import { readGlbJson } from './rv-binary-resources';
import { closedNativeOpenings, codeFreeMainLoads } from '../project/rv-native-lifecycle-hooks';

/** A declared child bundle is suspicious; only the lazy intake reads its payload. */
export function hasNativeGlb(bytes: ArrayBuffer | Uint8Array, root?: Object3D, json: unknown = readGlbJson(bytes)): boolean {
  return hasNativeByteInput({ json, root });
}

/** No promise or lazy import exists for an inventory without native code. */
export function intakeNativeBytesIfPresent(openId: number | undefined, input: NativeByteInput,
  mainDocument = false, current = () => true): Promise<unknown> | undefined {
  if (!hasNativeByteInput(input)) {
    if (mainDocument && openId && current() && !closedNativeOpenings.has(openId)) codeFreeMainLoads.add(openId);
    return;
  }
  return import('./rv-native-byte-intake').then(intake => {
    if (current()) return intake.intakeNativeBytes(openId, input, mainDocument, current);
  });
}

export function intakeNativeGlbIfPresent(openId: number | undefined, bytes: ArrayBuffer, root?: Object3D,
  current = () => true): Promise<unknown> | undefined {
  if (!hasNativeGlb(bytes, root)) return;
  return import('./rv-native-byte-intake').then(intake => {
    if (current()) return intake.intakeNativeGlb(openId, bytes, root, current);
  });
}
