// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import type { RVViewer } from '../core/rv-viewer';
import type { PlayerInfo } from '../core/engine/rv-avatar-manager';
import type { MuTransport, MuTransportFactory } from '../core/multiuser/rv-mu-transport';
import { FollowerMode } from '../core/engine/rv-follower-mode';
import { isFollowerBoot } from '../core/engine/rv-follower-flag';
import { DOC_CHECK_MESSAGES, FollowerApplier, type DocCheck, type LoadedDoc, type MuRoomState } from '../core/multiuser/rv-mu-follower-applier';
import { b64uDecode, b64uEncode, deriveSessionKey, generateSessionKey } from '../core/multiuser/rv-mu-crypto';
import type { HostState } from '../core/multiuser/rv-mu-protocol';
import { decideJoin, type MultiuserTransport } from '../core/multiuser/rv-mu-join-gate';
import { loadMultiuserSettings, saveMultiuserSettings } from '../core/hmi/multiuser-settings-store';
import { isServedByConnectOrigin } from '../core/hmi/connect-state';
import { getFragmentRoomKey, getFragmentSecret } from '../core/hmi/password-gate-state';
import type { DocRef, RunState } from '../core/multiuser/rv-mu-protocol';
import type { MuLeaderPublisher } from '../core/multiuser/rv-mu-leader-publisher';
import type { MuLeaderLock } from '../core/multiuser/rv-mu-leader-lock';
import { TickStage } from '../core/rv-tick-stages';
import { readSessionStorage, removeSessionStorage, writeSessionStorage } from '../core/rv-safe-storage';
import { isReleased } from '../core/rv-release-gate';
import type { Object3D } from 'three';
import {
  MULTIUSER_PRESENCE_GATE, MuPeerStateSender, MuPresenceStore, PRESENCE_POSE_INTERVAL_MS, boundedSelection, presencePose,
  type PresenceSnapshot,
} from '../core/multiuser/rv-mu-presence';
import { MuModelStreamLeader, type ModelTransferProgress } from '../core/multiuser/rv-mu-model-stream-leader';
import { MuPresenceLeader, type PresencePlayer } from '../core/multiuser/rv-mu-presence-leader';
import { MuPresenceView, PRESENCE_HOST_COLOR } from '../core/multiuser/rv-mu-presence-view';
import { withFollowerJoinRetry } from '../core/multiuser/rv-mu-follower-join-retry';
import type { PresencePose } from '../core/multiuser/rv-mu-protocol';
import '../core/multiuser/rv-mu-plugin-context';

const LEADER_GONE_MESSAGE = 'Leader disconnected. Ask the host for a new link.';
const BACKGROUND_HINT = 'This tab is in the background - followers may receive fewer updates.';

/** Six-character room code for a same-machine session (the relay assigns its own). */
function newLocalJoinCode(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
}

/** Guest relay/page and provided model for any encrypted relay (the LAN field name is retained). */
export interface MultiuserLanInvite {
  wsUrl: string;
  viewerUrl: string;
  /** false in a Vite dev run: there is no viewer on the LAN port, a guest link would not open. */
  shellAvailable: boolean;
  shareKeyId: string;
  /** Plain sha256 hex of the provided GLB. */
  revision: string;
  byteLength: number;
}
/** What a leader hands to followers: room code plus, through a relay, the member key and session secret. */
export interface MultiuserInvite { joinCode: string; roomKey?: string; sessionSecret?: string; lan?: MultiuserLanInvite }

/** Saved document GLB and guest addresses, independent of the leader's relay address. */
export interface MultiuserLanShare {
  bytes: ArrayBuffer;
  /** Optional discovery context; streaming never uploads to CONNECT. */
  connectOrigin?: string;
  wsUrl: string;
  viewerUrl: string;
  shellAvailable: boolean;
}

export type MultiuserStatus = 'idle' | 'connecting' | 'connected' | 'error';
export interface PendingConfirmation { kind: 'foreign-relay' | 'hosted'; relayUrl: string }
export interface MultiuserSnapshot {
  connected: boolean;
  /** A disconnected follower keeps authority until the user leaves. */
  sessionActive: boolean;
  status: MultiuserStatus;
  statusMessage: string;
  serverUrl: string;
  localName: string;
  localRole: string;
  playerCount: number;
  players: PlayerInfo[];
  pendingConfirmation: PendingConfirmation | null;
  /** Replicated run state for follower UI, without starting local simulation. */
  leaderRunState?: RunState;
  /** Leader only: the data a follower link needs (plan-789). */
  invite?: MultiuserInvite;
  /** Follower: the leader's snapshot names another document (plan-2620 F9). */
  docCheck?: Exclude<DocCheck, 'ok'>;
  /** plan-2620 P3: this participant's leader-assigned presence colour (host: selection blue). */
  localColor?: string;
  modelTransfers?: ModelTransferProgress[];
}
export interface MultiuserJoinOptions {
  fromLink?: boolean;
  transport?: MultiuserTransport;
  /** Derived session key for embedders/tests; never persisted. */
  sessionKey?: Uint8Array;
  /** Original invitation secret (base64url), required for navigation when supplying a derived key. */
  sessionSecret?: string;
  roomKey?: string;
  /** Production compatibility fallback for relays whose room_state omits selfId.
   * Never used before room_state, and never overrides a relay-provided id. */
  selfId?: string;
  /** Host entry: Phase 5 resolves/shares the document before opening the room. */
  leaderDoc?: DocRef;
  /** Guest address metadata; saved bytes can also be supplied independently via modelBytes. */
  lan?: MultiuserLanShare;
  /** Saved GLB for every relay, independent of automatic LAN discovery. */
  modelBytes?: ArrayBuffer;
  sendRateHz?: number;
  keyframeIntervalS?: number;
  followCamera?: boolean;
  followSelection?: boolean;
}
interface PendingJoin { options: MultiuserJoinOptions; color: string; transport: MultiuserTransport }

/** Thin v2 session owner. Model state is exclusively applied by FollowerApplier. */
export class MultiuserPlugin implements RVViewerPlugin {
  readonly id = 'multiuser';
  readonly core = true;
  readonly order = 15;
  private context: PluginContext | null = null;
  private transport: MuTransport | null = null;
  private applier: FollowerApplier | null = null;
  private publisher: MuLeaderPublisher | null = null;
  private leaderLock: MuLeaderLock | null = null;
  private viewRequested = false;
  private pageHiding = false;
  private offPageshow: (() => void) | undefined;
  private readonly epochs = new Map<string, number>();
  private leaderRunState: RunState | undefined;
  private hostEpoch: string | undefined;
  private unsubscribers: Array<() => void> = [];
  private generation = 0;
  // Discard in the unsaved guard can clear/reload the model before navigation.
  private navigationGeneration = 0;
  private guardedNavigation: number | null = null;
  private startedFromUrl = false;
  private destroyed = false;
  private pendingJoin: PendingJoin | null = null;
  private _pendingConfirmation: PendingConfirmation | null = null;
  private _serverUrl = '';
  private _localName = '';
  private _localRole: 'leader' | 'follower' | 'observer' = 'observer';
  private _joinCode = '';
  private _status: MultiuserStatus = 'idle';
  private _statusMessage = '';
  /** Follower: `gone` is final until an explicit leave (plan-2383 Phase 4B). */
  private leaderGone = false;
  /** Leader only: this tab is hidden, so browsers may throttle its publishing. */
  private backgroundHint = false;
  private players: PlayerInfo[] = [];
  private selfId: string | undefined;
  private _invite: MultiuserInvite | undefined;
  /** Leader model buffers, derived model key and connection-local transfer state. */
  private modelStream: MuModelStreamLeader | null = null;
  private docCheck: DocCheck = 'ok';
  private lastLeaderDoc: DocRef | undefined;
  // plan-2620 P3 presence: the leader owns the trust boundary and fan-out, a guest sends its own
  // pose/selection and keeps a store; both draw the others. Encrypted relay sessions only.
  private presenceLeader: MuPresenceLeader | null = null;
  private presenceStore: MuPresenceStore | null = null;
  private presenceSender: MuPeerStateSender | null = null;
  private presenceView: MuPresenceView | null = null;
  /** Leader: the last relay roster (host included) for the presence colours. */
  private roomPlayers: PresencePlayer[] = [];

  transportFactory?: MuTransportFactory;

  init(_viewer: RVViewer, context?: PluginContext): void {
    this.context = context ?? null;
    context?.installFollowerMode?.(host => new FollowerMode(host));
    this.watchPageshow();
  }
  private watchPageshow(): void {
    this.offPageshow?.();
    const page = typeof window === 'undefined' ? undefined : window;
    const pageshow = (event: PageTransitionEvent) => {
      if (!event.persisted || !this.pageHiding || this.destroyed) return;
      this.pageHiding = false;
      this.startedFromUrl = false;
      this.onStart();
    };
    page?.addEventListener?.('pageshow', pageshow);
    this.offPageshow = () => page?.removeEventListener?.('pageshow', pageshow);
  }
  get serverUrl(): string { return this._serverUrl; }
  get localName(): string { return this._localName; }
  get joinCode(): string { return this._joinCode; }
  get localRole(): 'leader' | 'follower' | 'observer' { return this._localRole; }
  get isConnected(): boolean { return this._status === 'connected'; }
  get snapshot(): MultiuserSnapshot {
    return {
      connected: this.isConnected, status: this._status,
      statusMessage: this._statusMessage || (this.backgroundHint ? BACKGROUND_HINT : ''),
      sessionActive: !!this.publisher || (this.context?.followerMode.active ?? false),
      serverUrl: this._serverUrl, localName: this._localName, localRole: this._localRole,
      playerCount: this.players.length, players: this.getConnectedUsers(),
      pendingConfirmation: this._pendingConfirmation ? { ...this._pendingConfirmation } : null,
      ...(this._invite && this.publisher ? { invite: { ...this._invite } } : {}),
      ...(this.leaderRunState ? { leaderRunState: { ...this.leaderRunState } } : {}),
      ...(this.docCheck !== 'ok' ? { docCheck: this.docCheck } : {}),
      ...(this.localPresenceColor() ? { localColor: this.localPresenceColor() } : {}),
      ...(this.modelStream ? { modelTransfers: this.modelStream.progress } : {}),
    };
  }

  joinSession(serverUrl: string, name: string, color = '#2196F3', role = 'observer', joinCode = '', options: MultiuserJoinOptions = {}): void {
    if (this.destroyed) return;
    this.navigationGeneration++;
    this.cleanup();
    this._serverUrl = serverUrl.trim(); this._localName = name;
    this._localRole = isFollowerBoot() ? 'follower' : role === 'leader' || role === 'host' ? 'leader' : role === 'follower' ? 'follower' : 'observer';
    this._joinCode = joinCode;
    const settings = loadMultiuserSettings();
    const pageOrigin = typeof window === 'undefined' ? '' : window.location.origin;
    const connectOrigin = isServedByConnectOrigin() ? pageOrigin : undefined;
    const selected = options.transport ?? settings.transport;
    const transport = selected === 'auto' ? connectOrigin ? 'connect' : 'same-machine' : selected;
    if (!this._serverUrl && transport === 'connect' && connectOrigin) {
      this._serverUrl = connectOrigin.replace(/^http/, 'ws') + '/multiuser';
    }
    const decision = decideJoin({
      relayUrl: this._serverUrl, pageOrigin,
      connectOrigin, transport,
      hostedConsentGiven: settings.hostedConsentGiven, fromLink: options.fromLink === true,
    });
    this._serverUrl = decision.relayUrl;
    this.pendingJoin = { color, transport, options: { ...options, sessionKey: options.sessionKey?.slice() } };
    this._status = 'idle'; this._statusMessage = '';
    if (decision.action !== 'connect') {
      this._pendingConfirmation = { kind: decision.action === 'confirm-hosted' ? 'hosted' : 'foreign-relay', relayUrl: decision.relayUrl };
      this._emitChanged();
    } else this.connectPending();
  }

  /** Start as the room host. Leadership also requires this document's Web Lock. */
  startSession(serverUrl: string, name: string, joinCode: string, options: MultiuserJoinOptions & { leaderDoc: DocRef }): void {
    this.joinSession(serverUrl, name, '#2196F3', 'leader', joinCode, options);
  }

  /**
   * Start a session with this tab as leader for the open document (plan-789).
   * `same-machine` uses a BroadcastChannel; `connect` uses the relay at `relayUrl`.
   */
  hostSession(name: string, transport: 'same-machine' | 'connect', relayUrl = '', lan?: MultiuserLanShare): void {
    const identity = this.context?.documentIdentity();
    if (!identity) { this.fail('Open a saved document before starting a session.'); return; }
    const url = typeof window === 'undefined' ? '' : window.location.href;
    this.startSession(transport === 'connect' ? relayUrl : '', name, '', {
      transport, leaderDoc: { kind: 'url', projectId: identity.projectId, documentId: identity.documentId, revision: '', url },
      ...(lan && transport === 'connect' ? { lan, modelBytes: lan.bytes } : {}),
    });
  }

  /**
   * Leader of a relay session: provide a new saved version of the model (plan-2620, on the
   * button only). Guests see "Leader model changed" with their next snapshot.
   */
  async reshareModel(bytes: ArrayBuffer): Promise<void> {
    const invite = this._invite;
    const publisher = this.publisher;
    if (!invite?.lan || !invite.sessionSecret || !publisher || !this.modelStream) {
      throw new Error('No network session to provide the model to.');
    }
    const generation = this.generation;
    const { provideLeaderModel } = await import('../core/multiuser/rv-mu-model-share');
    const secret = b64uDecode(invite.sessionSecret);
    const stream = this.modelStream;
    try {
      const provided = await provideLeaderModel(bytes, { joinCode: invite.joinCode });
      if (generation !== this.generation || this.publisher !== publisher) { provided.bytes.fill(0); return; }
      const ready = await stream.provide(provided.bytes, provided.revision, secret);
      if (!ready || stream.revision !== provided.revision || generation !== this.generation || this.modelStream !== stream) return;
      publisher.setDoc(provided.doc);
      this._invite = { ...invite, lan: { ...invite.lan, shareKeyId: provided.revision, revision: provided.revision, byteLength: provided.byteLength } };
      this._emitChanged();
    } finally { secret.fill(0); }
  }

  /** Follower after "Leader model changed": open the guest link of the leader's current model. */
  async reloadGuestModel(): Promise<boolean> {
    if (this.docCheck !== 'leader-model-changed' || !this.lastLeaderDoc || typeof window === 'undefined') return false;
    const share = await import('../core/multiuser/rv-mu-model-share');
    const state = share.getGuestBlobState();
    const href = state ? share.buildGuestReloadUrl(window.location.href, this.lastLeaderDoc, state) : null;
    if (!href) return false;
    const { navigateFollower } = await import('../core/multiuser/rv-follower-navigation');
    navigateFollower(href);
    return true;
  }

  confirmPendingJoin(): void {
    if (!this.pendingJoin || !this._pendingConfirmation) return;
    if (this._pendingConfirmation.kind === 'hosted') {
      saveMultiuserSettings({ ...loadMultiuserSettings(), hostedConsentGiven: true });
    }
    // Foreign-address approval lasts for this request only.
    this.connectPending();
  }
  rejectPendingJoin(): void { this.leaveSession(); }
  leaveSession(): void {
    if (this.destroyed) return;
    if (this._localRole === 'leader') removeSessionStorage('rv-mu-local-host');
    const generation = ++this.navigationGeneration;
    this.resetSession();
    // plan-2620 F11: a guest drops its kept link keys on leave.
    void import('../core/multiuser/rv-mu-model-share').then(m => m.clearGuestBlobState()).catch(() => {});
    if (isFollowerBoot()) {
      void import('../core/multiuser/rv-follower-navigation').then(({ buildLeaveUrl, navigateFollower }) => {
        if (!this.destroyed && generation === this.navigationGeneration) navigateFollower(buildLeaveUrl(window.location.href));
      }).catch(() => {
        if (!this.destroyed && generation === this.navigationGeneration) this.fail('Unable to leave session.');
      });
    }
  }
  /** Panel list; with presence, every colour is the leader-assigned one (one colour per participant everywhere). */
  getConnectedUsers(): PlayerInfo[] {
    const presence = this.presenceLeader ?? this.presenceStore;
    return this.players.map(player => ({ ...player, color: presence?.colorOf(player.id) ?? player.color }));
  }
  private localPresenceColor(): string | undefined {
    if (this.presenceLeader) return PRESENCE_HOST_COLOR;
    return this.selfId ? this.presenceStore?.colorOf(this.selfId) : undefined;
  }

  // ── Presence (plan-2620 P3) ──────────────────────────────────────────────

  /** Presence needs an encrypted relay session and the LAN multiuser gate (stage development). */
  private presenceEnabled(plaintext: boolean): boolean { return !plaintext && isReleased(MULTIUSER_PRESENCE_GATE); }

  /** Exact occurrence-address resolution only (node-identity 4); never by name or path. */
  private resolvePresenceAddress(context: PluginContext, address: string): Object3D | undefined {
    try {
      const host = context.multiuserFollowerHost;
      const root = host.currentModelRoot;
      return (root && host.registry?.resolveAddressIn(root, address)) || undefined;
    } catch { return undefined; }
  }
  private localPresencePose(context: PluginContext): PresencePose | undefined {
    const state = context.camera.getCameraState();
    return presencePose(state.position.toArray() as [number, number, number], state.target.toArray() as [number, number, number]);
  }
  private localPresenceSelection(context: PluginContext): string[] {
    return boundedSelection(context.overlay.selectedNodes.map(node => context.nodes?.getAddressForNode(node)));
  }
  /** Sample this participant's own pose/selection every 67 ms (≤ 15/s), on leader and guest. */
  private startPresenceTimer(context: PluginContext, generation: number): void {
    const handle = setInterval(() => {
      if (generation !== this.generation) return;
      if (this.presenceLeader) {
        this.presenceLeader.sampleHost(this.localPresencePose(context), this.localPresenceSelection(context));
        this.presenceLeader.tick();
      } else if (this.presenceSender && this.transport?.state === 'open') {
        this.presenceSender.update({
          selfId: this.selfId, epoch: this.applier?.hostEpoch,
          pose: this.localPresencePose(context), selection: this.localPresenceSelection(context),
        });
      }
    }, PRESENCE_POSE_INTERVAL_MS);
    this.unsubscribers.push(() => clearInterval(handle));
  }
  /** Releases everything presence built: ghosts, labels, emphasis channels and keys (plugins 4). */
  private disposePresence(): void {
    const built = !!(this.presenceView || this.presenceLeader || this.presenceStore);
    this.presenceView?.dispose(); this.presenceView = null;
    this.presenceLeader?.dispose(); this.presenceLeader = null;
    this.presenceSender?.dispose(); this.presenceSender = null;
    this.presenceStore = null;
    this.modelStream?.dispose(); this.modelStream = null;
    this.roomPlayers = [];
    if (built) this.context?.overlay?.release();
  }

  /** Presence is drawn in the render frame only; a moving ghost requests the next frame. */
  onBeforeFrame(dtSeconds: number): void {
    const presence: PresenceSnapshot | null = this.presenceLeader ?? this.presenceStore;
    const context = this.context;
    if (!presence || !context) return;
    this.presenceView ??= new MuPresenceView(context.overlay, address => this.resolvePresenceAddress(context, address));
    const self = this.presenceLeader ? this.presenceLeader.hostId : this.selfId;
    if (this.presenceView.update(presence, self, dtSeconds)) context.overlay.markDirty();
  }

  onModelLoaded(): void { this.onStart(); }
  private onStart(): void {
    if (this.startedFromUrl || typeof window === 'undefined') { this._emitChanged(); return; }
    this.startedFromUrl = true;
    const params = new URLSearchParams(window.location.search);
    const server = params.get('server') ?? params.get('relay') ?? params.get('multiuserServer');
    if (!isFollowerBoot() && server === null && !params.has('joinCode') && !params.has('code')) {
      // Resume only a locally hosted room for the same stable document. Share /
      // relay credential persistence belongs to the Phase 5 model-share owner.
      const context = this.context;
      if (context) this.beginLeaderStart(async current => {
        await context.whenSceneReady();
        if (!current()) return;
        let saved: { doc: DocRef; projectId: string; documentId: string; room: string; name: string; url: string } | undefined;
        try { saved = JSON.parse(readSessionStorage('rv-mu-local-host') ?? 'null') ?? undefined; } catch { return; }
        const identity = context.documentIdentity();
        if (saved && identity && saved.projectId === identity.projectId && saved.documentId === identity.documentId) {
          this.startSession(saved.url, saved.name, saved.room, { transport: 'same-machine', leaderDoc: saved.doc });
        }
      });
    }
    if (isFollowerBoot() || server !== null || params.has('joinCode') || params.has('code')) {
      const settings = loadMultiuserSettings();
      // Code-only links use the local/CONNECT default, never a saved foreign server.
      const connect = isServedByConnectOrigin();
      const localRelay = connect ? window.location.origin.replace(/^http/, 'ws') + '/multiuser' : '';
      const hash = new URLSearchParams(window.location.hash.slice(1));
      this.joinSession(server ?? localRelay, params.get('name') ?? params.get('multiuserName') ?? settings.displayName,
        params.get('multiuserColor') ?? '#2196F3', params.get('role') ?? params.get('multiuserRole') ?? 'follower',
        params.get('joinCode') ?? params.get('code') ?? '', {
          fromLink: true,
          transport: params.get('muTransport') === 'same-machine' ? 'same-machine' : server ? 'connect' : connect ? 'connect' : 'same-machine',
          // plan-2620: the boot captures and scrubs #rk= with #k=; the hash is the pre-capture fallback.
          roomKey: getFragmentRoomKey() ?? hash.get('rk') ?? undefined,
          sessionSecret: hash.get('k') ?? undefined,
        });
    } else this._emitChanged();
  }
  onModelCleared(): void {
    if (this.guardedNavigation !== this.navigationGeneration) this.navigationGeneration++;
    this.resetSession();
  }
  private onDestroy(): void {
    this.navigationGeneration++;
    this.offPageshow?.(); this.offPageshow = undefined;
    this.resetSession();
  }
  onDeactivate(): void { this.onDestroy(); }
  onActivate(): void { this.watchPageshow(); this._emitChanged(); }
  dispose(): void { this.destroyed = true; this.onDestroy(); this.context = null; }

  private connectPending(): void {
    const request = this.pendingJoin;
    if (!request) return;
    this.pendingJoin = null; this._pendingConfirmation = null;
    const generation = this.generation;
    const context = this.context;
    this._status = 'connecting'; this._statusMessage = ''; this._emitChanged();
    if (this._localRole === 'leader') {
      if (!context) { this.fail('Multiuser requires a viewer context.'); return; }
      this.beginLeaderStart(current => this.openLeader(request, context, generation, current), request);
      return;
    }
    if (!isFollowerBoot()) {
      const navigationGeneration = this.navigationGeneration;
      void this.navigatePending(request, navigationGeneration).catch(() => {
        if (!this.destroyed && navigationGeneration === this.navigationGeneration) this.fail('Unable to reload into the session. Reopen the original invitation link.');
      }).finally(() => request.options.sessionKey?.fill(0));
      return;
    }
    if (!context) { request.options.sessionKey?.fill(0); this.fail('Multiuser requires a viewer context.'); return; }
    // Authority is established synchronously, before opening a transport or receiving data.
    context.followerMode.enter();
    void this.open(request, context, generation).catch(error => {
      if (generation === this.generation) this.fail(error instanceof Error ? error.message : 'Unable to join session.');
    }).finally(() => request.options.sessionKey?.fill(0));
  }

  private async navigatePending(request: PendingJoin, generation: number): Promise<void> {
    const { buildFollowerUrl, navigateFollower } = await import('../core/multiuser/rv-follower-navigation');
    const { getProjectStore } = await import('../core/project/project-store');
    const isCurrent = () => !this.destroyed && generation === this.navigationGeneration;
    if (!isCurrent()) return;
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const captured = getFragmentSecret();
    const sessionSecret = request.options.sessionSecret ?? (captured ? b64uEncode(captured) : hash.get('k') ?? undefined);
    if (request.transport !== 'same-machine' && (!sessionSecret || b64uDecode(sessionSecret).length !== 32)) {
      this.fail('The original invitation secret is required to reload into the session.');
      return;
    }
    const join = {
      serverUrl: this._serverUrl, joinCode: this._joinCode, name: this._localName,
      color: request.color, roomKey: request.options.roomKey ?? getFragmentRoomKey() ?? hash.get('rk') ?? undefined, sessionSecret,
    };
    const store = getProjectStore();
    if (store.hasUnsavedWork()) {
      this.guardedNavigation = generation;
      try {
        if (!await store.guardPlannerArrival()) {
          if (isCurrent()) this.resetSession();
          return;
        }
      } finally {
        if (this.guardedNavigation === generation) this.guardedNavigation = null;
      }
    }
    // Save as may change the document address; use its final URL after the guard.
    if (isCurrent()) navigateFollower(buildFollowerUrl(window.location.href, join));
  }

  private async open(request: PendingJoin, context: PluginContext, generation: number): Promise<void> {
    let factory = this.transportFactory;
    if (!factory && request.transport !== 'same-machine') {
      factory = (await import('../core/multiuser/rv-mu-ws-transport')).createWebSocketTransport;
    }
    if (!factory && request.transport === 'same-machine') {
      // Keep the early Phase 4 local relay behind feature/session activation.
      factory = (await import('../core/multiuser/rv-mu-broadcast-transport')).createBroadcastTransport;
    }
    if (!factory) throw new Error('Multiuser transport is not available in this build yet.');
    await context.whenSceneReady();
    if (generation !== this.generation) return;
    const plaintext = request.transport === 'same-machine';
    let key: Uint8Array | undefined = request.options.sessionKey?.slice();
    if (!key && !plaintext) {
      const hash = typeof window === 'undefined' ? new URLSearchParams() : new URLSearchParams(window.location.hash.slice(1));
      const secret = request.options.sessionSecret ? b64uDecode(request.options.sessionSecret)
        : getFragmentSecret() ?? (hash.has('k') ? b64uDecode(hash.get('k')!) : null);
      if (!secret) throw new Error('The session key is missing from the invitation link.');
      key = await deriveSessionKey(secret, this._joinCode);
    }
    if (generation !== this.generation) { key?.fill(0); return; }
    // plan-2620 F9: what this follower loaded, for the snapshot document check.
    const guest = plaintext ? null : (await import('../core/multiuser/rv-mu-model-share')).getGuestBlobState();
    if (generation !== this.generation) { key?.fill(0); return; }
    const loadedDoc = (): LoadedDoc => {
      if (guest) return { kind: 'blob', revision: guest.revision };
      // Embedders (and minimal hosts) may not expose a document identity: then nothing is compared.
      const identity = typeof context.documentIdentity === 'function' ? context.documentIdentity() : null;
      return identity ? { kind: 'document', projectId: identity.projectId, documentId: identity.documentId } : null;
    };
    try {
      this.applier = new FollowerApplier(context.multiuserFollowerHost, undefined, {
        ...(plaintext ? { plaintext: true } : { sessionKey: key }),
        loadedDoc,
        onDocCheck: (verdict, doc) => {
          if (generation !== this.generation) return;
          this.docCheck = verdict; this.lastLeaderDoc = doc;
          this._statusMessage = verdict === 'ok' ? '' : DOC_CHECK_MESSAGES[verdict];
          this._emitChanged();
        },
        onHostState: state => this.handleControl(state),
        onRoomState: state => {
          const id = typeof state.selfId === 'string' && state.selfId.trim() ? state.selfId : request.options.selfId;
          if (id) {
            this.selfId = id;
            this.applier?.adoptSelfId(id);
          }
        },
        onResyncNeeded: () => this.requestResync(),
        onRunState: run => { this.leaderRunState = { ...run }; this._emitChanged(); },
        // plan-2620 P3: presence goes to its own store at admission, never through the model queues.
        onPresence: (head, inner) => {
          if (generation !== this.generation || !this.presenceStore) return;
          if (this.presenceStore.apply(head, inner) && inner.type === 'presence_roster') this._emitChanged();
        },
      });
      if (this.presenceEnabled(plaintext) && key) {
        this.presenceStore = new MuPresenceStore();
        this.presenceSender = new MuPeerStateSender({
          key, send: json => { if (generation === this.generation && this.transport?.state === 'open') this.transport.send(json); },
        });
        this.startPresenceTimer(context, generation);
      }
    } finally { key?.fill(0); }
    // Arm BEFORE open/send: an adapter may answer synchronously from send().
    this.applier.expectSnapshot();
    const joinFactory = guest ? withFollowerJoinRetry(factory, message => {
      if (generation === this.generation) this.fail(message);
    }) : factory;
    const transport = this.transport = joinFactory(this._serverUrl);
    this.unsubscribers.push(transport.onMessage(raw => {
      if (generation !== this.generation) return;
      let message: unknown;
      try { message = JSON.parse(raw); } catch { return; }
      // ingest dispatches host_state/room_state to onHostState on the render frame.
      if (plaintext && message && typeof message === 'object' && 'v' in message && !('ct' in message)) {
        const { epoch, epochNo, seq, cls, stream, target, ...inner } = message as Record<string, unknown>;
        void this.applier?.ingestPlain({ type: inner.type, epoch, epochNo, seq, cls, stream, target }, inner);
      } else void this.applier?.ingest(message);
    }), transport.onStateChange(state => {
      if (generation !== this.generation) return;
      if (state === 'open' && this.isConnected) this.requestResync();
      if (state === 'closed' || state === 'error') this.connectionLost();
    }));
    await transport.open();
    if (generation !== this.generation) {
      // An asynchronous adapter may finish opening after leave/deactivation closed it.
      if (this.transport !== transport) transport.close();
      return;
    }
    transport.send(JSON.stringify({ type: 'room_join', joinCode: this._joinCode, roomKey: request.options.roomKey,
      role: this._localRole, name: this._localName, color: request.color,
      followCamera: request.options.followCamera, followSelection: request.options.followSelection }));
    if (generation === this.generation) { this._status = 'connected'; this._emitChanged(); }
  }

  /** Every host entry arms cancellation synchronously, including resume's scene wait. */
  private beginLeaderStart(start: (current: () => boolean) => Promise<void>, request?: PendingJoin): void {
    if (this.destroyed || this.pageHiding) return;
    const generation = this.generation;
    const current = () => generation === this.generation && !this.pageHiding && !this.destroyed;
    const page = typeof window === 'undefined' ? undefined : window;
    const pagehide = () => {
      if (!current()) return;
      this.pageHiding = true;
      this.generation++;
      request?.options.sessionKey?.fill(0);
      const transport = this.transport;
      this.transport = null;
      for (const off of this.unsubscribers.splice(0)) off();
      this.disposePresence();
      this.publisher?.dispose(); this.publisher = null;
      this.leaderLock?.dispose(); this.leaderLock = null;
      this.viewRequested = false; this.backgroundHint = false;
      this.players = [];
      this.selfId = undefined;
      transport?.close('pagehide');
      this._status = 'idle'; this._statusMessage = ''; this._emitChanged();
    };
    page?.addEventListener('pagehide', pagehide);
    this.unsubscribers.push(() => page?.removeEventListener('pagehide', pagehide));
    void start(current).catch(error => {
      if (current()) this.fail(error instanceof Error ? error.message : 'Unable to start session.');
    }).finally(() => request?.options.sessionKey?.fill(0));
  }

  private async openLeader(request: PendingJoin, context: PluginContext, generation: number, current: () => boolean): Promise<void> {
    let doc = request.options.leaderDoc;
    if (!doc) throw new Error('Resolve the session document before starting the leader.');
    // Same machine: the leader names the room. Relay: the relay assigns it in room_created (plan-789).
    if (!this._joinCode && request.transport === 'same-machine') this._joinCode = newLocalJoinCode();
    await context.whenSceneReady();
    if (!current()) return;
    const identity = context.documentIdentity();
    if (!identity) throw new Error('Save the document before starting a session.');
    const { MuLeaderLock } = await import('../core/multiuser/rv-mu-leader-lock');
    if (!current()) return;
    const lock = this.leaderLock = new MuLeaderLock();
    const acquired = await lock.acquire(JSON.stringify([identity.projectId, identity.documentId]));
    if (!current()) { lock.dispose(); return; }
    if (!acquired || !lock.held) {
      throw new Error(lock.supported ? 'Another tab is already the leader for this document.' : 'This browser cannot safely host a session because Web Locks are unavailable.');
    }
    const ownsLock = () => current() && this.leaderLock === lock && lock.held;
    const { MuLeaderPublisher } = await import('../core/multiuser/rv-mu-leader-publisher');
    if (!ownsLock()) { lock.dispose(); return; }
    let factory = this.transportFactory;
    const plaintext = request.transport === 'same-machine';
    if (!factory && plaintext) factory = (await import('../core/multiuser/rv-mu-broadcast-transport')).createBroadcastTransport;
    if (!factory) factory = (await import('../core/multiuser/rv-mu-ws-transport')).createWebSocketTransport;
    if (!ownsLock()) { lock.dispose(); return; }
    let key = request.options.sessionKey?.slice();
    this.unsubscribers.push(() => key?.fill(0));
    // A known room (embedders, tests) derives its key before opening; a code-less relay host gets
    // its room from room_created first (plan-789).
    const presetRoom = !plaintext && !!this._joinCode;
    try {
      if (presetRoom && !key) {
        const secret = request.options.sessionSecret;
        if (!secret) throw new Error('A session secret is required to host through a relay.');
        key = new Uint8Array(await deriveSessionKey(b64uDecode(secret), this._joinCode));
      }
      if (!ownsLock()) { lock.dispose(); return; }
      const transport = this.transport = factory(this._serverUrl);
      const pendingSnapshots: string[] = [];
      const pendingPeers = new Map<string, unknown>();
      let roomCreated: ((created: { joinCode: string; roomKey: string; hostSecret?: string }) => void) | undefined;
      let roomFailed: ((error: Error) => void) | undefined;
      this.unsubscribers.push(transport.onMessage(raw => {
        if (!ownsLock()) return;
        let message: Record<string, unknown>;
        try { message = JSON.parse(raw); } catch { return; }
        if (message.type === 'room_created' && typeof message.joinCode === 'string' && typeof message.roomKey === 'string') {
          roomCreated?.({ joinCode: message.joinCode, roomKey: message.roomKey,
            ...(typeof message.hostSecret === 'string' ? { hostSecret: message.hostSecret } : {}) });
        } else if (message.type === 'error' && roomFailed) {
          roomFailed(new Error(typeof message.message === 'string' ? message.message : 'The relay refused the session.'));
        } else if (message.type === 'state_snapshot_request' && typeof message.target === 'string') {
          if (this.publisher) {
            if (this.roomPlayers.some(p => p.id === message.target && p.role === 'observer')) return;
            this.publisher.snapshot(message.target);
            // plan-2620 P3: join/resync gets its presence right behind its snapshot (same chain).
            this.presenceLeader?.initTarget(message.target);
          } else pendingSnapshots.push(message.target);
        }
        else if (message.type === 'peer_state') {
          if (this.presenceLeader) this.presenceLeader.ingest(message);
          else if (raw.length <= 8192 && typeof message.from === 'string' && this.roomPlayers.some(p => p.id === message.from)) {
            pendingPeers.set(message.from, message);
          }
        }
        else if (message.type === 'room_leave' && typeof message.id === 'string') {
          this.roomPlayers = this.roomPlayers.filter(p => p.id !== message.id);
          this.modelStream?.leave(message.id);
          pendingPeers.delete(message.id);
          if (this.presenceLeader) { this.presenceLeader.leave(message.id); this._emitChanged(); }
        }
        else if (message.type === 'room_state') {
          const players = Array.isArray(message.players) ? message.players : [];
          this.viewRequested = players.some(p => p.followCamera || p.followSelection);
          this.handleControl(message as MuRoomState);
          this.roomPlayers = players.filter((p): p is PresencePlayer => !!p && typeof p === 'object' && typeof p.id === 'string');
          for (const id of pendingPeers.keys()) if (!this.roomPlayers.some(p => p.id === id)) pendingPeers.delete(id);
          this.presenceLeader?.setRoster(this.selfId, this.roomPlayers);
          if (this.presenceLeader) this._emitChanged();
        }
      }), transport.onStateChange(state => {
        if (!this.pageHiding && generation === this.generation && (state === 'closed' || state === 'error')) this.fail('Leader transport disconnected.');
      }));
      await transport.open();
      if (!ownsLock()) { transport.close('pagehide'); lock.dispose(); return; }
      if (plaintext || presetRoom) {
        transport.send(JSON.stringify({ type: 'room_join', joinCode: this._joinCode, roomKey: request.options.roomKey,
          role: 'host', name: this._localName, color: request.color }));
        this._invite = plaintext ? { joinCode: this._joinCode }
          : { joinCode: this._joinCode, roomKey: request.options.roomKey, sessionSecret: request.options.sessionSecret };
      } else {
        // Relay (plan-789): the relay creates the room and hands out its code and member key.
        const created = await new Promise<{ joinCode: string; roomKey: string; hostSecret?: string }>((resolve, reject) => {
          roomCreated = resolve; roomFailed = reject;
          transport.send(JSON.stringify({ type: 'room_join', role: 'host', name: this._localName, color: request.color }));
          setTimeout(() => reject(new Error('The relay did not create a room in time.')), 10_000);
        }).finally(() => { roomCreated = undefined; roomFailed = undefined; });
        if (!ownsLock()) { transport.close('pagehide'); lock.dispose(); return; }
        this._joinCode = created.joinCode;
        const secret = request.options.sessionSecret ? b64uDecode(request.options.sessionSecret) : generateSessionKey();
        try {
          if (!key) key = new Uint8Array(await deriveSessionKey(secret, this._joinCode));
          if (!ownsLock()) return;
          this._invite = { joinCode: created.joinCode, roomKey: created.roomKey, sessionSecret: b64uEncode(secret) };
        } finally { secret.fill(0); }
      }
      // All encrypted relays use the same in-memory provision, including brain/relay overrides.
      const modelBytes = request.options.modelBytes ?? request.options.lan?.bytes;
      if (!plaintext && this.presenceEnabled(false) && modelBytes && this._invite?.sessionSecret) {
        const invite = this._invite;
        const secret = b64uDecode(invite.sessionSecret!);
        const { provideLeaderModel } = await import('../core/multiuser/rv-mu-model-share');
        try {
          const provided = await provideLeaderModel(modelBytes, { joinCode: this._joinCode });
          if (!ownsLock()) { provided.bytes.fill(0); return; }
          const stream = this.modelStream = new MuModelStreamLeader({
            send: (chunk, target, modelKey, valid) => this.publisher?.emitModelChunk(chunk, target, modelKey, valid) ?? Promise.resolve(false),
            onChange: () => { if (current()) this._emitChanged(); },
          });
          if (!await stream.provide(provided.bytes, provided.revision, secret) || !ownsLock()) return;
          doc = provided.doc;
          const lan = request.options.lan;
          this._invite = { ...invite, lan: {
            wsUrl: lan?.wsUrl ?? this._serverUrl, viewerUrl: lan?.viewerUrl ?? '',
            shellAvailable: (lan?.wsUrl ?? this._serverUrl).startsWith('wss:') || (lan?.shellAvailable ?? false),
            shareKeyId: provided.revision, revision: provided.revision, byteLength: provided.byteLength,
          } };
        } finally { secret.fill(0); }
      }
      // A transport may invoke lifecycle callbacks synchronously from send().
      if (!ownsLock()) { transport.close('pagehide'); lock.dispose(); return; }
      const room = this._joinCode;
      this.publisher = new MuLeaderPublisher(context.multiuserLeaderHost, transport, {
        doc: doc!, plaintext, sessionKey: key, sendRateHz: request.options.sendRateHz ?? (request.transport === 'hosted' ? 20 : 30),
        keyframeIntervalS: request.options.keyframeIntervalS,
        nextEpochNo: () => this.reserveEpoch(room),
        onTick: cb => context.simLoop.onTick(TickStage.POST, cb),
        getView: () => {
          if (!this.viewRequested) return undefined;
          const pose = context.camera.getCameraState();
          const camera = context.overlay.camera();
          return { camera: { position: pose.position.toArray() as [number, number, number], target: pose.target.toArray() as [number, number, number],
            up: camera.up.toArray() as [number, number, number], projection: camera.type === 'OrthographicCamera' ? 'ortho' : 'persp',
            ...('fov' in camera && typeof camera.fov === 'number' ? { fov: camera.fov } : {}),
            ...('zoom' in camera && typeof camera.zoom === 'number' ? { zoom: camera.zoom } : {}) },
            selection: context.overlay.selectedNodes.map(node => context.nodes?.getAddressForNode(node)).filter((a): a is string => !!a) };
        },
        onError: error => { if (generation === this.generation) this.fail(error instanceof Error ? error.message : 'Unable to publish session state.'); },
        // plan-2620 P3: a new epoch empties the guests' presence stores; re-send it all.
        onEpoch: () => this.presenceLeader?.onEpoch(),
      });
      const publisher = this.publisher;
      if (this.presenceEnabled(plaintext) && key) {
        this.presenceLeader = new MuPresenceLeader({
          key, hostColor: PRESENCE_HOST_COLOR, model: this.modelStream ?? undefined,
          emit: (inner, target) => { if (this.publisher === publisher) publisher.emitPresence(inner, target); },
          currentEpoch: () => publisher.currentEpoch,
          resolves: address => !!this.resolvePresenceAddress(context, address),
          onChange: () => context.overlay.markDirty(),
        });
        this.presenceLeader.setRoster(this.selfId, this.roomPlayers);
        for (const peer of pendingPeers.values()) this.presenceLeader.ingest(peer);
        pendingPeers.clear();
        this.startPresenceTimer(context, generation);
      }
      for (const target of pendingSnapshots) {
        if (this.roomPlayers.some(p => p.id === target && p.role === 'observer')) continue;
        this.publisher.snapshot(target); this.presenceLeader?.initTarget(target);
      }
      if (plaintext && typeof window !== 'undefined' && !writeSessionStorage('rv-mu-local-host', JSON.stringify({
        doc, projectId: identity.projectId, documentId: identity.documentId, room, name: this._localName, url: this._serverUrl,
      }))) throw new Error('Session storage is required to resume a local leader after reload.');
      this.watchLeaderVisibility(generation);
      this._status = 'connected'; this._emitChanged();
    } finally { key?.fill(0); }
  }

  /** Leader-only hint: a hidden tab may be throttled by the browser. No protocol or rate change. */
  private watchLeaderVisibility(generation: number): void {
    if (typeof document === 'undefined') return;
    const update = () => {
      if (generation !== this.generation) return;
      const hidden = document.visibilityState === 'hidden';
      if (hidden === this.backgroundHint) return;
      this.backgroundHint = hidden; this._emitChanged();
    };
    document.addEventListener('visibilitychange', update);
    this.unsubscribers.push(() => document.removeEventListener('visibilitychange', update));
    update();
  }

  private reserveEpoch(room: string): number {
    const storageKey = `rv-mu-epoch/${room}`;
    // Epoch persistence is mandatory: restarting at 1 leaves existing receivers
    // unable to distinguish a reload from delayed traffic of the previous host.
    const stored = Number(readSessionStorage(storageKey) ?? 0);
    const previous = Math.max(this.epochs.get(room) ?? 0, Number.isSafeInteger(stored) && stored >= 0 ? stored : 0);
    const epoch = Number.isSafeInteger(previous) && previous >= 0 ? previous + 1 : 1;
    if (!Number.isSafeInteger(epoch)) throw new Error('The session epoch counter is exhausted.');
    this.epochs.set(room, epoch);
    if (typeof window !== 'undefined' && !writeSessionStorage(storageKey, String(epoch))) throw new Error('Session storage is required to retain the room epoch.');
    return epoch;
  }

  private handleControl(state: HostState | MuRoomState): void {
    if (state.type === 'host_state') {
      // Final: after `gone` no later host_state (even the original leader's) is honoured.
      if (this.leaderGone) return;
      if (state.state === 'gone') { this.leaderGone = true; this.presenceStore?.clear(); }
      const recovering = state.state === 'present' && this._statusMessage === 'Leader reconnecting...';
      const restarted = state.hostEpoch !== undefined && state.hostEpoch !== this.hostEpoch;
      if (state.hostEpoch !== undefined) this.hostEpoch = state.hostEpoch;
      this._statusMessage = state.state === 'reconnecting' ? 'Leader reconnecting...' : state.state === 'gone' ? LEADER_GONE_MESSAGE : '';
      // A rejoined host already sends a new-epoch snapshot through discovery.
      // Another targeted resync could arrive a frame later and replay it twice.
      if (recovering && !restarted) this.requestResync();
    } else if (Array.isArray(state.players)) {
      // Only the relay-assigned id identifies us; display names may be shared.
      if (typeof state.selfId === 'string' && state.selfId.trim()) this.selfId = state.selfId;
      this.players = state.players.filter((p): p is PlayerInfo => !!p && typeof p === 'object'
        && typeof p.id === 'string' && typeof p.name === 'string' && typeof p.color === 'string'
        && typeof p.role === 'string' && p.role !== 'observer' && typeof p.xrMode === 'string' && p.id !== this.selfId);
    }
    this._emitChanged();
  }
  private requestResync(): void {
    this.applier?.expectSnapshot();
    if (this.transport?.state === 'open') this.transport.send(JSON.stringify({ type: 'resync' }));
  }
  private fail(message: string): void {
    this.cleanup(); this._status = 'error'; this._statusMessage = message; this._emitChanged();
  }
  private connectionLost(): void {
    const message = 'Connection to relay lost. Leave the session and join again to reconnect.';
    if (!this.isConnected) { this.fail(message); return; }
    this.generation++;
    for (const off of this.unsubscribers.splice(0)) off();
    const transport = this.transport; this.transport = null;
    transport?.close();
    // Presence of a lost connection is stale: ghosts and foreign selections go (plan-2620 P3).
    this.disposePresence();
    // Preserve the last replicated scene and follower authority until explicit leave.
    this._status = 'error'; this._statusMessage = message; this._emitChanged();
  }
  private cleanup(): void {
    this.generation++;
    if (this.leaderLock && !this.pageHiding) removeSessionStorage('rv-mu-local-host');
    this.pageHiding = false;
    this.pendingJoin?.options.sessionKey?.fill(0);
    this.pendingJoin = null; this._pendingConfirmation = null;
    for (const off of this.unsubscribers.splice(0)) off();
    this.disposePresence();
    this.publisher?.dispose(); this.publisher = null;
    this.leaderLock?.dispose(); this.leaderLock = null;
    this.viewRequested = false;
    this.leaderGone = false; this.backgroundHint = false;
    this.leaderRunState = undefined;
    this.hostEpoch = undefined;
    this._invite = undefined;
    this.docCheck = 'ok'; this.lastLeaderDoc = undefined;
    try { this.applier?.dispose(); }
    finally {
      this.applier = null;
      const transport = this.transport; this.transport = null;
      try { transport?.close(); }
      finally { this.players = []; this.selfId = undefined; }
    }
  }
  private resetSession(): void {
    this.cleanup(); this._status = 'idle'; this._statusMessage = ''; this._emitChanged();
  }
  private _emitChanged(): void { this.context?.emit('multiuser-changed', this.snapshot); }
}
