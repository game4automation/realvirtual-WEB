// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { deriveModelKey, openMessage, type MuCryptoOptions } from './rv-mu-crypto';
import { encodeModelBytes, isModelRevision } from './rv-mu-model-data';
import { MU_MODEL_LIMITS as L, type ModelAck, type ModelChunk, type MuEnvelope, type PeerState } from './rv-mu-protocol';

export interface ModelTransferProgress {
  id: string; rev: string; percent: number; state: 'waiting' | 'sending' | 'complete' | 'aborted';
}
interface Transfer extends ModelTransferProgress {
  have: number; sent: number; restarts: number; progressAt: number; busy: boolean; timer?: unknown;
}
export interface ModelStreamLeaderOptions extends MuCryptoOptions {
  /** MuLeaderPublisher.emitModelChunk: the existing host send chain, never a second seq counter. */
  send(chunk: ModelChunk, target: string, key: Uint8Array, current: () => boolean): Promise<boolean>;
  onChange?(): void;
  now?: () => number;
  setTimer?: (cb: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** Connection-local transfer state; only the presence trust boundary calls acknowledge(). */
export class MuModelStreamLeader {
  readonly dropped = { revision: 0, acknowledgement: 0, restart: 0, timeout: 0, send: 0 };
  private readonly transfers = new Map<string, Transfer>();
  private readonly members = new Set<string>();
  private key: Uint8Array | undefined;
  private bytes: Uint8Array | undefined;
  private rev = '';
  private disposed = false;
  private generation = 0;
  private readonly now: () => number;

  constructor(private readonly options: ModelStreamLeaderOptions) { this.now = options.now ?? (() => performance.now()); }
  get revision(): string { return this.rev; }
  get progress(): ModelTransferProgress[] {
    return [...this.transfers.values()].map(({ id, rev, percent, state }) => ({ id, rev, percent, state }));
  }
  get active(): number { return [...this.transfers.values()].filter(t => t.state === 'sending').length; }

  /** Takes ownership of prepared bytes; replacement discards old buffers, keys, timers and requests. */
  async provide(bytes: Uint8Array, rev: string, secret: Uint8Array): Promise<boolean> {
    if (this.disposed) { bytes.fill(0); return false; }
    if (!isModelRevision(rev) || !bytes.length || bytes.length > L.maxPlainBytes) throw new Error('Invalid shared model');
    // Re-providing identical saved bytes cannot reset request/restart limits for the same revision.
    if (this.rev === rev && this.bytes) { if (bytes !== this.bytes) bytes.fill(0); return true; }
    const generation = ++this.generation;
    this.clearModel();
    let key: Uint8Array;
    try { key = await deriveModelKey(secret, rev, this.options); }
    catch (error) { bytes.fill(0); throw error; }
    if (this.disposed || generation !== this.generation) { key.fill(0); bytes.fill(0); return false; }
    this.key = key; this.bytes = bytes; this.rev = rev;
    this.options.onChange?.();
    return true;
  }

  setMembers(players: readonly { id: string; role?: unknown }[]): void {
    if (this.disposed) return;
    const keep = new Set(players.filter(p => p.role === 'observer' || p.role === 'follower').map(p => p.id));
    this.members.clear(); for (const id of keep) this.members.add(id);
    let changed = false;
    for (const [id, t] of this.transfers) if (!keep.has(id)) {
      this.clearTimer(t); this.transfers.delete(id); changed = true;
    }
    if (changed) this.options.onChange?.();
    this.pump();
  }
  leave(id: string): void {
    this.members.delete(id);
    const transfer = this.transfers.get(id);
    if (transfer) { this.clearTimer(transfer); this.transfers.delete(id); this.options.onChange?.(); }
    this.pump();
  }

  /** Observer requests use ONLY this key, even before the first snapshot or after an epoch reset. */
  async openPeer(envelope: MuEnvelope): Promise<PeerState> {
    if (!this.key) throw new Error('No shared model');
    const inner = await openMessage(this.key, envelope, this.options);
    if (inner.type !== 'peer_state' || inner.model?.rev !== this.rev) throw new Error('Expected model acknowledgement');
    return inner;
  }

  acknowledge(id: string, ack: ModelAck): void {
    if (this.disposed || !this.members.has(id) || !this.bytes) return;
    if (ack.rev !== this.rev) { this.dropped.revision++; return; }
    let t = this.transfers.get(id);
    if (ack.have === -1) {
      if (t && t.state !== 'aborted') return; // repeated requests cannot reset progress or a stall timer
      if (t && t.restarts >= L.maxRestarts) { this.dropped.restart++; return; }
      t = { id, rev: ack.rev, have: -1, sent: -1, restarts: t ? t.restarts + 1 : 0,
        percent: 0, state: 'waiting', progressAt: this.now(), busy: false };
      this.transfers.set(id, t); this.options.onChange?.(); this.pump(); return;
    }
    if (!t || t.state !== 'sending' || !Number.isSafeInteger(ack.have) || ack.have <= t.have || ack.have > t.sent) {
      this.dropped.acknowledgement++; return;
    }
    t.have = ack.have; t.progressAt = this.now();
    t.percent = Math.floor(Math.min(this.bytes.length, (t.have + 1) * L.chunkBytes) * 100 / this.bytes.length);
    if (t.have === this.total - 1) { t.state = 'complete'; this.clearTimer(t); this.pump(); }
    else { this.clearTimer(t); this.arm(t); void this.fill(t); }
    this.options.onChange?.();
  }

  private get total(): number { return Math.ceil((this.bytes?.length ?? 0) / L.chunkBytes); }
  private current(t: Transfer): boolean {
    return !this.disposed && this.transfers.get(t.id) === t && t.rev === this.rev && t.state === 'sending' && this.members.has(t.id);
  }
  private pump(): void {
    if (this.disposed || !this.bytes || !this.key) return;
    for (const t of this.transfers.values()) {
      if (this.active >= L.maxConcurrent) break;
      if (t.state !== 'waiting') continue;
      t.state = 'sending'; t.progressAt = this.now(); this.arm(t); void this.fill(t);
      this.options.onChange?.();
    }
  }
  private async send(t: Transfer, index: number): Promise<boolean> {
    const bytes = this.bytes!, key = this.key!;
    const chunk: ModelChunk = { v: 2, type: 'model_chunk', simTime: 0, rev: t.rev, index,
      total: this.total, byteLength: bytes.length,
      bytes: encodeModelBytes(bytes.subarray(index * L.chunkBytes, (index + 1) * L.chunkBytes)) };
    return this.options.send(chunk, t.id, key, () => this.current(t));
  }
  private async fill(t: Transfer, retry = false): Promise<void> {
    if (t.busy || !this.current(t)) return;
    t.busy = true;
    try {
      // A single duplicate elicits the receiver's current cumulative ack without queueing another window.
      if (retry && t.sent > t.have) {
        if (!await this.send(t, t.have + 1)) { if (this.current(t)) this.abort(t, 'send'); return; }
      }
      while (this.current(t) && t.sent + 1 < this.total && t.sent - t.have < L.window) {
        const index = t.sent + 1;
        if (!await this.send(t, index)) { if (this.current(t)) this.abort(t, 'send'); return; }
        if (this.current(t)) t.sent = index; // only indices actually sent can be acknowledged
      }
    } catch { if (this.current(t)) this.abort(t, 'send'); }
    finally { t.busy = false; }
  }
  private arm(t: Transfer): void {
    t.timer = (this.options.setTimer ?? setTimeout)(() => {
      t.timer = undefined;
      if (!this.current(t)) return;
      if (this.now() - t.progressAt >= L.stallMs) { this.abort(t, 'timeout'); return; }
      void this.fill(t, true); this.arm(t);
    }, L.retryMs);
  }
  private abort(t: Transfer, reason: 'timeout' | 'send'): void {
    t.state = 'aborted'; this.clearTimer(t); this.dropped[reason]++;
    this.options.onChange?.(); this.pump();
  }
  private clearTimer(t: Transfer): void {
    if (t.timer !== undefined) (this.options.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(t.timer);
    t.timer = undefined;
  }
  private clearModel(): void {
    for (const t of this.transfers.values()) this.clearTimer(t);
    this.transfers.clear(); this.key?.fill(0); this.key = undefined;
    this.bytes?.fill(0); this.bytes = undefined; this.rev = '';
  }
  dispose(): void { this.disposed = true; this.generation++; this.clearModel(); this.members.clear(); }
}
