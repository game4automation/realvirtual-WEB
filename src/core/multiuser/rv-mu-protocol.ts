// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../engine/rv-signal-value';

export const PROTOCOL_VERSION = 2 as const;

export type MuType =
  | 'state_snapshot' | 'mu_lifecycle' | 'signal_delta' | 'sim_state' | 'addr_add'
  | 'drive_sync' | 'mu_sync' | 'view_sync' | 'model_chunk'
  | 'host_state' | 'room_state' | 'state_snapshot_request' | 'resync'
  | 'avatar_update' | 'cursor_ray' | 'cmd' | 'op_request'
  | 'peer_state' | 'presence_pose' | 'presence_selection' | 'presence_roster';

export type MuDeliveryClass = 'latest' | 'reliable';
export type MuStream = 'drive' | 'mu' | 'view';
/** plan-2620 P3: presence streams; never part of the model pipeline or its interpolation. */
export type MuPresenceStream = 'presence' | 'peer';

export const MU_TYPE_CLASS = Object.freeze({
  state_snapshot: 'reliable', mu_lifecycle: 'reliable', signal_delta: 'reliable', addr_add: 'reliable',
  sim_state: 'reliable', drive_sync: 'latest', mu_sync: 'latest', view_sync: 'latest',
  host_state: 'reliable', room_state: 'reliable', state_snapshot_request: 'reliable',
  resync: 'reliable', avatar_update: 'reliable', cursor_ray: 'reliable',
  cmd: 'reliable', op_request: 'reliable',
  model_chunk: 'reliable',
  peer_state: 'latest', presence_pose: 'latest', presence_selection: 'reliable', presence_roster: 'reliable',
} as const satisfies Record<MuType, MuDeliveryClass>);

export const MU_TYPE_STREAM = Object.freeze({
  state_snapshot: undefined, mu_lifecycle: undefined, signal_delta: undefined, addr_add: undefined,
  sim_state: undefined, drive_sync: 'drive', mu_sync: 'mu', view_sync: 'view',
  host_state: undefined, room_state: undefined, state_snapshot_request: undefined,
  resync: undefined, avatar_update: undefined, cursor_ray: undefined,
  cmd: undefined, op_request: undefined,
  model_chunk: undefined,
  peer_state: 'peer', presence_pose: 'presence', presence_selection: undefined, presence_roster: undefined,
} as const satisfies Record<MuType, MuStream | MuPresenceStream | undefined>);

/** Only these routing fields are plaintext; iv and ct are base64url. */
export interface MuEnvelope {
  type: MuType;
  cls: MuDeliveryClass;
  stream?: MuStream | MuPresenceStream;
  /** Random 16-byte host epoch, base64url; authenticated before decryption. */
  epoch: string;
  /** Monotonically increasing per room, retained with the host secret. */
  epochNo: number;
  /** One strictly increasing sequence across all host messages in an epoch. */
  seq: number;
  target?: string;
  /** Random 12-byte IV, base64url. */
  iv: string;
  /** AES-256-GCM ciphertext including its 16-byte tag, base64url. */
  ct: string;
}

export interface MuHeader {
  v: typeof PROTOCOL_VERSION;
  /** Leader simulation time in seconds. Routing fields belong outside the inner payload. */
  simTime: number;
}

/** glTF world-space metres, including poses of MUs under scaled parents. */
export type Vec3 = [number, number, number];
/** Quaternion components in x, y, z, w order. */
export type Quat = [number, number, number, number];

/** Local leaf definition matching plan-2382's public camera pose contract. */
export interface CameraPose {
  position: Vec3;
  target: Vec3;
  up?: Vec3;
  fov?: number;
  projection: 'persp' | 'ortho';
  zoom?: number;
}

/**
 * Plaintext client → relay liveness frame (plan-2620 F4). Sent every 30 s after the join, only
 * when `room_created`/`room_state` carried `features: ["heartbeat"]`; never forwarded.
 */
export interface MuHeartbeat { type: 'heartbeat' }
/** Relay feature names a client understands; unknown names are ignored. */
export type MuRelayFeature = 'heartbeat';

/**
 * Model locators stay inside the encrypted snapshot, never the routing header.
 * `connect-blob` (plan-2620): `revision` = `sha256:<hex>` of the plain GLB, `shareId` = room code,
 * P4 retains this locator shape for document checks; a stream's `shareKeyId` is its revision.
 * Model encryption uses the independent rv-mu-v2/model/<rev> key, never the legacy share key.
 */
export type DocRef =
  | { kind: 'url'; projectId: string; documentId: string; revision: string; url: string }
  | { kind: 'share' | 'connect-blob'; revision: string; shareId: string; shareKeyId: string };

export interface RunState {
  running: boolean;
  paused: boolean;
  /** Simulation time factor (the leader's REQUESTED factor). */
  speed: number;
  resetCount: number;
  /**
   * plan-2676 F6: the factor the leader's loop REACHED (simulated / wall seconds). Optional:
   * absent before the first measurement and from older leaders; followers only display it.
   */
  reachedSpeed?: number;
}

export interface MuState {
  /** Session-local clone key, never an authored node identity. */
  k: number;
  /** Full source occurrence address, required for late join. */
  src: string;
  pos: Vec3;
  rot: Quat;
  /** Grip occurrence address; pos/rot are local to this node while gripped. */
  parent?: string;
}

export type StateSnapshot = MuHeader & {
  type: 'state_snapshot';
  kf: number;
  /** Required by the sender for targeted join/resync snapshots; leaves the broadcast basis intact. */
  baseKf?: number;
  /** Wire address table retained by decode for adoption; logical references stay strings. */
  addr?: string[];
  doc: DocRef;
  run: RunState;
  signals: Array<{ name: string; value: SignalValue }>;
  /** Drive-native positions/speeds: mm and mm/s, or degrees and degrees/s. */
  drives: Array<{ a: string; p: number; s: number }>;
  mus: MuState[];
  preplaced: Array<{ a: string; present: boolean; pos?: Vec3; rot?: Quat; parent?: string }>;
  camera?: CameraPose;
  selection?: string[];
};

export type MuLifecycle = MuHeader & {
  type: 'mu_lifecycle';
  baseKf: number;
  spawned?: Array<{ k: number; src: string; pos: Vec3; rot: Quat }>;
  removed?: number[];
  preplacedRemoved?: string[];
  preplacedRestored?: string[];
};

/** Cheaper than forcing a keyframe (the full state); the reliable stream is strictly
 * seq-ordered, so additions are trivially ordered. Entries append contiguously and
 * remain valid until the next broadcast keyframe supplies its own complete table. */
export type AddrAdd = MuHeader & {
  type: 'addr_add'; baseKf: number; add: Array<{ i: number; a: string }>;
};

export type SignalDelta = MuHeader & {
  type: 'signal_delta'; signals: Array<{ name: string; value: SignalValue }>;
};
export type SimState = MuHeader & { type: 'sim_state'; run: RunState };

/** Latest messages are cumulative against the last broadcast keyframe, per stream. */
export type DriveSync = MuHeader & {
  type: 'drive_sync'; baseKf: number; drives: Array<{ a: string; p: number; s: number }>;
};
export type MuSync = MuHeader & {
  type: 'mu_sync'; baseKf: number; mus: MuState[];
  preplaced?: Array<{ a: string; pos: Vec3; rot: Quat; parent?: string }>;
};
export type ViewSync = MuHeader & {
  type: 'view_sync'; baseKf: number; camera?: CameraPose; selection?: string[];
};

/** Relay control, plaintext without an envelope or inner version header. */
export type HostState = {
  type: 'host_state'; state: 'present' | 'reconnecting' | 'gone'; hostEpoch?: string;
};
/** Assigned by the relay, never trusted from the sending client. */
export interface Relayed { from: string; fromRole: 'host' | 'follower' | 'observer' }

/** Reserved for future editing; v2 relays reject these messages. */
export type CommandMsg = {
  type: 'cmd'; id: string; baseRev: string; command: string; args: unknown;
};
export type OpRequest = { type: 'op_request' };

// ── Presence (plan-2620 P3) ────────────────────────────────────────────────
// Who is in the session, where they look and what they selected. End-to-end encrypted like every
// envelope; membership metadata (join name, role, colour wish, count) stays relay-visible as before.
// Presence is no signal, no command and no document operation (signals 1/6).

/** Bounds shared by sender and receiver; an oversized message is dropped, never truncated. */
export const MU_PRESENCE_LIMITS = Object.freeze({
  /** Participants with presence (host included); later joiners get none. */
  maxParticipants: 16,
  /** Selection entries per participant and characters per address. */
  maxSelection: 16, maxAddressLength: 128,
  /** Relay ids (CONNECT: GUID) and display names. */
  maxIdLength: 64, maxNameLength: 40,
  /** |pos| per axis in metres (±10 km); |dir| must be 1 within this tolerance. */
  maxCoordinate: 10_000, dirTolerance: 0.01,
  /** Plaintext of one peer_state; ciphertext adds the 16-byte AEAD tag. */
  maxPeerPlaintextBytes: 3072,
  /** Ciphertext incl. tag of any presence envelope (relay limit 4096). */
  maxCiphertextBytes: 4096,
});

/** Camera position and unit view direction, glTF world metres. */
export interface PresencePose { pos: Vec3; dir: Vec3 }

/**
 * Guest → host only (`stream: "peer"`, latest-wins at the relay per sender). Always complete:
 * a coalesced message must never lose the selection of an earlier one. Name and colour never
 * come from here; `selfId` must equal the relay-assigned `from`.
 */
export type PeerState = MuHeader & {
  type: 'peer_state'; selfId: string; pose?: PresencePose; selection?: string[]; model?: ModelAck;
};
/** Cumulative, connection-local acknowledgement; -1 requests the model. */
export interface ModelAck { rev: string; have: number }
export const MU_MODEL_LIMITS = Object.freeze({
  chunkBytes: 128 * 1024, window: 4, maxPlainBytes: 255 * 1024 * 1024,
  maxCiphertextBytes: 1024 * 1024, maxConcurrent: 2, maxRestarts: 2,
  stallMs: 30_000, retryMs: 5_000,
});
/** Host -> one relay member. Metadata is authenticated inside, never in the routing header. */
export type ModelChunk = MuHeader & {
  type: 'model_chunk'; rev: string; index: number; total: number; byteLength: number;
  /** Canonical padded base64 of at most 128 KiB raw GLB bytes. */
  bytes: string;
};
/** Host → guests (`stream: "presence"`, ≤ 15 Hz): poses of every participant, never selections. */
export type PresencePoseMsg = MuHeader & {
  type: 'presence_pose'; poses: Array<{ id: string } & PresencePose>;
};
/** Host → guests, reliable: ONE participant's complete selection; applied only when `rev` grows. */
export type PresenceSelection = MuHeader & {
  type: 'presence_selection'; id: string; rev: number; selection: string[];
};
export type PresenceRole = 'host' | 'follower' | 'observer';
/** Host → guests, reliable: the participant list with leader-assigned colours. */
export type PresenceRoster = MuHeader & {
  type: 'presence_roster'; members: Array<{ id: string; name: string; color: string; role: PresenceRole }>;
};
export type PresenceInner = PeerState | PresencePoseMsg | PresenceSelection | PresenceRoster;
export function isPresenceType(type: string): type is PresenceInner['type'] {
  return type === 'peer_state' || type === 'presence_pose' || type === 'presence_selection' || type === 'presence_roster';
}

/** Versioned inner content only; relay controls and reserved commands are not v2 payloads. */
export type MuInner = StateSnapshot | MuLifecycle | SignalDelta | SimState | DriveSync | MuSync | ViewSync | AddrAdd
  | PresenceInner | ModelChunk;
