// SPDX-License-Identifier: AGPL-3.0-only
// Spawn-path wiring is covered by source-hide-visuals.test.tsx using its baked fixture.
import { describe, expect, it } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import { SourceRandomPlacement } from '../src/core/engine/rv-source-random';
import { Object3D } from 'three';
import { makeStream } from '../src/core/engine/rv-prng';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { stableNodeOrderKey } from '../src/core/engine/rv-decode-identity';

const config = { RandomLateral: true, RandomRotation: true, RotationRange: 75, RandomSeed: 42 };
function sequence(seed = 42, path = 'Cell/Source') {
  const helper = new SourceRandomPlacement();
  return Array.from({ length: 20 }, () => {
    const p = new Vector3(), q = new Quaternion();
    helper.apply(p, q, { ...config, RandomSeed: seed }, 0.3, () => path);
    return [...p.toArray(), ...q.toArray()];
  });
}

describe('source random placement', () => {
  it('reproduces seeds and derives zero seeds from node paths', () => {
    expect(sequence()).toEqual(sequence());
    expect(sequence(43)).not.toEqual(sequence());
    expect(sequence(0)).toEqual(sequence(0));
    expect(sequence(0, 'Cell/Other')).not.toEqual(sequence(0));
  });
  it('stays within metre and degree ranges over 2000 spawns', () => {
    const helper = new SourceRandomPlacement();
    for (let i = 0; i < 2000; i++) {
      const p = new Vector3(), q = new Quaternion();
      helper.apply(p, q, config, 300 * 0.001, () => 'Source');
      expect(Math.abs(p.x)).toBeLessThanOrEqual(0.3);
      expect(p.y).toBe(0); expect(p.z).toBe(0);
      expect(Math.abs(2 * Math.atan2(q.y, q.w) * 180 / Math.PI)).toBeLessThanOrEqual(75);
    }
  });
  it('preserves every pose component exactly and consumes nothing while disabled', () => {
    let draws = 0, builds = 0;
    const helper = new SourceRandomPlacement((master, path, seed) => {
      builds++;
      const stream = makeStream(master, path, seed);
      return { ...stream, uniform: () => { draws++; return stream.uniform(); } };
    });
    const p = new Vector3(1, -0, 3), q = new Quaternion(0.1, 0.2, 0.3, 0.4);
    const before = [...p.toArray(), ...q.toArray()];
    helper.apply(p, q, { ...config, RandomLateral: false, RandomRotation: false }, 0.3, () => 'Source');
    [...p.toArray(), ...q.toArray()].forEach((v, i) => expect(v).toBe(before[i]));
    expect(builds).toBe(0); expect(draws).toBe(0);
    helper.apply(p, q, config, 0.3, () => 'Source');
    expect(draws).toBe(2);
  });
  it.each(['RandomLateral', 'RandomRotation'] as const)('disabled %s consumes no draw before the other switch', disabled => {
    const helper = new SourceRandomPlacement(), rng = makeStream(0, 'Source', 42);
    for (let i = 0; i < 20; i++) {
      const p = new Vector3(), q = new Quaternion(), sample = rng.uniform() * 2 - 1;
      helper.apply(p, q, { ...config, [disabled]: false }, 0.3, () => 'Source');
      if (disabled === 'RandomRotation') expect(p.x).toBe(sample * 0.3);
      else expect(q.y).toBeCloseTo(Math.sin(sample * 75 * Math.PI / 360), 14);
    }
  });
  it('draws lateral before rotation and rebuilds on seed changes', () => {
    const helper = new SourceRandomPlacement();
    for (const seed of [42, 43, 42]) {
      const p = new Vector3(), q = new Quaternion(), rng = makeStream(0, 'Source', seed);
      helper.apply(p, q, { ...config, RandomSeed: seed }, 0.3, () => 'Source');
      expect(p.x).toBe((rng.uniform() * 2 - 1) * 0.3);
      expect(q.y).toBeCloseTo(Math.sin((rng.uniform() * 2 - 1) * 75 * Math.PI / 360), 14);
    }
  });
  it('uses the source local X and rotates about its local Y', () => {
    const helper = new SourceRandomPlacement();
    const original = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2);
    const p = new Vector3(), q = original.clone(), rng = makeStream(0, 'Source', 42);
    helper.apply(p, q, config, 0.3, () => 'Source');
    const offset = (rng.uniform() * 2 - 1) * 0.3;
    expect(p.distanceTo(new Vector3(offset, 0, 0).applyQuaternion(original))).toBeLessThan(1e-14);
    const expected = original.clone().multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (rng.uniform() * 2 - 1) * 75 * Math.PI / 180));
    expect(q.toArray()).toEqual(expected.toArray());
  });
  it('restarts the whole sequence after reset()', () => {
    const helper = new SourceRandomPlacement();
    const run = () => Array.from({ length: 12 }, () => {
      const p = new Vector3(), q = new Quaternion();
      helper.apply(p, q, config, 0.3, () => 'Source');
      return [...p.toArray(), ...q.toArray()];
    });
    const first = run();
    expect(run()).not.toEqual(first);
    helper.reset();
    expect(run()).toEqual(first);
  });
  it('offsets a source rotated 90 degrees about Y along world Z', () => {
    const p = new Vector3(), q = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2);
    new SourceRandomPlacement().apply(p, q, { ...config, RandomRotation: false }, 0.3, () => 'Source');
    expect(Math.abs(p.z)).toBeGreaterThan(1e-3);
    expect(Math.abs(p.x)).toBeLessThan(1e-12);
    expect(p.y).toBe(0);
  });
  it('matches independent golden numbers for seed 7 (lateral range 0.5 m, rotation range 90 deg)', () => {
    const helper = new SourceRandomPlacement();
    const golden = [[-0.4882952468469739, -78.84751363657415], [0.47690763277933, 35.82516702823342], [0.021445268532261252, -17.00609615072608]];
    for (const [x, deg] of golden) {
      const p = new Vector3(), q = new Quaternion();
      helper.apply(p, q, { RandomLateral: true, RandomRotation: true, RotationRange: 90, RandomSeed: 7 }, 0.5, () => 'x');
      expect(p.x).toBeCloseTo(x, 12);
      expect(2 * Math.atan2(q.y, q.w) * 180 / Math.PI).toBeCloseTo(deg, 9);
    }
  });
  it('keys seed 0 on the node identity: same names differ, a rename does not change the sequence', () => {
    const node = (name: string, id: string) => { const n = new Object3D(); n.name = name; setNodeId(n, id); return n; };
    const seqOf = (n: Object3D) => {
      const helper = new SourceRandomPlacement();
      return Array.from({ length: 6 }, () => {
        const p = new Vector3(), q = new Quaternion();
        helper.apply(p, q, { ...config, RandomSeed: 0 }, 0.3, () => stableNodeOrderKey(n));
        return [...p.toArray(), ...q.toArray()];
      });
    };
    const a = node('Feeder', 'id-a'), b = node('Feeder', 'id-b');
    expect(seqOf(a)).not.toEqual(seqOf(b));
    const before = seqOf(a);
    a.name = 'Renamed';
    expect(seqOf(a)).toEqual(before);
  });
});
