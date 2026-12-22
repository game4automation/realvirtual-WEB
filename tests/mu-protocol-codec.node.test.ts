// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// plan-2383 Phase 2 - 9.1 (codec roundtrip, rounding, geometry ban) and 9.6 (no geometry on the wire).
import { describe, expect, it } from 'vitest';
import {
  AddressTable, decodeInner, encodeInner, MuAddressBook, MuCodecError, relayVisibleHeader, roundDrive, roundPos, roundQuat,
} from '../src/core/multiuser/rv-mu-codec';
import { MU_TYPE_CLASS, MU_TYPE_STREAM } from '../src/core/multiuser/rv-mu-protocol';
import type { MuInner } from '../src/core/multiuser/rv-mu-protocol';

const doc = { kind: 'url', projectId: 'p', documentId: 'd', revision: 'r1', url: 'https://x/y.glb' } as const;
const run = { running: true, paused: false, speed: 1, resetCount: 0 };
const sample: MuInner[] = [
  {
    v: 2, simTime: 1.5, type: 'state_snapshot', kf: 3, doc, run,
    signals: [{ name: 'Start', value: true }, { name: 'Speed', value: 12.5 }, { name: 'Text', value: 'h\u00e9llo' }],
    drives: [{ a: '#aa', p: 12.3456, s: 1 }],
    mus: [{ k: 1, src: '#src', pos: [1, 2, 3], rot: [0, 0, 0, 1] }],
    preplaced: [{ a: '#mu', present: true, pos: [0, 0, 0], rot: [0, 0, 0, 1] }, { a: '#mu2', present: false }],
    camera: { position: [1, 2, 3], target: [0, 0, 0], projection: 'persp' }, selection: ['#a'],
  },
  {
    v: 2, simTime: 2, type: 'mu_lifecycle', baseKf: 3,
    spawned: [{ k: 2, src: '#src', pos: [0, 0, 0], rot: [0, 0, 0, 1] }], removed: [1],
    preplacedRemoved: ['#mu'], preplacedRestored: ['#mu2'],
  },
  { v: 2, simTime: 2, type: 'signal_delta', signals: [{ name: 'A', value: false }] },
  { v: 2, simTime: 2, type: 'sim_state', run },
  { v: 2, simTime: 2, type: 'drive_sync', baseKf: 3, drives: [{ a: '#aa', p: 1, s: 0 }] },
  {
    v: 2, simTime: 2, type: 'mu_sync', baseKf: 3,
    mus: [{ k: 1, src: '#src', pos: [1, 1, 1], rot: [0, 0, 0, 1], parent: '#a' }],
    preplaced: [{ a: '#mu', pos: [1, 1, 1], rot: [0, 0, 0, 1] }],
  },
  {
    v: 2, simTime: 2, type: 'view_sync', baseKf: 3,
    camera: { position: [1, 2, 3], target: [0, 0, 0], projection: 'ortho' }, selection: ['#a'],
  },
  { v: 2, simTime: 2, type: 'addr_add', baseKf: 3, add: [{ i: 5, a: '#new' }] },
];

type Snap = Extract<MuInner, { type: 'state_snapshot' }>;

/** Sender book that already sent the keyframe `sample[0]`, plus the matching receiver book. */
function syncedBooks(): { tx: MuAddressBook; rx: MuAddressBook } {
  const tx = new MuAddressBook();
  const wire = encodeInner(sample[0], tx, { keyframe: true });
  const rx = new MuAddressBook();
  rx.adoptSnapshot(decodeInner(wire) as Snap);
  return { tx, rx };
}

describe('mu codec', () => {
  it('roundtrips every v2 inner type incl. text signals', () => {
    const { tx, rx } = syncedBooks();
    for (const m of sample.slice(1)) {
      if (m.type === 'addr_add') continue;
      const back = decodeInner(encodeInner(m, tx), rx);
      expect(back).toEqual(JSON.parse(JSON.stringify(m)));
    }
    const snap = decodeInner(encodeInner(sample[0])) as Extract<MuInner, { type: 'state_snapshot' }>;
    expect(snap.signals[2].value).toBe('héllo');
    expect(snap.drives[0].p).toBe(12.346);
  });

  it('rounds position 0.1 mm, quaternion 1e-4, drive 1e-3', () => {
    expect(roundPos(1.23456789)).toBe(1.2346);
    expect(roundQuat(0.70710678)).toBe(0.7071);
    expect(roundDrive(1.23456)).toBe(1.235);
    expect(Object.is(roundPos(-0.00001), 0)).toBe(true);
  });

  it('rejects wrong version, type, unknown field and non-finite values', () => {
    expect(() => decodeInner('{"v":1,"type":"sim_state"}')).toThrow(MuCodecError);
    expect(() => decodeInner('{"v":2,"simTime":0,"type":"signal_write"}')).toThrow(MuCodecError);
    expect(() => decodeInner('{"v":2,"simTime":0,"type":"signal_delta","signals":[],"x":1}')).toThrow(MuCodecError);
    expect(() => decodeInner('{"v":2,"simTime":0,"type":"addr_add","baseKf":1,"add":[{"i":0}]}')).toThrow(MuCodecError);
    expect(() => decodeInner('not json')).toThrow(MuCodecError);
    expect(() => encodeInner({ v: 2, simTime: NaN, type: 'sim_state', run } as MuInner)).toThrow(MuCodecError);
  });

  it('every type has a delivery class; latest types have a stream', () => {
    for (const m of sample) expect(MU_TYPE_CLASS[m.type]).toBeDefined();
    for (const t of ['drive_sync', 'mu_sync', 'view_sync'] as const) {
      expect(MU_TYPE_CLASS[t]).toBe('latest');
      expect(MU_TYPE_STREAM[t]).toBeDefined();
    }
  });

  it('relay-visible header carries no address, signal name or value', () => {
    const head = relayVisibleHeader({ type: 'signal_delta', cls: 'reliable', epoch: 'e', epochNo: 1, seq: 2, iv: 'x', ct: 'y' });
    expect(Object.keys(head).sort()).toEqual(['cls', 'epoch', 'epochNo', 'seq', 'type']);
  });

  it('address table interns stably', () => {
    const t = new AddressTable();
    expect(t.intern('#a')).toBe(t.intern('#a'));
    expect(t.getAddress(t.intern('#b'))).toBe('#b');
  });
});

describe('mu no geometry (9.6)', () => {
  const base = (extra: unknown): MuInner =>
    ({ v: 2, simTime: 0, type: 'signal_delta', signals: [], extra }) as unknown as MuInner;

  it('encoder refuses buffers, typed arrays and mesh-like objects at any depth', () => {
    const bad: unknown[] = [new ArrayBuffer(8), new Float32Array(3), new Uint8Array(1), { geometry: {} },
      { vertices: [] }, { isMesh: true }, { isObject3D: true }, { nested: { deep: new Uint8Array(2) } }];
    for (const b of bad) expect(() => encodeInner(base(b))).toThrow(MuCodecError);
    expect(() => encodeInner(base(new Float32Array(1)))).toThrowError(/forbidden/);
  });

  it('no encoded sample contains geometry markers', () => {
    const { tx } = syncedBooks();
    for (const m of sample) expect(m.type === 'state_snapshot' ? encodeInner(m) : encodeInner(m, tx)).not.toMatch(/geometry|vertices|isMesh/);
  });
});

describe('mu short addresses', () => {
  const resync = { code: 'resync-required' };

  it('keyframe carries the table; deltas carry indices only', () => {
    const tx = new MuAddressBook();
    const kf = JSON.parse(encodeInner(sample[0], tx, { keyframe: true }));
    expect(kf.addr).toEqual(expect.arrayContaining(['#aa', '#src', '#mu', '#mu2', '#a']));
    const delta = encodeInner(sample[4], tx);
    expect(delta).not.toContain('#aa');
    expect(JSON.parse(delta).drives[0]).toHaveProperty('i');
  });

  it('late join: a targeted snapshot carries the table and the following deltas decode', () => {
    const tx = new MuAddressBook();
    encodeInner(sample[0], tx, { keyframe: true });
    // The newcomer never saw the broadcast keyframe: the targeted snapshot reuses the current table + baseKf.
    const targeted = { ...(sample[0] as object), baseKf: 3 } as MuInner;
    const late = new MuAddressBook();
    late.adoptSnapshot(decodeInner(encodeInner(targeted, tx)) as Snap);
    expect(decodeInner(encodeInner(sample[4], tx), late)).toEqual(sample[4]);
    expect(tx.table.size).toBe(late.table.size); // existing followers' table is untouched
  });

  it('unknown baseKf, missing table or unknown index -> resync-required', () => {
    const { tx, rx } = syncedBooks();
    const wire = encodeInner(sample[4], tx);
    expect(() => decodeInner(wire)).toThrowError(MuCodecError);
    expect(() => decodeInner(wire, new MuAddressBook())).toThrowError(expect.objectContaining(resync));
    const other = new MuAddressBook();
    other.adoptSnapshot(decodeInner(encodeInner({ ...(sample[0] as object), kf: 9 } as MuInner, new MuAddressBook(), { keyframe: true })) as Snap);
    expect(() => decodeInner(wire, other)).toThrowError(expect.objectContaining(resync));
    const bad = wire.replace(/"i":\d+/, '"i":999');
    expect(() => decodeInner(bad, rx)).toThrowError(expect.objectContaining(resync));
    // the sender refuses a delta against a stale baseKf
    expect(() => encodeInner({ ...(sample[4] as object), baseKf: 2 } as MuInner, tx)).toThrowError(expect.objectContaining(resync));
  });

  it('new object between keyframes: addr_add extends the table in order, valid until the next keyframe', () => {
    const { tx, rx } = syncedBooks();
    const grip = {
      v: 2, simTime: 3, type: 'mu_sync', baseKf: 3,
      mus: [{ k: 1, src: '#src', pos: [0, 0, 0], rot: [0, 0, 0, 1], parent: '#grip' }],
    } as MuInner;
    // Publisher contract: intern first, send the pending addr_add, only then the delta that uses it.
    tx.internForEncode('#grip');
    expect(tx.hasPending).toBe(true);
    expect(() => encodeInner(grip, tx)).toThrowError(expect.objectContaining(resync)); // encoder refuses to run ahead
    const add = { v: 2, simTime: 3, type: 'addr_add', baseKf: 3, add: tx.takePendingAdds() } as MuInner;
    const wire = encodeInner(grip, tx);
    expect(() => decodeInner(wire, rx)).toThrowError(expect.objectContaining(resync)); // before the add arrives
    rx.applyAddrAdd(decodeInner(encodeInner(add, tx), rx) as never);
    expect(decodeInner(wire, rx)).toEqual(grip);
    const next = JSON.parse(encodeInner({ ...(sample[0] as object), kf: 4 } as MuInner, tx, { keyframe: true }));
    expect(next.addr).toEqual(expect.any(Array));
    // wrong baseKf / non-contiguous index
    const rx2 = syncedBooks().rx;
    expect(() => rx2.applyAddrAdd({ v: 2, simTime: 0, type: 'addr_add', baseKf: 3, add: [{ i: 99, a: '#x' }] })).toThrowError(expect.objectContaining(resync));
    expect(() => rx2.applyAddrAdd({ v: 2, simTime: 0, type: 'addr_add', baseKf: 4, add: [{ i: rx2.table.size, a: '#x' }] })).toThrowError(expect.objectContaining(resync));
  });

  it('size: full addresses vs indices for a Laser-Welding-sized frame (59 drives, 24+45 MUs)', () => {
    const uuid = (n: number) => `${(0x10000000 + n).toString(16)}-7b4d-5e8a-9c0d-1a2b3c4d5e6f`;
    const addr = (n: number, kind: string) => `Layout_${1 + (n % 3)}#${uuid(n)}/${kind}_${n}#${uuid(n + 500)}`;
    const driveAddr = Array.from({ length: 59 }, (_, i) => addr(i, 'Drive'));
    const preAddr = Array.from({ length: 45 }, (_, i) => addr(i, 'Part'));
    const srcAddr = ['Source_A', 'Source_B'].map((n, i) => addr(i, n));
    const p3 = (x: number, y: number): [number, number, number] => [x, y, 0.25];
    const rot: [number, number, number, number] = [0, 0, 0, 1];
    const snap = {
      v: 2, simTime: 12.3456, type: 'state_snapshot', kf: 1, doc, run, signals: [],
      drives: driveAddr.map((a, i) => ({ a, p: i * 1.2345, s: 100 })),
      mus: Array.from({ length: 24 }, (_, k) => ({ k, src: srcAddr[k % 2], pos: p3(k * 0.1234, 0.5), rot })),
      preplaced: preAddr.map(a => ({ a, present: true, pos: p3(1.2345, 0.5), rot })),
    } as MuInner;
    const tx = new MuAddressBook();
    const keyframe = encodeInner(snap, tx, { keyframe: true });
    const driveSync: MuInner = { v: 2, simTime: 12.3456, type: 'drive_sync', baseKf: 1, drives: driveAddr.map((a, i) => ({ a, p: i * 1.2345 + 0.01, s: 100 })) };
    const muSync: MuInner = {
      v: 2, simTime: 12.3456, type: 'mu_sync', baseKf: 1,
      mus: Array.from({ length: 24 }, (_, k) => ({ k, src: srcAddr[k % 2], pos: p3(k * 0.1234 + 0.01, 0.5), rot })),
      preplaced: preAddr.map(a => ({ a, pos: p3(1.2345, 0.6), rot })),
    };
    const full = (m: MuInner) => JSON.stringify(m).length; // full address in every frame
    const short = (m: MuInner) => encodeInner(m, tx).length; // index into the keyframe table
    const report = {
      keyframeBytes: keyframe.length,
      driveSync: { full: full(driveSync), indices: short(driveSync) },
      muSync: { full: full(muSync), indices: short(muSync) },
    };
    console.log('MU-SIZE-REPORT ' + JSON.stringify(report));
    expect(short(driveSync)).toBeLessThan(full(driveSync) / 3);
    expect(short(muSync)).toBeLessThan(full(muSync) / 2.5);
    const rx = new MuAddressBook();
    rx.adoptSnapshot(decodeInner(keyframe) as Snap);
    const back = decodeInner(encodeInner(driveSync, tx), rx) as Extract<MuInner, { type: 'drive_sync' }>;
    expect(back.drives.map(d => d.a)).toEqual(driveAddr);
  });
});
