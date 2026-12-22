// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Test-only Phase-2 publisher. No production leader/session responsibilities. */
import { MuAddressBook, MuCodecError, decodeInner, encodeInner } from '../../src/core/multiuser/rv-mu-codec';
import { SerialSealer, b64uEncode, openMessage, type MuCryptoBackend, type MuSealHead } from '../../src/core/multiuser/rv-mu-crypto';
import { MU_TYPE_CLASS, MU_TYPE_STREAM } from '../../src/core/multiuser/rv-mu-protocol';
import type { CameraPose, DriveSync, MuEnvelope, MuInner, MuLifecycle, MuSync, PresenceInner, RunState, StateSnapshot } from '../../src/core/multiuser/rv-mu-protocol';
import type { FollowerApplier } from '../../src/core/multiuser/rv-mu-follower-applier';

export interface MuTestPacket {
  head: MuSealHead; inner: MuInner; envelope?: MuEnvelope;
  /** Reliable addr_add packets the publisher must send first for new short addresses. */
  before?: MuTestPacket[];
}
export const TEST_RUN: RunState = { running: true, paused: false, speed: 1, resetCount: 0 };
const TEST_DOC = { kind: 'url', projectId: 'p', documentId: 'd', revision: 'r', url: 'model.glb' } as const;

export class MuTestSender {
  readonly book = new MuAddressBook();
  readonly key: Uint8Array;
  private readonly sealer: SerialSealer;
  private tail: Promise<void> = Promise.resolve();
  private seq = 0;
  private kf = 0;
  private epochNo = 1;
  private epoch = b64uEncode(new Uint8Array(16).fill(1));
  simTime = 0;

  constructor(private readonly options: { plaintext?: boolean; key?: Uint8Array; backend?: MuCryptoBackend } = {}) {
    this.key = options.key?.slice() ?? new Uint8Array(32).fill(42);
    this.sealer = new SerialSealer(this.key, { book: this.book, backend: options.backend });
  }

  /** Reset changes epoch; the next message must be a broadcast snapshot. */
  nextEpoch(): void {
    this.epochNo++; this.seq = this.kf = 0; this.simTime = 0;
    const bytes = new Uint8Array(16);
    new DataView(bytes.buffer).setUint32(0, this.epochNo);
    this.epoch = b64uEncode(bytes);
  }

  snapshot(state: Partial<Omit<StateSnapshot, 'type' | 'v' | 'simTime' | 'kf' | 'baseKf'>> = {}, target?: string): Promise<MuTestPacket> {
    if (!target) this.kf++;
    const inner: StateSnapshot = {
      v: 2, type: 'state_snapshot', simTime: this.simTime, kf: this.kf,
      doc: TEST_DOC, run: { ...TEST_RUN }, signals: [], drives: [], mus: [], preplaced: [], ...state,
      ...(target ? { baseKf: this.kf } : {}),
    };
    return this.send(inner, target, !target);
  }
  driveSync(drives: DriveSync['drives'], baseKf = this.kf): Promise<MuTestPacket> {
    return this.send({ v: 2, type: 'drive_sync', simTime: this.simTime, baseKf, drives });
  }
  signalDelta(signals: StateSnapshot['signals']): Promise<MuTestPacket> {
    return this.send({ v: 2, type: 'signal_delta', simTime: this.simTime, signals });
  }
  simState(run: RunState): Promise<MuTestPacket> {
    return this.send({ v: 2, type: 'sim_state', simTime: this.simTime, run });
  }
  muLifecycle(state: Omit<MuLifecycle, 'type' | 'v' | 'simTime' | 'baseKf'>): Promise<MuTestPacket> {
    return this.send({ v: 2, type: 'mu_lifecycle', simTime: this.simTime, baseKf: this.kf, ...state });
  }
  muSync(state: Omit<MuSync, 'type' | 'v' | 'simTime' | 'baseKf'>): Promise<MuTestPacket> {
    return this.send({ v: 2, type: 'mu_sync', simTime: this.simTime, baseKf: this.kf, ...state });
  }
  viewSync(camera?: CameraPose, selection?: string[]): Promise<MuTestPacket> {
    return this.send({ v: 2, type: 'view_sync', simTime: this.simTime, baseKf: this.kf, camera, selection });
  }
  /** plan-2620 P3: a host presence envelope on the same sequence as the model messages. */
  presence(inner: Exclude<PresenceInner, { type: 'peer_state' }>, target?: string): Promise<MuTestPacket> {
    return this.send(inner, target);
  }
  /** The current host epoch (guests name it in peer_state). */
  get currentEpoch(): { epoch: string; epochNo: number } { return { epoch: this.epoch, epochNo: this.epochNo }; }
  addrAdd(addresses: string[]): Promise<MuTestPacket> {
    // Queue mutation alongside encryption: a subsequent short address may only
    // be encoded after its reliable addr_add was sealed.
    const baseKf = this.kf;
    return this.send({ v: 2, type: 'addr_add', simTime: this.simTime, baseKf, add: [] }, undefined, false, addresses);
  }

  private send(inner: MuInner, target?: string, keyframe = false, additions?: string[]): Promise<MuTestPacket> {
    const result = this.tail.then(async () => {
      const before: MuTestPacket[] = [];
      if (inner.type === 'addr_add' && additions) {
        for (const address of additions) this.book.internForEncode(address);
        inner.add = this.book.takePendingAdds();
      } else if (inner.type !== 'state_snapshot' && 'baseKf' in inner) {
        // Probe-encode: interning happens before the pending check throws. A real
        // publisher sends the resulting addr_add BEFORE the addressed delta.
        try { encodeInner(inner, this.book); } catch (error) {
          if (!(error instanceof MuCodecError) || error.code !== 'resync-required') throw error;
        }
        const add = this.book.takePendingAdds();
        if (add.length > 0) {
          before.push(await this.emit({ v: 2, type: 'addr_add', simTime: this.simTime, baseKf: inner.baseKf, add }));
        }
      }
      const packet = await this.emit(inner, target, keyframe);
      return before.length > 0 ? { ...packet, before } : packet;
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private async emit(inner: MuInner, target?: string, keyframe = false): Promise<MuTestPacket> {
    const head: MuSealHead = {
      type: inner.type, cls: MU_TYPE_CLASS[inner.type], stream: MU_TYPE_STREAM[inner.type],
      epoch: this.epoch, epochNo: this.epochNo, seq: ++this.seq,
      ...(target === undefined ? {} : { target }),
    };
    if (this.options.plaintext) {
      const wire = encodeInner(inner, this.book, { keyframe });
      return { head, inner: decodeInner(wire, this.book) };
    }
    const envelope = await this.sealer.seal(head, inner, { keyframe });
    // Same logical payload BC delivers, including the complete snapshot table.
    const decoded = await openMessage(this.key, envelope, { book: this.book, backend: this.options.backend });
    return { head, inner: decoded, envelope };
  }
}

/** Deliver the very same packet to any number of followers; no implicit frame. */
export async function deliverMu(packet: MuTestPacket, ...followers: FollowerApplier[]): Promise<boolean[]> {
  for (const prior of packet.before ?? []) await deliverMu(prior, ...followers);
  return Promise.all(followers.map(follower => packet.envelope
    ? follower.ingest(packet.envelope) : follower.ingestPlain(packet.head, packet.inner)));
}
