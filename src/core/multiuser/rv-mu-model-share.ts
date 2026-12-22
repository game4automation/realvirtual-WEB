// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Session model provision and invitations (plan-2620 P4).
 * Saved bytes stay in leader memory. The relay forwards targeted ciphertext only.
 * Old blob invitations fail without network access; the share boot uses a temporary observer.
 */

import { b64uDecode, b64uEncode, sha256, type MuCryptoOptions } from './rv-mu-crypto';
import { RVMU_MAX_PLAIN, RvmuError, toHex } from './rv-mu-blob';
import type { DocRef } from './rv-mu-protocol';
import { buildFollowerUrl } from './rv-follower-navigation';
import { SHARE_PUBLIC_VIEWER_BASE } from '../share/rv-share-target';

export const ROOM_KEY_HEADER = 'X-Multiuser-Room-Key';
export const HOST_SECRET_HEADER = 'X-Multiuser-Host-Secret';
/** Query marker of an RVMU guest link next to `glb=`. */
export const GLB_KIND_RVMU = 'rvmu';
export const GLB_KIND_STREAM = 'rvmu-stream';
/** Release gate of the LAN path (plan-2527 stage development). */
export const MULTIUSER_LAN_GATE = 'multiuser.lan';

// ── CONNECT health ─────────────────────────────────────────────────────────

/** `GET /health/detail` → `multiuserLan` (CONNECT, plan-2620 P1). */
export interface MultiuserLanInfo {
  enabled: boolean;
  wsUrl: string;
  viewerUrl: string;
  /** false in a pure Vite dev run: no viewer is served on the LAN port, guests cannot open it. */
  shellAvailable: boolean;
  lanAddress?: string;
  port?: number;
  /** Ranked guest addresses (LAN before VPN), when this CONNECT reports more than one. */
  addresses?: MultiuserLanAddress[];
}

export interface MultiuserLanAddress { address: string; kind: 'lan' | 'vpn' | 'other'; rank: number }

/**
 * Guest relay and viewer URL for one of the reported addresses: the host part of `wsUrl` and
 * `viewerUrl` is replaced, port and path stay. Unknown address or none given: the URLs as reported.
 */
export function lanUrlsFor(info: MultiuserLanInfo, address?: string): { wsUrl: string; viewerUrl: string } {
  if (!address || !info.addresses?.some(a => a.address === address)) return { wsUrl: info.wsUrl, viewerUrl: info.viewerUrl };
  const swap = (raw: string) => {
    try { const url = new URL(raw); url.hostname = address.includes(':') && !address.startsWith('[') ? `[${address}]` : address; return url.href; }
    catch { return raw; }
  };
  return { wsUrl: swap(info.wsUrl), viewerUrl: swap(info.viewerUrl) };
}

/** Read `multiuserLan` from the leader's own CONNECT. null = not available (older CONNECT, offline). */
export async function fetchMultiuserLan(connectOrigin: string, fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)): Promise<MultiuserLanInfo | null> {
  try {
    const response = await fetchImpl(`${connectOrigin.replace(/\/$/, '')}/health/detail`, { cache: 'no-store' });
    if (!response.ok) return null;
    return parseMultiuserLan(await response.json());
  } catch {
    return null;
  }
}

export function parseMultiuserLan(detail: unknown): MultiuserLanInfo | null {
  const lan = (detail && typeof detail === 'object' ? (detail as Record<string, unknown>).multiuserLan : undefined) as Record<string, unknown> | undefined;
  if (!lan || typeof lan !== 'object') return null;
  const text = (v: unknown) => typeof v === 'string' ? v : '';
  return {
    enabled: lan.enabled === true,
    wsUrl: text(lan.wsUrl),
    viewerUrl: text(lan.viewerUrl),
    shellAvailable: lan.shellAvailable === true,
    ...(typeof lan.lanAddress === 'string' ? { lanAddress: lan.lanAddress } : {}),
    ...(typeof lan.port === 'number' ? { port: lan.port } : {}),
    ...(Array.isArray(lan.addresses) ? { addresses: parseAddresses(lan.addresses) } : {}),
  };
}

function parseAddresses(raw: unknown[]): MultiuserLanAddress[] {
  return raw.flatMap(entry => {
    const e = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    if (typeof e.address !== 'string' || !e.address) return [];
    const kind: MultiuserLanAddress['kind'] = e.kind === 'lan' || e.kind === 'vpn' ? e.kind : 'other';
    return [{ address: e.address, kind, rank: typeof e.rank === 'number' ? e.rank : Number.MAX_SAFE_INTEGER }];
  }).sort((a, b) => a.rank - b.rank);
}

/** The CONNECT a leader page talks to over loopback: its own origin when CONNECT serves it, else 127.0.0.1:5100. */
export function leaderConnectOrigin(pageOrigin: string, servedByConnect: boolean): string {
  return servedByConnect ? pageOrigin : 'http://127.0.0.1:5100';
}

/** Leader relay = loopback to its own CONNECT; guests get the LAN wsUrl in their link. */
export function leaderRelayUrl(connectOrigin: string): string {
  return connectOrigin.replace(/^http/, 'ws').replace(/\/$/, '') + '/multiuser';
}

// ── Leader ─────────────────────────────────────────────────────────────────

/** Provisioning needs only the join code; optional P2 fields are accepted for caller compatibility. */
export interface LeaderBlobContext {
  joinCode: string;
  hostSecret?: string;
  /** Legacy input, unused: the stream manager derives and owns the model key. */
  sessionSecret?: Uint8Array;
  /** Legacy discovery context, never used for an HTTP upload. */
  connectOrigin?: string;
}

/** The `connect-blob` member of DocRef (its union kind 'share' | 'connect-blob' defeats Extract). */
export interface ConnectBlobDocRef { kind: 'connect-blob'; revision: string; shareId: string; shareKeyId: string }

export interface ProvidedModel {
  doc: ConnectBlobDocRef;
  /** Plain sha256 hex of the GLB. */
  revision: string;
  byteLength: number;
  /** Owned copy, released by the stream manager on replacement/leave. */
  bytes: Uint8Array;
}

/** Prepare a saved GLB for any relay. No CONNECT or blob HTTP request is involved.
 * The connect-blob DocRef shape is retained for P2 document-check compatibility;
 * shareKeyId now identifies the revision, while glbKind selects the stream transport.
 */
export async function provideLeaderModel(
  bytes: ArrayBuffer, ctx: LeaderBlobContext,
  opts: MuCryptoOptions & { fetchImpl?: typeof fetch; chunkSize?: number } = {},
): Promise<ProvidedModel> {
  if (!bytes.byteLength || bytes.byteLength > RVMU_MAX_PLAIN) throw new Error('The saved model exceeds the size limit.');
  const owned = new Uint8Array(bytes.slice(0));
  try {
    const revision = toHex(await sha256(owned, opts));
    return { doc: { kind: 'connect-blob', revision: `sha256:${revision}`, shareId: ctx.joinCode, shareKeyId: revision },
      revision, byteLength: owned.length, bytes: owned };
  } catch (error) { owned.fill(0); throw error; }
}

export interface GuestInvite {
  /** Base of the guest page. Today `multiuserLan.viewerUrl`; the base is an input, not an assumption. */
  viewerUrl: string;
  /** Guest relay. Today `multiuserLan.wsUrl`. */
  wsUrl: string;
  joinCode: string;
  roomKey: string;
  sessionSecret: string;
  shareKeyId?: string;
  /** Plain sha256 hex. */
  revision: string;
  name?: string;
}

/** Link base follows the guest relay scheme; secrets stay in the fragment. */
export function buildGuestInviteUrl(invite: GuestInvite): string {
  const relay = new URL(invite.wsUrl);
  if (relay.protocol !== 'ws:' && relay.protocol !== 'wss:') throw new Error('Invalid guest relay URL');
  const base = new URL(relay.protocol === 'wss:' ? SHARE_PUBLIC_VIEWER_BASE : invite.viewerUrl);
  base.search = ''; base.hash = '';
  const url = new URL(buildFollowerUrl(base.href, {
    serverUrl: invite.wsUrl, joinCode: invite.joinCode, name: invite.name ?? 'Guest',
    roomKey: invite.roomKey, sessionSecret: invite.sessionSecret,
  }));
  url.searchParams.set('glb', `${GLB_KIND_STREAM}:${invite.revision}`);
  url.searchParams.set('glbKind', GLB_KIND_STREAM);
  url.searchParams.set('rev', invite.revision);
  return url.href;
}

// ── Guest ──────────────────────────────────────────────────────────────────

export interface GuestBlobParams {
  /** Absolute blob URL from `glb`. */
  url: string;
  shareKeyId: string;
  /** Plain sha256 hex from `rev`. */
  revision: string;
}

/** Read the RVMU parameters from a page query; null when the link is not an RVMU guest link. */
export function readGuestBlobParams(search: string): GuestBlobParams | null {
  const params = new URLSearchParams(search);
  if (params.get('glbKind') !== GLB_KIND_RVMU) return null;
  const url = params.get('glb') ?? '';
  const shareKeyId = params.get('sk') ?? '';
  const revision = (params.get('rev') ?? '').toLowerCase();
  if (!url || !shareKeyId || !/^[0-9a-f]{64}$/.test(revision)) {
    throw new RvmuError('invalid-header', 'The invitation link is incomplete. Ask the leader for a new link.');
  }
  return { url, shareKeyId, revision };
}

/** What the guest loaded, kept for the document check and a "Reload" navigation. Memory only. */
export interface GuestBlobState {
  url: string;
  shareId: string;
  shareKeyId: string;
  revision: string;
  roomKey: string;
  /** Session secret, base64url (the fragment `k`). */
  sessionSecret: string;
}
let guestState: GuestBlobState | null = null;
export function getGuestBlobState(): GuestBlobState | null { return guestState ? { ...guestState } : null; }
/** Leave/room end/dispose: drop the kept keys. */
export function clearGuestBlobState(): void { guestState = null; }

/** Observer fetch injection for the share boot. Keep only the reload credentials, never model bytes. */
export async function fetchGuestStream(url: string, search: string, opts: FetchGuestBlobOptions & { isCurrent?(): boolean }): Promise<{ bytes: ArrayBuffer; revision: string }> {
  clearGuestBlobState();
  const params = new URLSearchParams(search), revision = params.get('rev') ?? '';
  if (params.get('glbKind') !== GLB_KIND_STREAM || url !== `${GLB_KIND_STREAM}:${revision}`
    || params.get('muRole') !== 'follower') throw new GuestBlobError('The invitation link is incomplete.');
  const { receiveModelStream } = await import('./rv-mu-model-stream-receiver');
  const joinCode = params.get('joinCode') ?? params.get('code') ?? '';
  const bytes = await receiveModelStream({ revision, joinCode,
    server: params.get('server') ?? params.get('relay') ?? params.get('multiuserServer') ?? '',
    name: params.get('name') ?? params.get('multiuserName') ?? 'Guest',
  }, opts);
  if (opts.signal?.aborted || opts.isCurrent?.() === false) { new Uint8Array(bytes).fill(0); throw new GuestBlobError('The model transfer was cancelled.'); }
  guestState = { url, shareId: joinCode, shareKeyId: revision, revision,
    roomKey: opts.roomKey, sessionSecret: b64uEncode(opts.secret) };
  return { bytes, revision };
}

export interface FetchGuestBlobOptions extends MuCryptoOptions {
  roomKey: string;
  /** 32-byte session secret from the fragment `k`. */
  secret: Uint8Array;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** received / total bytes of the container. */
  onProgress?(received: number, total: number): void;
  /** Resume attempts after a broken transfer. */
  maxResumes?: number;
}

/** Thrown for the share card; message is user-facing. */
export class GuestBlobError extends Error {
  constructor(message: string, public readonly status?: number) { super(message); this.name = 'GuestBlobError'; }
}

/** P4 replaces the HTTP blob route. Old invitations fail before any request or write. */
export async function fetchGuestBlob(_params: GuestBlobParams, _opts: FetchGuestBlobOptions): Promise<{ bytes: ArrayBuffer; revision: string }> {
  throw new GuestBlobError('This invitation uses an old model download. Ask the leader for a new invitation link.');
}

/** `…/multiuser/blob/<room>` → `<room>` (the AAD's shareId is the join code). */
export function shareIdFromBlobUrl(url: string): string {
  const match = /\/multiuser\/blob\/([^/?#]+)$/.exec(new URL(url).pathname);
  if (!match) throw new GuestBlobError('The invitation link does not point at a shared model.');
  return decodeURIComponent(match[1]);
}

/**
 * "Reload" after the leader provided a new model: navigate to a guest link built from the new
 * DocRef (new `rev`) with the kept fragment put back. Not a browser reload: the boot
 * scrubbed the fragment, so the address bar alone would lose the keys.
 */
export function buildGuestReloadUrl(currentHref: string, doc: DocRef, state: GuestBlobState): string | null {
  if (doc.kind !== 'connect-blob' || !/^sha256:[0-9a-f]{64}$/i.test(doc.revision)) return null;
  const url = new URL(currentHref);
  url.searchParams.set('glb', `${GLB_KIND_STREAM}:${doc.revision.slice(7).toLowerCase()}`);
  url.searchParams.set('glbKind', GLB_KIND_STREAM);
  url.searchParams.delete('sk');
  url.searchParams.set('rev', doc.revision.slice(7).toLowerCase());
  const fragment = new URLSearchParams();
  fragment.set('rk', state.roomKey);
  fragment.set('k', state.sessionSecret);
  url.hash = fragment.toString();
  return url.href;
}

/** b64url fragment secret → bytes, tolerant of a missing value. */
export function decodeSessionSecret(value: string | null | undefined): Uint8Array | null {
  if (!value) return null;
  try { const bytes = b64uDecode(value); return bytes.length === 32 ? bytes : null; } catch { return null; }
}

/** The invite fields a link needs (structural, so the panel needs no plugin import). */
export interface InviteLinkInput {
  joinCode: string;
  roomKey?: string;
  sessionSecret?: string;
  lan?: { wsUrl: string; viewerUrl: string; shareKeyId: string; revision: string };
}

/**
 * A provided model selects the stream invite and its relay-specific base. Same-machine sessions
 * and embedders without a provided model retain their existing document link.
 */
export function multiuserInviteUrl(currentHref: string, serverUrl: string, invite: InviteLinkInput): string {
  if (invite.lan && invite.roomKey && invite.sessionSecret) {
    return buildGuestInviteUrl({
      viewerUrl: invite.lan.viewerUrl, wsUrl: invite.lan.wsUrl, joinCode: invite.joinCode,
      roomKey: invite.roomKey, sessionSecret: invite.sessionSecret,
      shareKeyId: invite.lan.shareKeyId, revision: invite.lan.revision,
    });
  }
  return buildFollowerUrl(currentHref, {
    serverUrl, joinCode: invite.joinCode, name: 'Guest',
    roomKey: invite.roomKey, sessionSecret: invite.sessionSecret, sameMachine: !serverUrl,
  });
}
