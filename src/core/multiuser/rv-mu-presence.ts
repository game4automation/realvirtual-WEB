// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Multiuser presence (plan-2620 P3): who is in the session, where they look, what they selected.
 *
 * Shared pieces of the leader, the guests and the view: participant colours, the follower's
 * presence store and the guest's `peer_state` sender. Everything here is presence only - no
 * signal write, no command, no document operation and no model state (signals 1/6). Selections
 * are full occurrence addresses; a receiver resolves them exactly or drops them (node-identity 4).
 * Display names are never an identity (node-identity 13): participants are keyed by relay id.
 */

import { encodeInner } from './rv-mu-codec';
import { sealMessage, type MuCryptoBackend, type MuSealHead } from './rv-mu-crypto';
import {
  MU_PRESENCE_LIMITS, type PeerState, type PresenceInner, type PresencePose, type PresenceRole, type Vec3,
} from './rv-mu-protocol';

/** Presence runs behind the LAN multiuser gate (plan-2527 stage development). */
export const MULTIUSER_PRESENCE_GATE = 'multiuser.lan';
/** Guest pose/selection updates: ≤ 15/s, i.e. at least ceil(1000 / 15) ms apart (Gate P3, round 4). */
export const PEER_STATE_MIN_INTERVAL_MS = 67;
/** Host pose fan-out period (≤ 15 Hz). */
export const PRESENCE_POSE_INTERVAL_MS = 67;
/** Per participant at most one presence_selection every 200 ms (≤ 5/s); the final state follows within 200 ms. */
export const PRESENCE_SELECTION_INTERVAL_MS = 200;
/** A pose counts as changed beyond 5 mm or about 0.5° of view direction. */
export const PRESENCE_POSE_EPSILON_M = 0.005;
const PRESENCE_DIR_COS = Math.cos(0.5 * Math.PI / 180);

/**
 * Guest colours: fixed, distinct, none of them blue - blue is the host's (the viewer's standard
 * selection highlight). Order is the assignment order.
 */
export const PRESENCE_GUEST_PALETTE: readonly string[] = Object.freeze([
  '#e53935', '#43a047', '#fb8c00', '#8e24aa', '#fdd835', '#d81b60', '#00897b', '#795548',
  '#9e9d24', '#f4511e', '#ba68c8', '#7cb342', '#ffb300', '#bdbdbd', '#c0ca33',
]);

/** `0x1e88ff` → `#1e88ff`. */
export function hexColor(value: number): string { return '#' + (value & 0xffffff).toString(16).padStart(6, '0'); }

function rgb(color: string): [number, number, number] | undefined {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return undefined;
  const n = parseInt(match[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function distance(a: string, b: string): number {
  const x = rgb(a), y = rgb(b);
  return x && y ? Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) : Infinity;
}
/** A wish closer than this to an assigned colour (or the host blue) is not "free". */
const WISH_MIN_DISTANCE = 64;
const HOST_MIN_DISTANCE = 120;

/**
 * Colour for a joining guest: its wish when it is a valid colour that is free (not near the host
 * blue nor near a colour already in use), else the first unused palette colour. Unique within the
 * session for up to {@link PRESENCE_GUEST_PALETTE}.length guests.
 */
export function assignPresenceColor(wish: string | undefined, taken: Iterable<string>, hostColor: string): string {
  const used = [...taken].map(c => c.toLowerCase());
  const wanted = wish?.trim().toLowerCase();
  if (wanted && rgb(wanted) && distance(wanted, hostColor) >= HOST_MIN_DISTANCE
    && used.every(c => distance(c, wanted) >= WISH_MIN_DISTANCE)) return wanted;
  const free = PRESENCE_GUEST_PALETTE.find(c => !used.includes(c));
  return free ?? PRESENCE_GUEST_PALETTE[used.length % PRESENCE_GUEST_PALETTE.length];
}

/** One participant as the view draws it. `stamp` orders selections ("last marker wins"). */
export interface PresenceParticipant {
  id: string;
  name: string;
  color: string;
  role: PresenceRole;
  pose?: PresencePose;
  selection: readonly string[];
  rev: number;
  stamp: number;
}
/** What the view reads; `selectionVersion` changes only when a selection, colour or member changes. */
export interface PresenceSnapshot {
  readonly participants: ReadonlyMap<string, PresenceParticipant>;
  readonly poseVersion: number;
  readonly selectionVersion: number;
}

/** Sanitised display name for the roster: no control characters, at most 40 code points. */
export function presenceName(name: unknown, max: number = MU_PRESENCE_LIMITS.maxNameLength): string {
  const text = typeof name === 'string' ? name.replace(/\p{Cc}/gu, '').trim() : '';
  const chars = [...text];
  return (chars.length > max ? chars.slice(0, max) : chars).join('') || 'Guest';
}

export function sameSelection(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** True when two poses differ by more than 5 mm or about 0.5° of view direction. */
export function poseChanged(a: PresencePose | undefined, b: PresencePose | undefined): boolean {
  if (!a || !b) return a !== b;
  const moved = Math.hypot(a.pos[0] - b.pos[0], a.pos[1] - b.pos[1], a.pos[2] - b.pos[2]);
  const dot = a.dir[0] * b.dir[0] + a.dir[1] * b.dir[1] + a.dir[2] * b.dir[2];
  return moved > PRESENCE_POSE_EPSILON_M || dot < PRESENCE_DIR_COS;
}

const round4 = (v: number) => { const r = Math.round(v * 1e4) / 1e4; return Object.is(r, -0) ? 0 : r; };
/**
 * Camera pose → wire pose: position and unit direction (target − position), rounded to 0.1 mm /
 * 1e-4. Undefined for a degenerate or out-of-range camera (the codec would reject it).
 */
export function presencePose(position: Vec3, target: Vec3): PresencePose | undefined {
  const d: Vec3 = [target[0] - position[0], target[1] - position[1], target[2] - position[2]];
  const length = Math.hypot(d[0], d[1], d[2]);
  if (!Number.isFinite(length) || length < 1e-9) return undefined;
  const limit = MU_PRESENCE_LIMITS.maxCoordinate;
  if (position.some(v => !Number.isFinite(v) || Math.abs(v) > limit)) return undefined;
  return { pos: [round4(position[0]), round4(position[1]), round4(position[2])],
    dir: [round4(d[0] / length), round4(d[1] / length), round4(d[2] / length)] };
}

/**
 * Own selection as sent: at most 16 addresses of at most 128 characters, in selection order. The
 * receiver never trims - an oversized message is dropped there - so the sender keeps within bounds.
 */
export function boundedSelection(addresses: readonly (string | undefined | null)[]): string[] {
  const out: string[] = [];
  for (const a of addresses) {
    if (typeof a !== 'string' || !a || a.length > MU_PRESENCE_LIMITS.maxAddressLength || out.includes(a)) continue;
    out.push(a);
    if (out.length >= MU_PRESENCE_LIMITS.maxSelection) break;
  }
  return out;
}

// ── Follower: presence store ────────────────────────────────────────────────

/**
 * The follower's presence state, independent of model keyframes (Gate P3, round 3): the last
 * pose, the selection with the highest `rev` and the roster, per participant. A new host epoch
 * starts empty - the leader re-sends roster, selections and poses after every epoch start.
 */
export class MuPresenceStore implements PresenceSnapshot {
  readonly participants = new Map<string, PresenceParticipant>();
  poseVersion = 0;
  selectionVersion = 0;
  private epoch: string | undefined;
  private stamp = 0;

  /** Apply an authenticated, accepted host presence message. Returns whether anything changed. */
  apply(head: Pick<MuSealHead, 'epoch'>, inner: PresenceInner): boolean {
    if (head.epoch !== this.epoch) {
      if (this.participants.size) { this.selectionVersion++; this.poseVersion++; }
      this.participants.clear(); this.epoch = head.epoch;
    }
    switch (inner.type) {
      case 'presence_roster': return this.roster(inner.members);
      case 'presence_selection': {
        const p = this.participants.get(inner.id);
        if (!p || inner.rev <= p.rev) return false;
        p.rev = inner.rev; p.selection = inner.selection.slice(); p.stamp = ++this.stamp;
        this.selectionVersion++;
        return true;
      }
      case 'presence_pose': {
        let changed = false;
        for (const entry of inner.poses) {
          const p = this.participants.get(entry.id);
          if (!p) continue;
          p.pose = { pos: [...entry.pos], dir: [...entry.dir] }; changed = true;
        }
        if (changed) this.poseVersion++;
        return changed;
      }
      default: return false; // peer_state never reaches a follower
    }
  }

  private roster(members: Array<{ id: string; name: string; color: string; role: PresenceRole }>): boolean {
    const ids = new Set(members.map(m => m.id));
    let changed = false;
    for (const id of [...this.participants.keys()]) if (!ids.has(id)) { this.participants.delete(id); changed = true; }
    for (const m of members) {
      const p = this.participants.get(m.id);
      if (!p) {
        this.participants.set(m.id, { id: m.id, name: m.name, color: m.color, role: m.role, selection: [], rev: 0, stamp: 0 });
        changed = true;
      } else if (p.name !== m.name || p.color !== m.color || p.role !== m.role) {
        p.name = m.name; p.color = m.color; p.role = m.role; changed = true;
      }
    }
    if (changed) { this.selectionVersion++; this.poseVersion++; }
    return changed;
  }

  colorOf(id: string): string | undefined { return this.participants.get(id)?.color; }

  clear(): void {
    if (this.participants.size) { this.selectionVersion++; this.poseVersion++; }
    this.participants.clear(); this.epoch = undefined;
  }
}

// ── Guest: peer_state sender ────────────────────────────────────────────────

export interface PeerStateSenderOptions {
  key: Uint8Array;
  send(json: string): void;
  backend?: MuCryptoBackend;
  now?: () => number;
  /** Tests: a deterministic IV per message. Never in production. */
  iv?: () => Uint8Array;
}
export interface PeerStateSample {
  selfId: string | undefined;
  /** The host epoch this guest accepted (guest sequence restarts on every new epoch). */
  epoch: { epoch: string; epochNo: number } | undefined;
  pose: PresencePose | undefined;
  selection: readonly string[];
}

/**
 * Guest → host presence. Sends only after the relay told us our `selfId` and a host epoch is
 * known; always a complete state (pose AND selection), because the relay keeps only the latest
 * peer_state per sender. At most every {@link PEER_STATE_MIN_INTERVAL_MS}; a change inside the
 * window goes out with the next allowed sample, so the final state is never lost. Never sends a
 * plaintext avatar_update/cursor_ray.
 */
export class MuPeerStateSender {
  private readonly key: Uint8Array;
  private readonly now: () => number;
  private epoch: string | undefined;
  private seq = 0;
  private lastSentAt = -Infinity;
  private lastPose: PresencePose | undefined;
  private lastSelection: readonly string[] | undefined;
  private tail: Promise<void> = Promise.resolve();
  private disposed = false;
  /** Messages over the plaintext budget (never truncated, never sent). */
  oversized = 0;
  sent = 0;

  constructor(private readonly options: PeerStateSenderOptions) {
    if (options.key.length !== 32) throw new Error('peer_state needs the 32-byte session key');
    this.key = options.key.slice();
    this.now = options.now ?? (() => performance.now());
  }

  /** Call regularly (e.g. every 67 ms). Returns whether a message was started. */
  update(sample: PeerStateSample): boolean {
    if (this.disposed || !sample.selfId || !sample.epoch || !sample.pose) return false;
    const newEpoch = sample.epoch.epoch !== this.epoch;
    const changed = newEpoch || poseChanged(this.lastPose, sample.pose)
      || !this.lastSelection || !sameSelection(this.lastSelection, sample.selection);
    if (!changed) return false;
    const now = this.now();
    if (!newEpoch && now - this.lastSentAt < PEER_STATE_MIN_INTERVAL_MS) return false; // next sample sends it
    const inner: PeerState = {
      v: 2, type: 'peer_state', simTime: 0, selfId: sample.selfId,
      pose: { pos: [...sample.pose.pos], dir: [...sample.pose.dir] }, selection: [...sample.selection],
    };
    if (new TextEncoder().encode(encodeInner(inner)).length > MU_PRESENCE_LIMITS.maxPeerPlaintextBytes) {
      this.oversized++; return false;
    }
    if (newEpoch) { this.epoch = sample.epoch.epoch; this.seq = 0; }
    const head: MuSealHead = {
      type: 'peer_state', cls: 'latest', stream: 'peer', epoch: sample.epoch.epoch, epochNo: sample.epoch.epochNo, seq: ++this.seq,
    };
    this.lastSentAt = now; this.lastPose = inner.pose; this.lastSelection = inner.selection;
    const iv = this.options.iv?.();
    this.tail = this.tail.then(async () => {
      if (this.disposed) return;
      const envelope = await sealMessage(this.key, head, inner, { backend: this.options.backend, ...(iv ? { iv } : {}) });
      if (this.disposed) return;
      this.options.send(JSON.stringify(envelope)); this.sent++;
    }).catch(() => { /* a failed send is replaced by the next change */ });
    return true;
  }

  /** Drain queued sealing (tests). */
  settled(): Promise<void> { return this.tail; }

  dispose(): void { this.disposed = true; this.key.fill(0); }
}
