// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { runnerFixture } from './runner-fixture';
import { compareFullSnapshots } from '../helpers/des-continuation-harness';

function world() {
  const scene = new Scene();
  const root = new Object3D(); root.name = 'Transfer'; scene.add(root);
  const snap = new Object3D(); snap.name = 'Snap-X'; root.add(snap);
  const f = runnerFixture(scene);
  f.runner.start([], { root: scene, host: f.host });
  const key = `Transfer.Flow.Occupied@${snap.uuid}`;
  f.signalStore.set(key, true);
  return { ...f, snap, key };
}
it('ChainTransfer/Turntable per-port signals remap to the new load UUID', () => {
  const a = world();
  const saved = a.runner.fullSnapshot();
  expect(JSON.stringify(saved)).not.toContain(a.snap.uuid);
  a.runner.dispose();
  const b = world();
  expect(b.snap.uuid).not.toBe(a.snap.uuid);
  b.runner.restoreFull(JSON.parse(JSON.stringify(saved)));
  expect(b.signalStore.get(b.key)).toBe(true);
  compareFullSnapshots(saved, b.runner.fullSnapshot());
});

it('roundtrips text signal levels and force pins through a DES JSON snapshot', () => {
  const f = world();
  const text = 'P-0042 "quoted"\\path\n\u{1f600}';
  f.signalStore.register('Text', 'Transfer/Text', '', 'PLCOutputText');
  f.signalStore.register('Empty', 'Transfer/Empty', '', 'PLCOutputText');
  f.signalStore.register('Pinned', 'Transfer/Pinned', '', 'PLCOutputText');
  f.signalStore.set('Text', text);
  f.signalStore.forceSignal('Pinned', '0042');
  const saved = JSON.parse(JSON.stringify(f.runner.fullSnapshot()));
  f.signalStore.unforce('Pinned');
  f.signalStore.set('Text', 'changed');
  f.signalStore.set('Empty', 'changed');
  f.runner.restoreFull(saved);
  expect(f.signalStore.get('Text')).toBe(text);
  expect(f.signalStore.get('Pinned')).toBe('0042');
  expect(f.signalStore.getForcedValue('Pinned')).toBe('0042');
  expect(f.signalStore.get('Empty')).toBe('');
});
