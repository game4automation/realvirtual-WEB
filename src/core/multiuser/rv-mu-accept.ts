// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { MuEnvelope } from './rv-mu-protocol';

export type MuAcceptHead = Pick<MuEnvelope, 'type' | 'epoch' | 'epochNo' | 'seq' | 'target'>;
export type MuAcceptResult =
  | { ok: true; startsEpoch: boolean }
  | { ok: false; reason: 'old-epoch' | 'duplicate-seq' | 'foreign-target'
    | 'unsolicited-target' | 'epoch-needs-snapshot' | 'invalid-header' };

/** Call only after authentication and decoding (or for trusted local BC messages).
 * State application, buffering and signals 7 replay belong to the caller. */
export class MuAcceptor {
  private epoch: string | undefined;
  private epochNo = -1;
  private lastSeq = -1;
  private snapshotSeq = -1;
  private snapshotExpected = false;
  private targetedReplyExpected = false;
  private readonly abandonedEpochs = new Set<string>();

  constructor(private selfId: string | undefined) {}

  /** Relay recipient identity; unknown until the join acknowledgement arrives. */
  setSelfId(id: string): void {
    if (!id.trim()) throw new Error('Multiuser recipient id must not be empty');
    this.selfId = id;
  }

  /** -1 until a snapshot is accepted; buffered messages below this are invalid. */
  get lastSnapshotSeq(): number { return this.snapshotSeq; }

  /** The first admitted snapshot, broadcast or targeted, satisfies synchronisation. */
  get expectsSnapshot(): boolean { return this.snapshotExpected; }

  expectSnapshot(): void {
    this.snapshotExpected = true;
    this.targetedReplyExpected = true;
  }

  accept(head: MuAcceptHead): MuAcceptResult {
    if (typeof head !== 'object' || head === null || Array.isArray(head)) {
      return { ok: false, reason: 'invalid-header' };
    }
    const { type, epoch, epochNo, seq, target } = head;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0
      || typeof epochNo !== 'number' || !Number.isSafeInteger(epochNo) || epochNo < 0
      || typeof type !== 'string' || typeof epoch !== 'string' || epoch.length === 0
      || (target !== undefined && typeof target !== 'string')) {
      return { ok: false, reason: 'invalid-header' };
    }

    const snapshot = type === 'state_snapshot';
    const targetedSnapshot = snapshot && target !== undefined;
    if (targetedSnapshot) {
      if (target !== this.selfId) return { ok: false, reason: 'foreign-target' };
      if (!this.targetedReplyExpected) return { ok: false, reason: 'unsolicited-target' };
    }

    const startsEpoch = epoch !== this.epoch;
    if (this.epoch !== undefined) {
      if (this.abandonedEpochs.has(epoch) || epochNo < this.epochNo
        || (startsEpoch && epochNo <= this.epochNo)
        || (!startsEpoch && epochNo !== this.epochNo)) {
        return { ok: false, reason: 'old-epoch' };
      }
    }
    if (startsEpoch && !snapshot) return { ok: false, reason: 'epoch-needs-snapshot' };
    if (!startsEpoch && seq <= this.lastSeq) return { ok: false, reason: 'duplicate-seq' };

    // Rejections above leave the open request and every counter intact.
    if (startsEpoch) {
      if (this.epoch !== undefined) this.abandonedEpochs.add(this.epoch);
      this.epoch = epoch;
      this.epochNo = epochNo;
    }
    this.lastSeq = seq;
    if (snapshot) {
      this.snapshotSeq = seq;
      this.snapshotExpected = false;
    }
    // A broadcast may already have synchronised this receiver. Still admit the
    // outstanding targeted response's newer data, without another replay.
    if (targetedSnapshot) this.targetedReplyExpected = false;
    return { ok: true, startsEpoch };
  }

  reset(): void {
    this.epoch = undefined;
    this.epochNo = -1;
    this.lastSeq = -1;
    this.snapshotSeq = -1;
    this.snapshotExpected = false;
    this.targetedReplyExpected = false;
    this.abandonedEpochs.clear();
  }
}
