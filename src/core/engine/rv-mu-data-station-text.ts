// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalStore, SignalWriter } from './rv-signal-store';
import { SIGNAL_TEXT_HARD_LIMIT } from './rv-signal-text';
import { slotFeedbackValue, slotWrite } from './rv-slot-io';

/** Resolve the signal name before asking for its configured UTF-16 limit. */
export function muDataSignalTextLimit(store: SignalStore, address: string | null, bindingLimit?: number): number {
  const name = typeof address === 'string' && address ? store.nameForPath(address) : undefined;
  const wired = name === undefined ? SIGNAL_TEXT_HARD_LIMIT : store.getTextLimit(name);
  const direct = bindingLimit !== undefined && bindingLimit > 0 ? Math.floor(bindingLimit) : SIGNAL_TEXT_HARD_LIMIT;
  return Math.min(wired, direct, SIGNAL_TEXT_HARD_LIMIT);
}

type ReadOutputs = { DataText: string | null; DataInt: string | null; DataFloat: string | null; DataBool: string | null };

/** Clear unrelated slots only for repeated reads of the same configured path. */
export function publishMuDataRead(instance: ReadOutputs, value: string | number | boolean,
  writer: SignalWriter | null, clearOthers: boolean): void {
  const outputs = {
    DataText: typeof value === 'string' ? value : clearOthers ? '' : undefined,
    DataInt: typeof value === 'number' && Number.isInteger(value) ? value : clearOthers ? 0 : undefined,
    DataFloat: typeof value === 'number' ? value : clearOthers ? 0 : undefined,
    DataBool: typeof value === 'boolean' ? value : clearOthers ? false : undefined,
  };
  for (const field of Object.keys(outputs) as (keyof ReadOutputs)[]) {
    const next = outputs[field];
    if (next !== undefined && slotFeedbackValue(instance, field) !== next) {
      slotWrite(instance, field, instance[field], next, writer);
    }
  }
}
