// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene } from 'three';
import { EventEmitter } from '../../src/core/rv-events';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { RVDrive } from '../../src/core/engine/rv-drive';
import { RVTransportManager } from '../../src/core/engine/rv-transport-manager';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { processExtras } from '../../src/core/engine/rv-scene-loader';
import { buildInitContext } from '../../src/core/engine/rv-init-context';
import { MuLeaderPublisher, type LeaderPublisherOptions } from '../../src/core/multiuser/rv-mu-leader-publisher';
import type { MuTransport } from '../../src/core/multiuser/rv-mu-transport';
import type { MuSealHead } from '../../src/core/multiuser/rv-mu-crypto';
import type { MuInner } from '../../src/core/multiuser/rv-mu-protocol';

export const LEADER_DOC = { kind: 'url', projectId: 'p', documentId: 'd', revision: 'r', url: 'model.glb' } as const;
export type PlainPacket = MuInner & MuSealHead;

/** Real Source/manager/store; only scheduling and the scene address index are test-owned. */
export function muLeaderFixture() {
  const scene = new Scene(), root = new Object3D(); root.name = 'Cell'; scene.add(root);
  const sourceNode = new Mesh(new BoxGeometry(.02, .02, .02), new MeshBasicMaterial());
  sourceNode.name = 'Source'; sourceNode.userData.realvirtual = { Source: { GenerateMU: false, AutomaticGeneration: false } };
  root.add(sourceNode);
  const tm = new RVTransportManager(); tm.scene = scene; tm.preferCloneMU = true;
  const store = new SignalStore();
  processExtras(root, buildInitContext({ registry: new NodeRegistry(), signalStore: store, transportManager: tm, scene }));
  const source = tm.sources[0];
  if (!source) throw new Error('Leader fixture needs a Source');
  const drive = new RVDrive(new Object3D()); root.add(drive.node);
  const addresses = new Map<Object3D, string>([[source.node, '#source'], [drive.node, '#drive']]);
  store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
  const writer = store.createWriter('test:leader', 'plugin');
  const events = new EventEmitter();
  const host = { signalStore: store, registry: { getAddressForNode: (node: Object3D) => addresses.get(node) ?? null },
    drives: [drive], transportManager: tm, simTime: 0, isSimulationPaused: false, runtime: { isAttached: true }, on: events.on.bind(events) };
  const packets: PlainPacket[] = [], errors: unknown[] = [];
  const transport: MuTransport = { state: 'open', open: async () => {}, close() {},
    send: data => packets.push(JSON.parse(data)), onMessage: () => () => {}, onStateChange: () => () => {} };
  let tick: (() => void) | undefined, send: (() => void) | undefined, now = 1000, epoch = 0;
  let publisher: MuLeaderPublisher | undefined;
  return {
    host, root, scene, source, tm, store, writer, drive, addresses, events, packets, errors,
    start(options: Partial<LeaderPublisherOptions> = {}, output = transport) {
      publisher = new MuLeaderPublisher(host, output, { doc: LEADER_DOC, plaintext: true,
        nextEpochNo: () => ++epoch, now: () => now,
        onTick: cb => { tick = cb; return () => { tick = undefined; }; },
        schedule: cb => { send = cb; return () => { send = undefined; }; },
        onError: error => errors.push(error), ...options });
      return publisher;
    },
    tick() { tick?.(); }, send() { send?.(); }, advance(ms: number) { now += ms; },
    spawn() { const mu = source.spawnMU(); if (!mu) throw new Error('Source did not spawn'); tm.mus.push(mu); return mu; },
    dispose() { publisher?.dispose(); tm.reset(true); sourceNode.geometry.dispose(); (sourceNode.material as MeshBasicMaterial).dispose(); },
  };
}
