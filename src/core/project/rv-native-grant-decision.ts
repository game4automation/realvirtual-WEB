// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { nativeGrants, type NativeGrants } from './rv-native-grants';

/** The sole native execution decision. Deliberately takes neither provenance nor a viewer. */
export function nativeGrantDecision({ openId, key }: { openId?: number | null; key: string },
  grants: NativeGrants = nativeGrants): 'granted' | 'required' {
  return grants.isGranted(openId, key) ? 'granted' : 'required';
}
