// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2620 P3: multiuser presence - the leader's trust boundary for guest peer_state (Gate P3
// rounds 1-4), the fan-out budgets and throttles, the follower store and the guest sender.
// signals 1/6: presence is no signal and no writer; node-identity 4/13: selections are exact
// addresses, participants are keyed by relay id, never by name.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MuCodecError, decodeInner, encodeInner } from '../src/core/multiuser/rv-mu-codec';
import { MuCryptoError, b64uEncode, openMessage, sealMessage, type MuSealHead } from '../src/core/multiuser/rv-mu-crypto';
import {
  MU_PRESENCE_LIMITS, type MuEnvelope, type PeerState, type PresenceInner, type PresencePose,
} from '../src/core/multiuser/rv-mu-protocol';
import {
  MuPeerStateSender, MuPresenceStore, PEER_STATE_MIN_INTERVAL_MS, PRESENCE_GUEST_PALETTE, assignPresenceColor,
  boundedSelection, presencePose,
} from '../src/core/multiuser/rv-mu-presence';
import { MuPresenceLeader, type PresencePlayer } from '../src/core/multiuser/rv-mu-presence-leader';

const KEY = new Uint8Array(32).fill(7);
const HOST_COLOR = '#1e88ff';
const EPOCH = b64uEncode(new Uint8Array(16).fill(1));
const EPOCH2 = b64uEncode(new Uint8Array(16).fill(2));
const POSE: PresencePose = { pos: [1, 2, 3], dir: [0, 0, 1] };
const utf8 = new TextEncoder();

type HostOut = Exclude<PresenceInner, { type: 'peer_state' }>;
interface Sent { inner: HostOut; target?: string }

function players(n: number): PresencePlayer[] {
  const list: PresencePlayer[] = [{ id: 'host', name: 'Thomas', color: '#2196F3', role: 'host' }];
  for (let i = 1; i < n; i++) list.push({ id: `g${i}`, name: `Guest ${i}`, color: '#2196F3', role: 'follower' });
  return list;
}

function leaderFixture(options: Partial<ConstructorParameters<typeof MuPresenceLeader>[0]> = {}) {
  const sent: Sent[] = [];
  let epoch = EPOCH;
  let now = 0;
  const timers: Array<{ at: number; cb: () => void; done: boolean }> = [];
  const resolvable = new Set(['#a', '#b', '#c']);
  const leader = new MuPresenceLeader({
    key: KEY, hostColor: HOST_COLOR,
    emit: (inner, target) => { sent.push({ inner: structuredClone(inner), ...(target ? { target } : {}) }); },
    currentEpoch: () => epoch,
    resolves: address => resolvable.has(address),
    now: () => now,
    setTimer: (cb, ms) => { const t = { at: now + ms, cb, done: false }; timers.push(t); return t; },
    clearTimer: handle => { (handle as { done: boolean }).done = true; },
    ...options,
  });
  return {
    leader, sent, resolvable,
    setEpoch(value: string) { epoch = value; },
    /** Advance the fake clock, firing due timers in order. */
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter(t => !t.done && t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        now = due.at; due.done = true; due.cb();
      }
      now = end;
    },
    get now() { return now; },
  };
}

async function peer(from: string, seq: number, overrides: Partial<PeerState> = {}, head: Partial<MuSealHead> = {}, epoch = EPOCH): Promise<MuEnvelope & { from: string; fromRole: string }> {
  const inner: PeerState = { v: 2, type: 'peer_state', simTime: 0, selfId: from, pose: POSE, selection: ['#a'], ...overrides };
  const envelope = await sealMessage(KEY, { type: 'peer_state', cls: 'latest', stream: 'peer', epoch, epochNo: 1, seq, ...head }, inner);
  // The relay adds from/fromRole outside the authenticated header.
  return { ...envelope, from, fromRole: 'follower' };
}

async function settle(): Promise<void> { for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0)); }

afterEach(() => { vi.useRealTimers(); });

describe('presence schema and budgets (plan-2620 P3)', () => {
  it('accepts a bounded peer_state and rejects every out-of-range field', () => {
    const ok: PeerState = { v: 2, type: 'peer_state', simTime: 0, selfId: 'g1', pose: POSE, selection: ['#a'] };
    expect(decodeInner(encodeInner(ok))).toEqual(ok);
    const bad: Array<Partial<PeerState> | Record<string, unknown>> = [
      { pose: { pos: [Infinity, 0, 0], dir: [0, 0, 1] } },
      { pose: { pos: [10_001, 0, 0], dir: [0, 0, 1] } },
      { pose: { pos: [0, 0, 0], dir: [0, 0, 2] } },
      { selection: Array.from({ length: 17 }, (_, i) => `#n${i}`) },
      { selection: ['#' + 'x'.repeat(128)] },
      { selection: [''] },
      { selfId: '' },
      { extra: 1 },
    ];
    for (const patch of bad) expect(() => encodeInner({ ...ok, ...patch } as PeerState)).toThrow(MuCodecError);
  });

  it('roster: #rrggbb colour, at most 40 characters of name, known roles', () => {
    const roster = (m: Record<string, unknown>) => ({ v: 2, type: 'presence_roster', simTime: 0, members: [{ id: 'g', name: 'A', color: '#e53935', role: 'follower', ...m }] });
    expect(() => encodeInner(roster({}) as HostOut)).not.toThrow();
    expect(() => encodeInner(roster({ color: 'red' }) as HostOut)).toThrow(MuCodecError);
    expect(() => encodeInner(roster({ name: 'x'.repeat(41) }) as HostOut)).toThrow(MuCodecError);
    expect(() => encodeInner(roster({ role: 'admin' }) as HostOut)).toThrow(MuCodecError);
  });

  it('worst case: 16 participants with maximal selections and names stay inside every budget', () => {
    const f = leaderFixture({ resolves: () => true });
    const list = players(16).map((p, i) => ({ ...p, name: 'Ä'.repeat(40) + i }));
    f.leader.setRoster('host', list);
    // A maximal selection: 16 addresses of exactly 128 characters (the same size for every participant).
    const selection = Array.from({ length: 16 }, (_, k) => ('#host/' + 'n'.repeat(130)).slice(0, 126) + k.toString(16).padStart(2, '0'));
    expect(selection.every(a => a.length === MU_PRESENCE_LIMITS.maxAddressLength)).toBe(true);
    f.leader.sampleHost({ pos: [-9999.1234, 9999.1234, -9999.1234], dir: [0.5774, 0.5774, 0.5774] }, selection);
    // Every participant with the longest pose numbers (relay GUID ids are 36 characters).
    for (const m of f.leader.participants.values()) m.pose = { pos: [-9999.1234, -9999.1234, -9999.1234], dir: [-0.5774, -0.5774, -0.5774] };
    f.leader.onEpoch();
    f.leader.tick();
    const pose = f.sent.find(s => s.inner.type === 'presence_pose')!.inner as Extract<HostOut, { type: 'presence_pose' }>;
    expect(pose.poses).toHaveLength(16);
    const guid = 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx';
    expect(utf8.encode(encodeInner({ ...pose, poses: pose.poses.map(p => ({ ...p, id: guid })) })).length).toBeLessThanOrEqual(4096 - 16);
    f.leader.initTarget('g1');
    expect(f.sent.length).toBeGreaterThan(0);
    for (const s of f.sent) expect(utf8.encode(encodeInner(s.inner)).length).toBeLessThanOrEqual(MU_PRESENCE_LIMITS.maxCiphertextBytes - 16);
    expect(f.leader.dropped['oversized-out']).toBe(0);
    // A maximal guest peer_state stays below the 3 KiB plaintext budget.
    const maxPeer: PeerState = { v: 2, type: 'peer_state', simTime: 0, selfId: 'x'.repeat(64),
      pose: { pos: [-9999.1234, -9999.1234, -9999.1234], dir: [-0.5774, -0.5774, -0.5774] },
      selection: Array.from({ length: 16 }, (_, k) => ('#' + 'n'.repeat(127)).slice(0, 126) + k.toString(16)) };
    expect(utf8.encode(encodeInner(maxPeer)).length).toBeLessThanOrEqual(MU_PRESENCE_LIMITS.maxPeerPlaintextBytes);
  });

  it('a manipulated type, seq or target fails authentication', async () => {
    const env = await peer('g1', 1);
    const plain = { ...env } as MuEnvelope;
    await expect(openMessage(KEY, plain)).resolves.toMatchObject({ type: 'peer_state', selfId: 'g1' });
    await expect(openMessage(KEY, { ...plain, seq: 2 })).rejects.toThrow(MuCryptoError);
    await expect(openMessage(KEY, { ...plain, target: 'host' })).rejects.toThrow(MuCryptoError);
    await expect(openMessage(KEY, { ...plain, type: 'presence_pose', stream: 'presence' })).rejects.toThrow(MuCryptoError);
  });
});

describe('leader trust boundary for peer_state', () => {
  it('takes pose and exactly resolvable selection, never name or colour from the guest', async () => {
    const f = leaderFixture();
    f.leader.setRoster('host', players(2));
    f.leader.ingest(await peer('g1', 1, { selection: ['#a', 'Cell/Guessed', '#b'] }));
    await settle();
    const g1 = f.leader.participants.get('g1')!;
    expect(g1.selection).toEqual(['#a', '#b']); // unresolvable dropped silently
    expect(g1.pose).toEqual(POSE);
    expect(g1.name).toBe('Guest 1');
    expect(f.sent.some(s => s.inner.type === 'presence_selection' && s.inner.id === 'g1' && s.inner.rev === 1)).toBe(true);
  });

  it('drops a foreign selfId, non-members, the host, replays and stale epochs - and counts them', async () => {
    const f = leaderFixture();
    f.leader.setRoster('host', players(3));
    f.leader.ingest(await peer('g1', 5, { selfId: 'g2' })); // pretends to be someone else
    await settle();
    expect(f.leader.dropped['self-mismatch']).toBe(1);
    // seq 5 was not consumed by the rejected message: the genuine one is accepted.
    f.leader.ingest(await peer('g1', 5));
    await settle();
    expect(f.leader.participants.get('g1')!.lastSeq).toBe(5);
    f.leader.ingest(await peer('g1', 5)); // replay
    f.leader.ingest(await peer('g1', 4)); // older
    await settle();
    expect(f.leader.dropped.replay).toBe(2);
    f.leader.ingest(await peer('stranger', 1));
    f.leader.ingest(await peer('host', 1));
    expect(f.leader.dropped['not-member']).toBe(2);
    f.leader.ingest(await peer('g2', 1, {}, {}, EPOCH2));
    await settle();
    expect(f.leader.dropped['stale-epoch']).toBe(1);
    const tampered = await peer('g2', 2);
    f.leader.ingest({ ...tampered, seq: 3 });
    await settle();
    expect(f.leader.dropped['auth-failed']).toBe(1);
    expect(f.leader.participants.get('g2')!.lastSeq).toBe(-1);
  });

  it('drops an oversized ciphertext before decrypting', async () => {
    const open = vi.fn(openMessage);
    const f = leaderFixture({ open });
    f.leader.setRoster('host', players(2));
    const env = await peer('g1', 1);
    f.leader.ingest({ ...env, ct: b64uEncode(new Uint8Array(MU_PRESENCE_LIMITS.maxPeerPlaintextBytes + 17)) });
    expect(f.leader.dropped['too-large']).toBe(1);
    expect(open).not.toHaveBeenCalled();
  });

  it('epoch change and leave discard pending decryptions and the member counters', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const f = leaderFixture({ open: async (...args) => { await gate; return openMessage(...args); } });
    f.leader.setRoster('host', players(3));
    f.leader.ingest(await peer('g1', 7));
    f.leader.ingest(await peer('g2', 7));
    f.leader.leave('g2');
    f.leader.onEpoch(); // host reset
    f.setEpoch(EPOCH2);
    release(); await settle();
    expect(f.leader.dropped.stale).toBe(2);
    expect(f.leader.participants.has('g2')).toBe(false);
    // A new epoch: the guest restarts its sequence at 1 and is accepted.
    f.leader.ingest(await peer('g1', 1, {}, {}, EPOCH2));
    await settle();
    expect(f.leader.participants.get('g1')!.lastSeq).toBe(1);
  });

  it('slow decryption with 16 participants keeps one pending slot each and two decryptions in flight', async () => {
    const waiting: Array<() => void> = [];
    const f = leaderFixture({ open: async (...args) => { await new Promise<void>(r => waiting.push(r)); return openMessage(...args); } });
    f.leader.setRoster('host', players(16));
    const flood: Array<Promise<void>> = [];
    for (let round = 1; round <= 20; round++) {
      for (let g = 1; g < 16; g++) flood.push(peer(`g${g}`, round).then(env => f.leader.ingest(env)));
    }
    await Promise.all(flood);
    expect(f.leader.active).toBe(2);
    expect(waiting.length).toBe(2);
    const pending = [...f.leader.participants.values()].filter(m => m.pending).length;
    expect(pending).toBeLessThanOrEqual(15);
    expect(f.leader.dropped.replaced).toBeGreaterThan(200); // latest-wins before decryption
    for (let i = 0; i < 40 && waiting.length; i++) { waiting.splice(0).forEach(r => r()); await settle(); }
    expect(f.leader.peakActive).toBeLessThanOrEqual(2);
    expect(f.leader.active).toBe(0);
  });
});

describe('leader fan-out', () => {
  it('colours: host blue, guests unique from the palette, a free wish is honoured', () => {
    const f = leaderFixture();
    f.leader.setRoster('host', [
      { id: 'host', name: 'H', color: '#2196F3', role: 'host' },
      { id: 'a', name: 'A', color: '#2196F3', role: 'follower' }, // blue wish: reserved for the host
      { id: 'b', name: 'B', color: '#00ff00', role: 'follower' }, // free wish
      { id: 'c', name: 'C', color: '#00ff01', role: 'follower' }, // too close to b
      { id: 'd', name: 'D', color: 'nonsense', role: 'follower' },
    ]);
    const colors = Object.fromEntries([...f.leader.participants.values()].map(m => [m.id, m.color]));
    expect(colors.host).toBe(HOST_COLOR);
    expect(colors.a).toBe(PRESENCE_GUEST_PALETTE[0]);
    expect(colors.b).toBe('#00ff00');
    expect(new Set(Object.values(colors)).size).toBe(5);
    expect(assignPresenceColor('#1e88ff', [], HOST_COLOR)).toBe(PRESENCE_GUEST_PALETTE[0]);
    // Roster changes are announced; known members keep their colour.
    const before = colors.c;
    f.sent.length = 0;
    f.leader.setRoster('host', [{ id: 'host', name: 'H', role: 'host' }, { id: 'c', name: 'C', color: '#00ff01', role: 'follower' }]);
    expect(f.leader.participants.get('c')!.color).toBe(before);
    expect(f.sent.map(s => s.inner.type)).toEqual(['presence_roster']);
  });

  it('selection: at most 5/s per participant, the final state at most 200 ms after the last change', () => {
    const f = leaderFixture({ resolves: () => true });
    f.leader.setRoster('host', players(1));
    f.sent.length = 0;
    for (let t = 0; t <= 1000; t += 10) { f.leader.sampleHost(POSE, [`#n${t}`]); f.advance(10); }
    const selections = () => f.sent.filter(s => s.inner.type === 'presence_selection') as Array<{ inner: Extract<HostOut, { type: 'presence_selection' }> }>;
    expect(selections().length).toBeLessThanOrEqual(6); // t = 0, 200, 400, 600, 800, 1000
    f.advance(200);
    const last = selections().at(-1)!.inner;
    expect(last.selection).toEqual(['#n1000']);
    expect(last.rev).toBe(101);
    // Each message is complete (no delta) and revisions only grow.
    const revs = selections().map(s => s.inner.rev);
    expect(revs).toEqual([...revs].sort((a, b) => a - b));
  });

  it('poses: one presence_pose per tick only when something moved', () => {
    const f = leaderFixture();
    f.leader.setRoster('host', players(1));
    f.sent.length = 0;
    f.leader.sampleHost(POSE, []);
    f.leader.tick(); f.leader.tick();
    f.leader.sampleHost({ pos: [1.001, 2, 3], dir: [0, 0, 1] }, []); // below 5 mm
    f.leader.tick();
    expect(f.sent.filter(s => s.inner.type === 'presence_pose')).toHaveLength(1);
  });

  it('late join gets roster, every current selection and the poses, targeted', async () => {
    const f = leaderFixture();
    f.leader.setRoster('host', players(3));
    f.leader.sampleHost(POSE, ['#c']);
    f.leader.ingest(await peer('g1', 1, { selection: ['#a'] }));
    await settle();
    f.sent.length = 0;
    f.leader.initTarget('g2');
    expect(f.sent.every(s => s.target === 'g2')).toBe(true);
    const store = new MuPresenceStore();
    for (const s of f.sent) store.apply({ epoch: EPOCH }, s.inner);
    expect(store.participants.get('host')!.selection).toEqual(['#c']);
    expect(store.participants.get('g1')!.selection).toEqual(['#a']);
    expect(store.participants.get('g1')!.pose).toEqual(POSE);
  });

  it('backlog: displaced poses are harmless, no selection is lost', async () => {
    const f = leaderFixture({ resolves: () => true });
    f.leader.setRoster('host', players(1));
    const store = new MuPresenceStore();
    // Relay model: reliable messages queue, the presence stream keeps only its newest message.
    const queue: Sent[] = [];
    const flush = () => { for (const s of f.sent.splice(0)) {
      if (s.inner.type === 'presence_pose') { const i = queue.findIndex(q => q.inner.type === 'presence_pose'); if (i >= 0) queue.splice(i, 1); }
      queue.push(s);
    } };
    for (let i = 0; i < 30; i++) {
      f.leader.sampleHost({ pos: [i, 0, 0], dir: [1, 0, 0] }, [`#s${i}`]);
      f.leader.tick(); f.advance(70); flush();
    }
    f.advance(300); flush();
    for (const s of queue) store.apply({ epoch: EPOCH }, s.inner);
    expect(store.participants.get('host')!.selection).toEqual(['#s29']);
    expect(store.participants.get('host')!.pose!.pos).toEqual([29, 0, 0]);
    expect(queue.filter(s => s.inner.type === 'presence_pose')).toHaveLength(1);
  });

  it('a new epoch re-sends roster and selections to everyone', () => {
    const f = leaderFixture();
    f.leader.setRoster('host', players(2));
    f.leader.sampleHost(POSE, ['#a']);
    f.sent.length = 0;
    f.leader.onEpoch();
    f.leader.tick();
    expect(f.sent.map(s => s.inner.type)).toEqual(['presence_roster', 'presence_selection', 'presence_pose']);
    expect(f.sent.every(s => s.target === undefined)).toBe(true);
  });
});

describe('follower presence store', () => {
  it('applies a selection only with a growing rev and starts empty in a new epoch', () => {
    const store = new MuPresenceStore();
    store.apply({ epoch: EPOCH }, { v: 2, type: 'presence_roster', simTime: 0, members: [{ id: 'h', name: 'H', color: '#1e88ff', role: 'host' }] });
    store.apply({ epoch: EPOCH }, { v: 2, type: 'presence_selection', simTime: 0, id: 'h', rev: 2, selection: ['#a'] });
    expect(store.apply({ epoch: EPOCH }, { v: 2, type: 'presence_selection', simTime: 0, id: 'h', rev: 1, selection: ['#old'] })).toBe(false);
    expect(store.participants.get('h')!.selection).toEqual(['#a']);
    // Unknown ids (not in the roster) are ignored; leave = missing from the next roster.
    expect(store.apply({ epoch: EPOCH }, { v: 2, type: 'presence_selection', simTime: 0, id: 'x', rev: 5, selection: ['#a'] })).toBe(false);
    store.apply({ epoch: EPOCH }, { v: 2, type: 'presence_roster', simTime: 0, members: [] });
    expect(store.participants.size).toBe(0);
    store.apply({ epoch: EPOCH }, { v: 2, type: 'presence_roster', simTime: 0, members: [{ id: 'h', name: 'H', color: '#1e88ff', role: 'host' }] });
    store.apply({ epoch: EPOCH2 }, { v: 2, type: 'presence_selection', simTime: 0, id: 'h', rev: 1, selection: ['#b'] });
    expect(store.participants.size).toBe(0);
  });
});

describe('guest peer_state sender', () => {
  function senderFixture() {
    const out: string[] = [];
    let now = 1000;
    const sender = new MuPeerStateSender({ key: KEY, send: json => out.push(json), now: () => now });
    return { sender, out, tick(ms: number) { now += ms; } };
  }
  const epoch = { epoch: EPOCH, epochNo: 1 };

  it('waits for selfId and a host epoch, then sends complete, encrypted state only', async () => {
    const f = senderFixture();
    expect(f.sender.update({ selfId: undefined, epoch, pose: POSE, selection: [] })).toBe(false);
    expect(f.sender.update({ selfId: 'g1', epoch: undefined, pose: POSE, selection: [] })).toBe(false);
    expect(f.sender.update({ selfId: 'g1', epoch, pose: POSE, selection: ['#a'] })).toBe(true);
    await f.sender.settled();
    const env = JSON.parse(f.out[0]) as MuEnvelope;
    expect(env).toMatchObject({ type: 'peer_state', cls: 'latest', stream: 'peer', epoch: EPOCH, seq: 1 });
    expect(env.target).toBeUndefined();
    expect(f.out[0]).not.toContain('#a'); // ciphertext only
    expect(await openMessage(KEY, env)).toMatchObject({ selfId: 'g1', pose: POSE, selection: ['#a'] });
  });

  it('≤ 15/s with ≥ 67 ms spacing, nothing without change, and the final state is never lost', async () => {
    const f = senderFixture();
    let sends = 0;
    for (let i = 0; i < 100; i++) {
      if (f.sender.update({ selfId: 'g1', epoch, pose: { pos: [i * 0.01, 0, 0], dir: [0, 0, 1] }, selection: [] })) sends++;
      f.tick(10);
    }
    expect(sends).toBeLessThanOrEqual(Math.ceil(1000 / PEER_STATE_MIN_INTERVAL_MS));
    f.tick(PEER_STATE_MIN_INTERVAL_MS);
    expect(f.sender.update({ selfId: 'g1', epoch, pose: { pos: [0.99, 0, 0], dir: [0, 0, 1] }, selection: [] })).toBe(true);
    f.tick(PEER_STATE_MIN_INTERVAL_MS);
    expect(f.sender.update({ selfId: 'g1', epoch, pose: { pos: [0.99, 0, 0], dir: [0, 0, 1] }, selection: [] })).toBe(false);
    await f.sender.settled();
    const last = await openMessage(KEY, JSON.parse(f.out.at(-1)!) as MuEnvelope);
    expect((last as PeerState).pose?.pos).toEqual([0.99, 0, 0]);
  });

  it('restarts its sequence in a new host epoch', async () => {
    const f = senderFixture();
    f.sender.update({ selfId: 'g1', epoch, pose: POSE, selection: [] });
    f.tick(100); f.sender.update({ selfId: 'g1', epoch, pose: POSE, selection: ['#a'] });
    f.tick(100); f.sender.update({ selfId: 'g1', epoch: { epoch: EPOCH2, epochNo: 2 }, pose: POSE, selection: ['#a'] });
    await f.sender.settled();
    expect(f.out.map(o => [JSON.parse(o).epochNo, JSON.parse(o).seq])).toEqual([[1, 1], [1, 2], [2, 1]]);
  });

  it('own selection is bounded before sending; camera poses are normalised', () => {
    expect(boundedSelection([...Array.from({ length: 20 }, (_, i) => `#n${i}`), undefined, '#n1'])).toHaveLength(16);
    expect(boundedSelection(['#' + 'x'.repeat(200), '#ok'])).toEqual(['#ok']);
    expect(presencePose([0, 0, 0], [0, 0, 10])).toEqual({ pos: [0, 0, 0], dir: [0, 0, 1] });
    expect(presencePose([0, 0, 0], [0, 0, 0])).toBeUndefined();
  });

  it('no plaintext avatar_update or cursor_ray anywhere in the P3 client', () => {
    for (const file of ['rv-mu-presence.ts', 'rv-mu-presence-leader.ts', 'rv-mu-presence-view.ts']) {
      const source = readFileSync(resolve(__dirname, '../src/core/multiuser', file), 'utf8');
      expect(source).not.toMatch(/['"](avatar_update|cursor_ray)['"]/);
    }
    const plugin = readFileSync(resolve(__dirname, '../src/plugins/multiuser-plugin.ts'), 'utf8');
    expect(plugin).not.toMatch(/['"](avatar_update|cursor_ray)['"]/);
  });
});
