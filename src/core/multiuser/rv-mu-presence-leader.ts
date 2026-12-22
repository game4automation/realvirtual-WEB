// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Leader side of multiuser presence (plan-2620 P3): the trust boundary for guest `peer_state` and
 * the fan-out of `presence_pose` / `presence_selection` / `presence_roster`.
 *
 * Inbound (Gate P3, rounds 1-4): one replaceable pending slot per member (latest wins even before
 * decryption), at most two decryptions in flight, every drop counted and never thrown. A message
 * is taken only when it authenticates, its inner `selfId` equals the relay-assigned `from`, its
 * `seq` grows within (host epoch, from), it fits the strict schema and byte budget, and its sender
 * is still a member. The `seq` is advanced only after all of that. Leave, host reset and epoch
 * change discard pending decryptions and the member's counters. Selections keep only addresses
 * that resolve exactly in the loaded model (node-identity 4); names and colours never come from
 * a guest message.
 *
 * Outbound: every envelope goes through the publisher's one host sequence generator
 * (`MuLeaderPublisher.emitPresence`). Poses ≤ 15 Hz and only when changed; each selection as a
 * complete state with `rev`, ≤ 5/s per participant, the final state at most 200 ms after the last
 * change; the roster on join, leave and colour change. Join/resync: a targeted full initialisation.
 */

import { b64uDecode, openMessage, validateEnvelope, type MuCryptoBackend, type MuSealHead } from './rv-mu-crypto';
import { encodeInner } from './rv-mu-codec';
import {
  MU_PRESENCE_LIMITS, type PresenceInner, type PresencePose, type PresencePoseMsg, type PresenceRole, type PresenceRoster,
  type PresenceSelection,
  type PeerState,
} from './rv-mu-protocol';
import type { MuModelStreamLeader } from './rv-mu-model-stream-leader';
import {
  PRESENCE_SELECTION_INTERVAL_MS, assignPresenceColor, poseChanged, presenceName, sameSelection,
  type PresenceParticipant, type PresenceSnapshot,
} from './rv-mu-presence';

type HostPresence = Exclude<PresenceInner, { type: 'peer_state' }>;
/** A relay room member as listed in `room_state.players`. */
export interface PresencePlayer { id: string; name?: unknown; color?: unknown; role?: unknown }

export interface PresenceLeaderOptions {
  /** Session key (copied; zeroed on dispose). */
  key: Uint8Array;
  backend?: MuCryptoBackend;
  /** The host's colour: the viewer's standard selection blue. */
  hostColor: string;
  /** `MuLeaderPublisher.emitPresence`: the one host sequence generator. */
  emit(inner: HostPresence, target?: string): void;
  /** The host epoch of the envelopes sent so far; a guest's peer_state must name it. */
  currentEpoch(): string;
  /** Exact address resolution in the loaded model; never by name or path. */
  resolves(address: string): boolean;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Decryptions in flight at most (default 2). */
  maxConcurrent?: number;
  /** Something the view shows changed (roster, selection or pose). */
  onChange?(): void;
  /** Tests: a slowed-down decryption; production uses {@link openMessage}. */
  open?: typeof openMessage;
  model?: MuModelStreamLeader;
}

interface Member extends PresenceParticipant {
  host: boolean;
  /** Bumped on leave/reset: in-flight decryptions of an older generation are discarded. */
  generation: number;
  pending?: MuSealHead & { iv: string; ct: string };
  seqEpoch?: string;
  lastSeq: number;
  modelRev?: string;
  modelSeq?: number;
  lastSelectionSentAt: number;
  selectionTimer?: unknown;
}

export type PresenceDropReason =
  | 'not-member' | 'invalid-envelope' | 'too-large' | 'replaced' | 'auth-failed' | 'self-mismatch'
  | 'stale-epoch' | 'replay' | 'stale' | 'oversized-out' | 'role';

/** The ciphertext of one peer_state: plaintext budget plus the 16-byte AEAD tag. */
const MAX_PEER_CIPHERTEXT = Math.min(MU_PRESENCE_LIMITS.maxPeerPlaintextBytes + 16, MU_PRESENCE_LIMITS.maxCiphertextBytes);
/** Outgoing plaintext must leave room for the tag inside the relay's 4 KiB ciphertext limit. */
const MAX_OUT_PLAINTEXT = MU_PRESENCE_LIMITS.maxCiphertextBytes - 16;

export class MuPresenceLeader implements PresenceSnapshot {
  readonly participants = new Map<string, Member>();
  poseVersion = 0;
  selectionVersion = 0;
  readonly dropped: Record<PresenceDropReason, number> = {
    'not-member': 0, 'invalid-envelope': 0, 'too-large': 0, replaced: 0, 'auth-failed': 0, 'self-mismatch': 0,
    'stale-epoch': 0, replay: 0, stale: 0, 'oversized-out': 0, role: 0,
  };
  /** Decryptions in flight right now / at most so far (tests: bounded queue). */
  active = 0;
  peakActive = 0;
  private readonly key: Uint8Array;
  /** All relay members, including observers and followers outside the visible presence cap. */
  private readonly members = new Map<string, Member>();
  private readonly now: () => number;
  private readonly ready: string[] = [];
  private readonly maxConcurrent: number;
  private selfId: string | undefined;
  private posesDirty = false;
  private stamp = 0;
  private generation = 0;
  private disposed = false;
  private readonly utf8 = new TextEncoder();

  constructor(private readonly options: PresenceLeaderOptions) {
    if (options.key.length !== 32) throw new Error('Presence needs the 32-byte session key');
    this.key = options.key.slice();
    this.now = options.now ?? (() => performance.now());
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
  }

  // ── Membership ──────────────────────────────────────────────────────────

  /**
   * Relay roster (`room_state.players`, host included) and this leader's relay id. Keeps colours
   * of known members, assigns new ones, drops leavers, and broadcasts the roster when it changed.
   */
  setRoster(selfId: string | undefined, players: readonly PresencePlayer[]): void {
    if (this.disposed) return;
    if (selfId) this.selfId = selfId;
    // A relay without selfId: this leader is the one host member of its own room.
    else if (!this.selfId) {
      const host = players.filter(p => p && p.role === 'host');
      if (host.length === 1 && typeof host[0].id === 'string') this.selfId = host[0].id;
    }
    const valid = players.filter(p => p && typeof p.id === 'string' && p.id.length > 0
      && p.id.length <= MU_PRESENCE_LIMITS.maxIdLength);
    this.options.model?.setMembers(valid);
    // The host first, then guests in relay order; later joiners beyond the cap get no presence.
    const ordered = [...valid.filter(p => p.id === this.selfId), ...valid.filter(p => p.id !== this.selfId)];
    const keep = new Set(ordered.map(p => p.id));
    let changed = false;
    for (const id of [...this.members.keys()]) if (!keep.has(id)) { this.removeMember(id, false); changed = true; }
    for (const player of ordered) {
      const host = player.id === this.selfId;
      const role: PresenceRole = host ? 'host' : player.role === 'observer' ? 'observer' : 'follower';
      const name = presenceName(player.name);
      let existing = this.members.get(player.id);
      if (existing && existing.role !== role) { this.removeMember(player.id, false); existing = undefined; changed = true; }
      if (existing) {
        if (existing.name !== name || existing.role !== role) { existing.name = name; existing.role = role; changed = true; }
        if (host && existing.color !== this.options.hostColor) { existing.color = this.options.hostColor; changed = true; }
        continue;
      }
      const taken = [...this.participants.values()].map(m => m.color).concat(this.options.hostColor);
      const color = role === 'observer' ? '' : host ? this.options.hostColor
        : assignPresenceColor(typeof player.color === 'string' ? player.color : undefined, taken, this.options.hostColor);
      this.members.set(player.id, {
        id: player.id, name, color, role, host, selection: [], rev: 0, stamp: 0,
        generation: 0, lastSeq: -1, lastSelectionSentAt: -Infinity,
      });
      if (role !== 'observer' && this.participants.size < MU_PRESENCE_LIMITS.maxParticipants) {
        this.participants.set(player.id, this.members.get(player.id)!);
      }
      changed = true;
    }
    // Visible presence has its own cap. Observers never consume a slot or reserve a colour.
    const visible = ordered.filter(p => p.role !== 'observer' || p.id === this.selfId).slice(0, MU_PRESENCE_LIMITS.maxParticipants);
    const visibleIds = new Set(visible.map(p => p.id));
    for (const id of this.participants.keys()) if (!visibleIds.has(id)) { this.participants.delete(id); changed = true; }
    for (const player of visible) if (!this.participants.has(player.id)) {
      const member = this.members.get(player.id)!;
      member.color = member.host ? this.options.hostColor : assignPresenceColor(
        typeof player.color === 'string' ? player.color : undefined,
        [...this.participants.values()].map(m => m.color), this.options.hostColor);
      this.participants.set(player.id, member); changed = true;
    }
    if (changed) {
      this.selectionVersion++; this.poseVersion++;
      this.emit(this.rosterMessage());
      this.options.onChange?.();
    }
  }

  /** `room_leave`: drop the member at once (its pending decryptions and counters too). */
  leave(id: string): void {
    if (this.disposed || !this.members.has(id)) return;
    this.removeMember(id, true);
  }

  private removeMember(id: string, announce: boolean): void {
    const member = this.members.get(id);
    if (!member) return;
    member.generation++; member.pending = undefined;
    if (member.selectionTimer !== undefined) this.clearTimer(member.selectionTimer);
    this.participants.delete(id); this.members.delete(id); this.options.model?.leave(id);
    const index = this.ready.indexOf(id);
    if (index >= 0) this.ready.splice(index, 1);
    if (announce) {
      this.selectionVersion++; this.poseVersion++;
      this.emit(this.rosterMessage());
      this.options.onChange?.();
    }
  }

  colorOf(id: string): string | undefined { return this.participants.get(id)?.color; }
  /** This leader's relay id (from room_state, or the room's one host member). */
  get hostId(): string | undefined { return this.selfId; }

  // ── Inbound peer_state ─────────────────────────────────────────────────

  /** A relayed `peer_state` (with relay `from`). Never throws; drops are counted. */
  ingest(message: unknown): void {
    if (this.disposed) return;
    const from = message && typeof message === 'object' ? (message as { from?: unknown }).from : undefined;
    const member = typeof from === 'string' ? this.members.get(from) : undefined;
    if (!member || member.host) { this.dropped['not-member']++; return; }
    let envelope: ReturnType<typeof validateEnvelope>;
    try { envelope = validateEnvelope(message); }
    catch { this.dropped['invalid-envelope']++; return; }
    if (envelope.type !== 'peer_state') { this.dropped['invalid-envelope']++; return; }
    let bytes: number;
    try { bytes = b64uDecode(envelope.ct).length; } catch { this.dropped['invalid-envelope']++; return; }
    if (bytes > MAX_PEER_CIPHERTEXT) { this.dropped['too-large']++; return; }
    // Cheap replay rejection before any decryption; the counter itself moves only after acceptance.
    if (member.role !== 'observer' && member.seqEpoch === envelope.epoch && envelope.seq <= member.lastSeq) { this.dropped.replay++; return; }
    if (member.pending) this.dropped.replaced++;
    else this.ready.push(member.id);
    member.pending = envelope;
    this.pump();
  }

  private pump(): void {
    while (!this.disposed && this.active < this.maxConcurrent && this.ready.length) {
      const id = this.ready.shift()!;
      const member = this.members.get(id);
      const envelope = member?.pending;
      if (!member || !envelope) continue;
      member.pending = undefined;
      this.active++; this.peakActive = Math.max(this.peakActive, this.active);
      const generation = member.generation, epochGeneration = this.generation;
      void this.process(id, envelope, generation, epochGeneration).finally(() => { this.active--; this.pump(); });
    }
  }

  private async process(id: string, envelope: MuSealHead & { iv: string; ct: string }, generation: number, epochGeneration: number): Promise<void> {
    const before = this.members.get(id);
    const observer = before?.role === 'observer';
    let inner: PeerState | undefined;
    try {
      const opened = observer
        ? await this.options.model!.openPeer(envelope)
        : await (this.options.open ?? openMessage)(this.key, envelope, { backend: this.options.backend });
      inner = opened.type === 'peer_state' ? opened : undefined;
    } catch { this.dropped['auth-failed']++; return; }
    const member = this.members.get(id);
    if (this.disposed || !member || member !== before || member.generation !== generation || (!observer && this.generation !== epochGeneration)) {
      this.dropped.stale++; return;
    }
    if (!inner || inner.type !== 'peer_state') { this.dropped['invalid-envelope']++; return; }
    if (inner.selfId !== id) { this.dropped['self-mismatch']++; return; }
    if (observer) {
      if (!inner.model || inner.pose !== undefined || inner.selection !== undefined) { this.dropped.role++; return; }
      if (member.modelRev === inner.model.rev && envelope.seq <= (member.modelSeq ?? -1)) { this.dropped.replay++; return; }
      // Only after authentication, role and membership validation; never reset by host epoch changes.
      member.modelRev = inner.model.rev; member.modelSeq = envelope.seq;
      this.options.model?.acknowledge(id, inner.model);
      return;
    }
    if (!inner.pose || !inner.selection) { this.dropped.role++; return; }
    if (envelope.epoch !== this.options.currentEpoch()) { this.dropped['stale-epoch']++; return; }
    if (member.seqEpoch === envelope.epoch && envelope.seq <= member.lastSeq) { this.dropped.replay++; return; }
    // Authenticated, schema-valid (decodeInner), member, current epoch: only now advance the counter.
    member.seqEpoch = envelope.epoch; member.lastSeq = envelope.seq;
    if (inner.model) this.options.model?.acknowledge(id, inner.model);
    if (this.participants.has(id)) {
      this.applyPose(member, inner.pose);
      this.applySelection(member, this.resolvable(inner.selection));
    }
  }

  private resolvable(selection: readonly string[]): string[] {
    const out: string[] = [];
    for (const address of selection) {
      let ok = false;
      try { ok = this.options.resolves(address); } catch { ok = false; }
      if (ok && !out.includes(address)) out.push(address);
    }
    return out;
  }

  // ── Host's own state ───────────────────────────────────────────────────

  /** The host's camera pose and selection (exact addresses of the local selection). */
  sampleHost(pose: PresencePose | undefined, selection: readonly string[]): void {
    if (this.disposed || !this.selfId) return;
    const host = this.participants.get(this.selfId);
    if (!host) return;
    if (pose) this.applyPose(host, pose);
    this.applySelection(host, [...selection]);
  }

  private applyPose(member: Member, pose: PresencePose): void {
    if (!poseChanged(member.pose, pose)) return;
    member.pose = { pos: [...pose.pos], dir: [...pose.dir] };
    this.posesDirty = true; this.poseVersion++;
    this.options.onChange?.();
  }

  private applySelection(member: Member, selection: string[]): void {
    // Highlights are recomputed only when the selection really changed.
    if (sameSelection(member.selection, selection)) return;
    member.selection = selection; member.rev++; member.stamp = ++this.stamp;
    this.selectionVersion++;
    this.scheduleSelection(member);
    this.options.onChange?.();
  }

  private scheduleSelection(member: Member): void {
    if (member.selectionTimer !== undefined) return; // the pending send takes the newest state
    const wait = member.lastSelectionSentAt + PRESENCE_SELECTION_INTERVAL_MS - this.now();
    if (wait <= 0) { this.sendSelection(member); return; }
    member.selectionTimer = this.setTimer(() => {
      member.selectionTimer = undefined;
      if (!this.disposed && this.participants.get(member.id) === member) this.sendSelection(member);
    }, wait);
  }

  private sendSelection(member: Member, target?: string): void {
    if (!target) member.lastSelectionSentAt = this.now();
    this.emit({ v: 2, type: 'presence_selection', simTime: 0, id: member.id, rev: member.rev, selection: [...member.selection] }, target);
  }

  // ── Outbound ──────────────────────────────────────────────────────────

  /** Pose fan-out, called every 67 ms (≤ 15 Hz): one presence_pose when any pose changed. */
  tick(): void {
    if (this.disposed || !this.posesDirty) return;
    this.posesDirty = false;
    this.emit(this.poseMessage());
  }

  /** Join/resync of one guest: roster, every selection and the poses, targeted. */
  initTarget(target: string): void {
    if (this.disposed || !target || this.members.get(target)?.role === 'observer') return;
    this.emit(this.rosterMessage(), target);
    for (const member of this.participants.values()) if (member.rev > 0) this.sendSelection(member, target);
    this.emit(this.poseMessage(), target);
  }

  /**
   * A new host epoch (constructor or reset): followers start an empty presence store, guests a new
   * sequence. Discard pending decryptions and counters, then re-send everything to everyone.
   */
  onEpoch(): void {
    if (this.disposed) return;
    this.generation++;
    for (let i = this.ready.length - 1; i >= 0; i--) if (this.members.get(this.ready[i])?.role !== 'observer') this.ready.splice(i, 1);
    for (const member of this.members.values()) {
      if (member.role === 'observer') continue;
      member.pending = undefined; member.seqEpoch = undefined; member.lastSeq = -1;
    }
    if (!this.participants.size) return;
    this.emit(this.rosterMessage());
    for (const member of this.participants.values()) if (member.rev > 0) this.sendSelection(member);
    this.posesDirty = true;
  }

  private rosterMessage(): PresenceRoster {
    const members = [...this.participants.values()].map(m => ({ id: m.id, name: m.name, color: m.color, role: m.role }));
    return { v: 2, type: 'presence_roster', simTime: 0, members };
  }

  private poseMessage(): PresencePoseMsg {
    const poses: PresencePoseMsg['poses'] = [];
    for (const m of this.participants.values()) if (m.pose) poses.push({ id: m.id, pos: [...m.pose.pos], dir: [...m.pose.dir] });
    return { v: 2, type: 'presence_pose', simTime: 0, poses };
  }

  /** Byte budget: an outgoing message that would not fit the relay's 4 KiB is never sent. */
  private emit(inner: PresenceRoster | PresencePoseMsg | PresenceSelection, target?: string): void {
    let message = inner;
    if (this.bytes(message) > MAX_OUT_PLAINTEXT && message.type === 'presence_roster') {
      // Names are the only variable part of a roster: shorten them rather than lose the roster.
      message = { ...message, members: message.members.map(m => ({ ...m, name: presenceName(m.name, 12) })) };
    }
    if (this.bytes(message) > MAX_OUT_PLAINTEXT) { this.dropped['oversized-out']++; return; }
    this.options.emit(message, target);
  }

  private bytes(inner: PresenceRoster | PresencePoseMsg | PresenceSelection): number {
    try { return this.utf8.encode(encodeInner(inner)).length; } catch { return Infinity; }
  }

  private setTimer(callback: () => void, ms: number): unknown {
    return (this.options.setTimer ?? ((cb: () => void, t: number) => setTimeout(cb, t)))(callback, ms);
  }
  private clearTimer(handle: unknown): void {
    (this.options.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(handle);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const member of this.members.values()) {
      member.generation++; member.pending = undefined;
      if (member.selectionTimer !== undefined) this.clearTimer(member.selectionTimer);
    }
    this.participants.clear(); this.members.clear(); this.ready.length = 0;
    this.key.fill(0);
  }
}
