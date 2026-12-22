// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { BehaviourSnapshotContext } from '../../material-flow/define-material-flow';
import { HANDSHAKE_FAULT } from './storage-transfer-handshake';

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`StorageTransfer snapshot: invalid ${field}`);
  }
  return value as Record<string, unknown>;
}

function validateTimedSnapshot(saved: unknown, ctx: BehaviourSnapshotContext): void {
  const timed = record(saved, 'timed controller');
  const motion = record(timed.motion, 'motion');
  if (typeof timed.started !== 'boolean' || typeof motion.active !== 'boolean'
    || !Number.isSafeInteger(motion.index) || (motion.index as number) < 0
    || !Number.isSafeInteger(motion.next) || (motion.next as number) < 0
    || !Array.isArray(motion.sections) || (motion.index as number) > motion.sections.length) {
    throw new Error('StorageTransfer snapshot: invalid motion state');
  }
  let previous = -Infinity;
  for (const value of motion.sections) {
    const section = record(value, 'motion section');
    if (typeof section.end !== 'number' || !Number.isFinite(section.end) || section.end < previous
      || !Array.isArray(section.to) || section.to.length !== 3
      || !section.to.every(v => typeof v === 'number' && Number.isFinite(v))) {
      throw new Error('StorageTransfer snapshot: invalid motion section');
    }
    previous = section.end;
  }
  if (!motion.active) return;
  const section = motion.sections[motion.index as number] as { end: number } | undefined;
  const job = (ctx.prop?.__storageTransferTimed as { job?: unknown } | undefined)?.job;
  if (!timed.started || !job || !section || (motion.next as number) === 0) {
    throw new Error('StorageTransfer snapshot: invalid active motion');
  }
  // Queue ids are deliberately absent from controller state. Match the barrier
  // by component, token and deadline before any live-world mutation.
  const barriers = ctx.events.filter(event => {
    const data = (event.data as { data?: { timed?: unknown; motion?: unknown } } | undefined)?.data;
    return event.componentId === ctx.componentId && event.action === 'MF.StorageTransfer.ProcessComplete'
      && data?.timed === 'motion' && data.motion === motion.next && event.time === section.end;
  });
  if (barriers.length !== 1) throw new Error('StorageTransfer snapshot: invalid motion barrier');
}

/** Validate the canonical prop bag, before the runner replaces any live state. */
export function validateTransferSnapshot(saved: unknown, ctx: BehaviourSnapshotContext): void {
  const scheduler = record(saved, 'scheduler state');
  if (typeof scheduler.queued !== 'boolean') {
    throw new Error('StorageTransfer snapshot: invalid queued flag');
  }
  if (scheduler.timed !== undefined || ctx.prop?.__storageTransferTimed !== undefined) {
    validateTimedSnapshot(scheduler.timed, ctx);
  }
  const state = record(ctx.prop?.__storageTransfer, 'transfer state');
  const handshake = record(state.handshake, 'handshake');
  for (const kind of ['take', 'store', 'retrieve', 'drop']) {
    const channel = record(handshake[kind], kind);
    if (!['idle', 'acked', 'fault', 'blocked'].includes(channel.phase as string)) {
      throw new Error(`StorageTransfer snapshot: invalid ${kind} phase`);
    }
    const validFault = channel.phase === 'fault'
      ? Object.values(HANDSHAKE_FAULT).some(code => code !== 0 && code === channel.fault)
      : channel.fault === 0;
    if (!validFault) throw new Error(`StorageTransfer snapshot: invalid ${kind} fault`);
  }
  const seen = new Set<string>();
  for (const field of ['infeed', 'carry', 'outfeed']) {
    if (state[field] === null) continue;
    const ref = record(state[field], `${field} MU reference`);
    if (!Number.isSafeInteger(ref.id) || (ref.id as number) < 0
      || !Number.isSafeInteger(ref.gen) || (ref.gen as number) < 0) {
      throw new Error(`StorageTransfer snapshot: invalid ${field} MU reference`);
    }
    const id = ref.id as number, gen = ref.gen as number;
    if (!ctx.hasMU(id, gen) || !ctx.ownsMU(id, gen)) {
      throw new Error(`StorageTransfer snapshot: unknown or unowned ${field} MU ${id}:${gen}`);
    }
    const key = `${id}:${gen}`;
    if (seen.has(key)) throw new Error(`StorageTransfer snapshot: duplicate MU ${key}`);
    seen.add(key);
  }
}
