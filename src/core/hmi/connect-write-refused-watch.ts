// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export { connectTabMayWrite, countModelPlcInputs } from './connect-write-refused-inputs';
import { connectSeatElsewhere } from './connect-write-seat';

export const WRITE_REFUSED_WINDOW_MS = 5000;
export interface WriteRefusedInput {
  now: number;
  modelInputs: number;
  refusal: { count: number; at: number };
  seat: { supported: boolean; mine: boolean; holder: string | null; since: string | null; failClosed: boolean };
  lease: { heldElsewhere: boolean; holder: string | null; since: string | null };
}
export interface WriteRefusedVerdict {
  show: boolean; status: boolean; holder: string | null; since: string | null;
  canTakeOver: boolean; key: string; hideAt: number | null;
}
export function evaluateWriteRefused(input: WriteRefusedInput): WriteRefusedVerdict {
  const { now, modelInputs, refusal, seat, lease } = input;
  const show = !seat.failClosed && modelInputs > 0 && refusal.count > 0 && now - refusal.at < WRITE_REFUSED_WINDOW_MS;
  const elsewhere = connectSeatElsewhere(seat);
  const source = elsewhere ? seat : lease;
  const holder = source.holder;
  const since = source.since;
  return {
    show,
    // The quiet line follows an explicit refusal of this tab; a model that merely has inputs never shows it.
    status: !seat.failClosed && modelInputs > 0 && refusal.count > 0 && !show && (elsewhere || lease.heldElsewhere),
    holder, since, canTakeOver: seat.supported && !seat.mine,
    key: JSON.stringify([holder, since, elsewhere ? 'seat' : lease.heldElsewhere ? 'lease' : 'refusal']),
    hideAt: show ? refusal.at + WRITE_REFUSED_WINDOW_MS : null,
  };
}
