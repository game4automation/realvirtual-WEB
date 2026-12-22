// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { bootSkips, FollowerModeError } from '../engine/rv-follower-flag';
import { createStore } from './create-store';
import { adoptConnectDocumentLease, connectDocumentContext, type ConnectDocumentKey } from './connect-document-lease';

export interface ConnectWriteSeats {
  max: number; used: number; generation: number;
  holders: Array<{ id: string; kind: string; since: string }>;
  failClosed?: boolean | string | null;
}
export interface ConnectWriteSeatMessage {
  type: 'write_seat'; max: number; used: number; mine: boolean;
  holder?: string; since?: string; generation?: number; reason?: string;
}
export interface ConnectWriteSeatResult {
  type: 'write_seat_takeover_result'; requestId: string; ok: boolean; reason?: string;
  leaseId?: string; webDocument?: ConnectDocumentKey | null;
  generation?: number;
  retryAfterMs?: number; takenOverAgoMs?: number;
}
export type SeatTransport = (request: { type: 'write_seat_takeover'; projectId?: string | null; documentId?: string }) => Promise<ConnectWriteSeatResult>;

const initial = { supported: false, mine: false, holder: null as string | null,
  since: null as string | null, max: 0, used: 0, generation: -1, failClosed: false,
  holders: [] as ConnectWriteSeats['holders'],
  holdUntil: null as number | null, holdTakenOverAt: null as number | null,
  refusedReason: null as string | null, unsupported: false,
  riskReason: null as string | null, riskMessage: null as string | null };
const state = createStore(initial);
function setChanged(patch: Partial<typeof initial>): void {
  const current = state.getSnapshot();
  if (Object.entries(patch).some(([key, value]) => current[key as keyof typeof initial] !== value)) state.set(patch);
}
export function connectSeatElsewhere(seat: { supported: boolean; mine: boolean; holder: string | null }): boolean {
  return seat.supported && !seat.mine && !!seat.holder && seat.holder !== 'host';
}
export const getConnectWriteSeat = state.getSnapshot;
export const subscribeConnectWriteSeat = state.subscribe;
/** Admission errors do not change seat or document ownership. Kept until this socket closes. */
export function noteConnectRiskRefusal(reason: string, message: string): void {
  setChanged({ riskReason: reason, riskMessage: message });
}
export function connectWriteSeatHoldMessage(takenOverAgoMs: number, retryAfterMs: number): string {
  return `Write seat taken over ${Math.floor(takenOverAgoMs / 1000)} s ago, available in ${Math.ceil(retryAfterMs / 1000)} s.`;
}
export function expireConnectWriteSeatHold(): void {
  const { holdUntil } = state.getSnapshot();
  if (holdUntil !== null && holdUntil <= Date.now()) setChanged({ holdUntil: null, holdTakenOverAt: null });
}
let transport: SeatTransport | null = null;
let epoch = 0;
export function setConnectSeatTransport(next: SeatTransport | null): void { if (next && bootSkips('connect-seat')) return; transport = next; }
export function configureConnectWriteSeat(): void { setChanged({ supported: true }); }
export function staleConnectSeatMessage(message: { generation?: number }): boolean {
  return message.generation !== undefined && message.generation < state.getSnapshot().generation;
}
/** A successful, current document activation also acquires the socket's write seat. */
export function acquireConnectWriteSeat(): void {
  if (bootSkips('connect-seat')) return;
  if (state.getSnapshot().supported) setChanged({ mine: true, holder: null, since: null, failClosed: false, refusedReason: null,
    holdUntil: null, holdTakenOverAt: null });
}
export function updateConnectWriteSeat(message: ConnectWriteSeatMessage): void {
  if (staleConnectSeatMessage(message)) return;
  setChanged({ supported: true, mine: message.mine, max: message.max, used: message.used,
    holder: message.holder ?? null, since: message.since ?? null, generation: message.generation ?? state.getSnapshot().generation,
    failClosed: isFailClosed(message.reason), refusedReason: message.reason ?? null,
    ...(message.mine ? { holdUntil: null, holdTakenOverAt: null } : {}) });
}
/** A /status answer; without `writeSeats` the gateway has no seats: `unsupported` (plan-2687 fix 2/2; unknown before). */
export function updateConnectWriteSeats(seats?: ConnectWriteSeats): void {
  const s = state.getSnapshot();
  if (!seats) { if (!s.supported) setChanged({ unsupported: true }); return; }
  if (seats.generation < s.generation) return;
  const holders = seats.holders.length === s.holders.length && seats.holders.every((h, i) =>
    h.id === s.holders[i].id && h.since === s.holders[i].since && h.kind === s.holders[i].kind)
    ? s.holders : seats.holders.map(h => ({ ...h }));
  setChanged({ supported: true, max: seats.max, used: seats.used, generation: seats.generation, holders,
    failClosed: !!seats.failClosed,
    ...(seats.failClosed || seats.used === 0 ? { mine: false } : {}),
    ...(!s.mine || seats.failClosed || seats.used === 0
      ? { holder: seats.holders[0]?.id ?? null, since: seats.holders[0]?.since ?? null } : {}) });
}
export function refuseConnectWriteSeat(message: { reason: string; holder?: string; since?: string; generation?: number }): void {
  if (staleConnectSeatMessage(message)) return;
  setChanged({ supported: true, mine: false, refusedReason: message.reason,
    ...(message.generation !== undefined ? { generation: message.generation } : {}),
    holder: message.holder ?? null, since: message.since ?? null });
}
function isFailClosed(reason?: string): boolean {
  return reason === 'fail-closed' || reason === 'takeover-compensation-failed';
}
export function connectSeatSocketClosed(closed: SeatTransport): void {
  if (transport !== closed) return;
  transport = null;
  epoch++;
  setChanged({ riskReason: null, riskMessage: null });
  // A reconnect of a session that never saw a seat must not notify anyone.
  const s = state.getSnapshot();
  if (s.mine || s.generation !== -1 || s.holder !== null || s.since !== null || s.holdUntil !== null) {
    state.set({ mine: false, generation: -1, holder: null, since: null, holdUntil: null, holdTakenOverAt: null });
  }
}
export async function requestWriteSeatTakeover(document: { projectId?: string | null; documentId?: string }): Promise<ConnectWriteSeatResult> {
  if (bootSkips('connect-seat')) throw new FollowerModeError();
  if (!transport) throw new Error('CONNECT write seat transport is unavailable.');
  const active = transport;
  const context = connectDocumentContext();
  const session = epoch;
  const result = await active({ type: 'write_seat_takeover', ...document });
  if (session !== epoch || active !== transport || context !== connectDocumentContext() || staleConnectSeatMessage(result)) return result;
  if (result.ok) {
    // A gateway without write seats only transferred the document lease; the seat store stays unsupported.
    if (state.getSnapshot().supported) setChanged({ mine: true, holder: null, since: null, failClosed: false, refusedReason: null,
      holdUntil: null, holdTakenOverAt: null,
      ...(result.generation !== undefined ? { generation: result.generation } : {}) });
    const adoptedDocument = document.documentId
      ? { projectId: document.projectId ?? null, documentId: document.documentId } : result.webDocument;
    if (result.leaseId && adoptedDocument) adoptConnectDocumentLease(result.leaseId, adoptedDocument, result.webDocument ?? null);
  } else {
    const now = Date.now();
    const retryAfterMs = result.reason === 'hold' ? result.retryAfterMs : undefined;
    state.set({ refusedReason: result.reason ?? 'takeover-failed', failClosed: isFailClosed(result.reason),
      holdUntil: retryAfterMs !== undefined ? now + retryAfterMs : null,
      holdTakenOverAt: retryAfterMs !== undefined ? now - (result.takenOverAgoMs ?? 0) : null });
  }
  return result;
}
export function resetConnectWriteSeat(): void {
  epoch++;
  transport = null;
  state.set(initial);
}
