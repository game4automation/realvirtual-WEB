// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalWriterKind } from '../engine/rv-signal-store';
import { connectModelInputs } from './connect-state';
import { connectModelValuesAllowed, getConnectLease, usesDocumentLease } from './connect-document-lease';
import { getConnectWriteSeat } from './connect-write-seat';
import { connectTabMayWrite } from './connect-write-refused-inputs';

export const WRITE_SEAT_IN_USE = 'WRITE_SEAT_IN_USE';
// All other kinds are cyclic or loading: component, behavior, replay, interface,
// remote, sdk, plugin. They must never turn a read-only simulation into a warning.
export const OPERATOR_WRITER_KINDS: ReadonlySet<SignalWriterKind> = new Set<SignalWriterKind>(['hmi', 'mcp', 'debug']);

/** Pure enablement query shared by buttons and agents; never reports an event. */
export function connectWriteSeatRefusal(): string | null {
  const seat = getConnectWriteSeat();
  if (!seat.supported || connectTabMayWrite(seat, !usesDocumentLease() || connectModelValuesAllowed())
    || connectModelInputs.getSnapshot().count === 0) return null;
  const lease = getConnectLease();
  const holder = seat.holder ?? lease.holder;
  const since = seat.holder ? seat.since : lease.since;
  if (!holder) return `${WRITE_SEAT_IN_USE}: This tab is read-only. It does not hold the CONNECT write seat.`;
  const time = since ? new Date(since).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : null;
  return `${WRITE_SEAT_IN_USE}: This tab is read-only. The CONNECT write seat is held by ${holder}${time ? ` since ${time}` : ''}.`;
}

export function isWriteSeatRefusal(reason: string): boolean {
  return reason.startsWith(WRITE_SEAT_IN_USE);
}
