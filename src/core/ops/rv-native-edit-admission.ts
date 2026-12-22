// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { NativeEditOptions } from '../project/rv-native-consent-protocol';
import { nativeDefinition } from '../engine/rv-native-code-probe';

export function intakeNativeEditIfPresent(openId: number | undefined, definition: Record<string, unknown>,
  options: NativeEditOptions, current: () => boolean, names: readonly string[]): Promise<void> | undefined {
  if (!nativeDefinition(definition)) return;
  return import('../engine/rv-native-edit-intake').then(async intake => {
    if (!current()) throw new Error('The editing document changed');
    await intake.intakeNativeEdit(openId, definition, options, current, names);
    if (!current()) throw new Error('The editing document changed');
  });
}

