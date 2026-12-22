// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { MuTransport, MuTransportFactory, MuTransportState } from './rv-mu-transport';
import { randomUuid } from '../engine/rv-random-uuid';

const HOST_PAYLOAD_TYPES = new Set(['state_snapshot', 'mu_lifecycle', 'signal_delta', 'sim_state',
  'addr_add', 'drive_sync', 'mu_sync', 'view_sync', 'host_state']);

/** Timer seam so tests can step time deterministically (plan-2383 Phase 4B). */
export interface MuBroadcastClock {
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(cb: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}
const browserClock: MuBroadcastClock = {
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (cb, ms) => setInterval(cb, ms),
  clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
};

interface Player { id: string; name: string; color: string; role: string; xrMode: string; followCamera?: boolean; followSelection?: boolean }
interface LocalMessage {
  kind: 'join' | 'presence' | 'leave' | 'request' | 'payload';
  room: string; sender: Player; target?: string; data?: string;
}

/** Early Phase 4: minimal same-origin relay, without leader election/publishing.
 * Each endpoint assigns a recipient id and acknowledges its own room_join.
 * Discovery and routing cross BroadcastChannel, so separate tabs need no shared
 * JS singleton. State remains in the existing encrypted protocol envelopes. */
// Phase 4 completion: the session owner now holds the document Web Lock and
// publishes logical v2 content without the encrypted relay envelope. The
// discovery/routing mechanics above also remain usable by protocol test peers.
class BroadcastTransport implements MuTransport {
  private channel: BroadcastChannel | undefined;
  private _state: MuTransportState = 'idle';
  private player: Player | undefined;
  private room = '';
  private readonly players = new Map<string, Player>();
  private readonly messages = new Set<(data: string) => void>();
  private readonly states = new Set<(state: MuTransportState) => void>();
  private heartbeat: unknown;
  private reconnectTimer: unknown;
  /** Final: after `gone` this endpoint rejects every later discovery and host_state. */
  private hostGone = false;
  private targetedRecovery = false;
  private readonly page = typeof window === 'undefined' ? undefined : window;
  private readonly pagehide = () => {
    if (this.player && this.isHost(this.player)) this.send(JSON.stringify({ type: 'host_state', state: 'reconnecting' }));
    this.shutdown();
  };

  constructor(private readonly url: string, private readonly clock: MuBroadcastClock = browserClock) {}
  get state(): MuTransportState { return this._state; }

  async open(): Promise<void> {
    if (this.channel) return;
    this.hostGone = false;
    this.setState('connecting');
    if (this.state !== 'connecting') return;
    try {
      // The session id is known only at room_join. Opening creates no channel.
      this.setState('open');
    } catch (error) { this.setState('error'); throw error; }
  }

  send(data: string): void {
    if (this.state !== 'open') throw new Error('Broadcast transport is not open');
    const message = JSON.parse(data) as Record<string, unknown>;
    if (message.type === 'room_join') {
      if (this.player) throw new Error('Leave before joining another room');
      this.hostGone = false;
      this.room = typeof message.joinCode === 'string' ? message.joinCode : '';
      const channel = this.channel = new BroadcastChannel(`rv-follow/${this.url ? this.url + '/' : ''}${this.room || 'local'}`);
      channel.onmessage = event => { if (this.channel === channel) this.receive(event.data); };
      this.player = { id: randomUuid(), name: String(message.name ?? ''),
        color: String(message.color ?? '#2196F3'), role: message.role === 'host' ? 'host' : message.role === 'follower' ? 'follower' : 'observer', xrMode: 'none',
        followCamera: message.followCamera === true, followSelection: message.followSelection === true };
      this.page?.addEventListener('pagehide', this.pagehide);
      if (this.isHost(this.player)) this.heartbeat = this.clock.setInterval(() => this.send(JSON.stringify({ type: 'host_state', state: 'present' })), 5000);
      this.players.set(this.player.id, this.player);
      this.roomState();
      this.post('join');
      return;
    }
    if (!this.player) throw new Error('Join a room before sending state');
    // After a final `gone` this endpoint sends nothing until leave + a new join.
    if (this.hostGone) return;
    if (message.type === 'resync' || message.type === 'state_snapshot_request') {
      // Followers can request only their own snapshot. The host receives the
      // assigned recipient id, never a caller-supplied replacement target.
      if (this.isHost(this.player)) return;
      this.post('request');
      return;
    }
    if (!this.isHost(this.player)) return;
    if (typeof message.type !== 'string' || !HOST_PAYLOAD_TYPES.has(message.type)) return;
    this.post('payload', typeof message.target === 'string' ? message.target : undefined, data);
  }

  close(reason?: 'pagehide'): void {
    if (reason === 'pagehide') { this.pagehide(); return; }
    if (this.player && this.isHost(this.player)) this.send(JSON.stringify({ type: 'host_state', state: 'gone' }));
    if (this.player && this.channel) this.post('leave');
    this.shutdown();
  }
  private shutdown(): void {
    this.page?.removeEventListener('pagehide', this.pagehide);
    this.clock.clearInterval(this.heartbeat); this.heartbeat = undefined;
    this.clock.clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined;
    this.targetedRecovery = false; this.hostGone = false;
    this.channel?.close(); this.channel = undefined;
    this.player = undefined; this.players.clear();
    this.setState('closed');
  }
  onMessage(cb: (data: string) => void): () => void {
    this.messages.add(cb); return () => { this.messages.delete(cb); };
  }
  onStateChange(cb: (state: MuTransportState) => void): () => void {
    this.states.add(cb); return () => { this.states.delete(cb); };
  }

  private isHost(player: Player): boolean { return player.role === 'host'; }
  private post(kind: LocalMessage['kind'], target?: string, data?: string): void {
    this.channel?.postMessage({ kind, room: this.room, sender: this.player!, target, data } satisfies LocalMessage);
  }
  private receive(value: unknown): void {
    if (!this.player || this.hostGone || !value || typeof value !== 'object') return;
    const message = value as LocalMessage;
    if (message.room !== this.room || !message.sender || typeof message.sender.id !== 'string'
      || message.sender.id === this.player.id || (message.target && message.target !== this.player.id)) return;
    const { sender } = message;
    const known = this.players.has(sender.id);
    switch (message.kind) {
      case 'join':
        this.remember(sender); this.roomState();
        if (this.isHost(sender)) this.hostPresent(sender.id);
        this.post('presence', sender.id);
        if (!known && this.isHost(this.player) && !this.isHost(sender)) this.snapshotRequest(sender.id);
        break;
      case 'presence':
        this.remember(sender); this.roomState();
        if (this.isHost(sender)) this.hostPresent(sender.id);
        if (!known && this.isHost(this.player) && !this.isHost(sender)) this.snapshotRequest(sender.id);
        break;
      case 'request':
        if (this.isHost(this.player) && !this.isHost(sender)) this.snapshotRequest(sender.id);
        break;
      case 'payload':
        if (known && this.isHost(sender) && typeof message.data === 'string') {
          let payload: { type?: string; state?: string };
          try { payload = JSON.parse(message.data); } catch { return; }
          if (!payload || typeof payload.type !== 'string' || !HOST_PAYLOAD_TYPES.has(payload.type)) return;
          if (payload.type === 'host_state') {
            if (payload.state === 'present') {
              // A room heartbeat proves host liveness, not recovery of this
              // recipient. It must not clear a targeted reconnect or its grace.
              if (this.targetedRecovery && !message.target) return;
              this.targetedRecovery = false;
              this.hostPresent();
            } else if (payload.state === 'reconnecting') {
              if (message.target) this.targetedRecovery = true;
              this.hostReconnecting();
            } else if (payload.state === 'gone') { this.hostEnded(); break; }
          }
          this.emit(message.data);
        }
        break;
      case 'leave':
        this.players.delete(sender.id); this.roomState();
        if (known && this.isHost(sender)) {
          this.hostEnded();
        }
        break;
    }
  }
  private remember(sender: Player): void {
    // A resumed tab has a fresh participant id. Its predecessor must not remain
    // in the roster or overwrite the new host state with delayed leave traffic.
    if (this.isHost(sender)) for (const [id, player] of this.players) {
      if (id !== sender.id && this.isHost(player)) this.players.delete(id);
    }
    this.players.set(sender.id, sender);
  }
  private hostPresent(hostEpoch?: string): void {
    // Discovery of a rejoined host establishes presence for every recipient,
    // including one recovering from the previous host's targeted interruption.
    if (hostEpoch) this.targetedRecovery = false;
    this.clock.clearTimeout(this.reconnectTimer);
    // A killed tab cannot send pagehide. Missing three heartbeats starts the
    // same reconnect grace period as a cooperative reload.
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.emit(JSON.stringify({ type: 'host_state', state: 'reconnecting' }));
      this.hostReconnecting();
    }, 15_000);
    if (hostEpoch) this.emit(JSON.stringify({ type: 'host_state', state: 'present', hostEpoch }));
  }
  private hostReconnecting(): void {
    this.clock.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.hostEnded();
    }, 30_000);
  }
  /** `gone` is final for this endpoint until an explicit leave or a new join. */
  private hostEnded(): void {
    if (this.hostGone) return;
    this.hostGone = true;
    this.clock.clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined;
    this.targetedRecovery = false;
    for (const [id, player] of this.players) if (this.isHost(player) && id !== this.player?.id) this.players.delete(id);
    this.roomState();
    this.emit(JSON.stringify({ type: 'host_state', state: 'gone' }));
  }
  private snapshotRequest(target: string): void {
    this.emit(JSON.stringify({ type: 'state_snapshot_request', target }));
  }
  private roomState(): void {
    this.emit(JSON.stringify({ type: 'room_state', selfId: this.player!.id, players: [...this.players.values()] }));
  }
  private emit(data: string): void {
    const channel = this.channel;
    queueMicrotask(() => {
      if (this.channel !== channel || this.state !== 'open') return;
      for (const cb of [...this.messages]) if (this.messages.has(cb)) cb(data);
    });
  }
  private setState(state: MuTransportState): void {
    if (this._state === state) return;
    this._state = state;
    for (const cb of [...this.states]) {
      if (this._state !== state) break;
      if (this.states.has(cb)) cb(state);
    }
  }
}

/** The url names the same-origin channel; room_join.joinCode partitions rooms. */
export const createBroadcastTransport = (url: string, clock: MuBroadcastClock = browserClock): MuTransport => new BroadcastTransport(url, clock);
