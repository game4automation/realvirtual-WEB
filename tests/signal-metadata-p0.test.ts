// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, Scene } from 'three';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { PLC_SIGNAL_SLOT } from '../src/core/engine/rv-binding-slot-resolver';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { RVSignalConnector } from '../src/core/engine/rv-signal-connector';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { readGlbJson } from '../src/core/engine/rv-binary-resources';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { addSignal, componentReference } from '../src/core/engine/rv-signal-construction';
import { collectModelPlcSignals } from '../src/core/import/rv-plc-automap';
import { signalStoreJsonSignals } from '../src/core/hmi/operator-devices/operator-panel-json-context';
import type { ConnectInterface } from '../src/core/hmi/connect-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { buildPlcIndex } from '../src/core/hmi/connect-plc-index';
import { McpRuntimeTools } from '../src/plugins/mcp-bridge/rv-mcp-runtime-tools';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { makeSyncFixture, node, plc } from './helpers/signal-sync-fixture';

const fixtures = [
  { name: 'Motor__Q0_0____Run', type: 'PLCOutputBool', protocol: 'S7', address: '%Q0.0',
    model: 'Main motor', controller: 'Motor on', sample: true, extra: { Metadata: { Address: '%Q0.0' } } },
  { name: 'Line_Speed', type: 'PLCOutputFloat', protocol: 'MQTT', address: 'Plant/Edge/Press-01/DB54/Speed',
    model: 'Line speed', controller: '', sample: 12.5, extra: { Unit: 'm/min', Format: '0.00' } },
  { name: 'xStart', type: 'PLCOutputBool', protocol: 'Udp', address: '0:BOOL',
    model: 'Start conveyor', controller: 'Cycle', sample: true, extra: {} },
  { name: 'Auto', type: 'PLCInputBool', protocol: 'S7', address: '%I0.2',
    model: '%I0.2 · Automatic', controller: 'Automatic', sample: true, extra: {} },
  { name: 'Gripper', type: 'PLCOutputBool', protocol: 'AbbRobotStudio', address: 'out1',
    model: 'M12.3', controller: 'Close', sample: true,
    extra: { Metadata: [{ Key: 'TagName', Value: 'Grip' }, { Key: 'Comment', Value: 'Robot IO' }] } },
] as const;

function extras(bytes: ArrayBuffer, name: string) {
  const json = readGlbJson(bytes) as { nodes: { name: string; extras?: { realvirtual?: Record<string, unknown> } }[] };
  return json.nodes.find(n => n.name === name)!.extras!.realvirtual!;
}

describe('P0 existing documents and live bindings', () => {
  afterEach(() => resetSlotAuthority());
  it.each(fixtures)('$protocol / $name retains its extras, K3 address and live channel', async f => {
    const { name, type, model, controller, protocol, address, sample } = f;
    const originDataType = type === 'PLCOutputFloat' ? 'REAL' : 'BOOL';
    const inputSignal = type === 'PLCInputBool';
    const kind = type === 'PLCOutputFloat' ? 'Float' : 'Bool';
    const peerType = inputSignal ? 'PLCOutputBool' : kind === 'Float' ? 'PLCInputFloat' : 'PLCInputBool';
    const slot = inputSignal ? 'TargetBool' : 'Source' + kind;
    const peerSlot = inputSignal ? 'SourceBool' : 'Target' + kind;
    const authored = makeSyncFixture(root => {
      const body = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
      body.name = 'Body';
      root.add(body);
      node('Leaf', root, plc(type, name, { Comment: model, OriginDataType: originDataType, ...f.extra }));
      node('Peer', root, plc(peerType, 'Peer'));
      node('Device', root, { SignalConnector: {
        Mode: 'Copy', Enabled: true, [slot]: componentReference('Asset/Leaf', type),
        [peerSlot]: componentReference('Asset/Peer', peerType),
      } });
    });
    // Start at the current file format so the first save doesn't count legacy path migration as a change.
    const input = await exportAssetGlb(authored.root, 'Asset', undefined, undefined, { registry: authored.registry });
    const before = JSON.stringify(extras(input, 'Leaf'));
    expect(extras(input, 'Leaf')[type]).toMatchObject({ Name: name, Comment: model, OriginDataType: originDataType, ...f.extra });
    const editor = await loadGLB('fixture.glb', new Scene(), {
      data: input.slice(0), bakeRegistry: new BakeRegistry(), preserveHierarchy: true, loadKinematicsSidecar: false,
    });
    const saved = await exportAssetGlb(editor.root, 'Asset', undefined, undefined, { registry: editor.registry });
    expect(JSON.stringify(extras(saved, 'Leaf'))).toBe(before);
    expect(extras(saved, 'Device').SignalConnector).toEqual(extras(input, 'Device').SignalConnector);

    const loaded = await loadBakedGLB('fixture-runtime.glb', new Scene(), {
      data: saved.slice(0), loadKinematicsSidecar: false,
    });
    const { registry, signalStore: store } = loaded;
    const device = registry.getNode('Asset/Device')!;
    const leaf = registry.getNode('Asset/Leaf')!;
    const ref = device.userData.realvirtual.SignalConnector[slot];
    expect(ref.address).toMatch(/^#/);
    expect(registry.storedNode(device, ref)).toBe(leaf);
    const path = registry.getPathForNode(leaf)!;
    expect(store.nameForPath(path)).toBe(name);
    expect(store.getSignalMeta(name)).toEqual({ comment: model, originDataType });

    const topic = protocol === 'MQTT' ? 'Plant/Edge' : undefined;
    const row = { name, type, protocolAddress: address, comment: controller, record: false };
    const iface: ConnectInterface = { id: 'machine', type: protocol, enabled: true, allowWebToPlc: false,
      signals: topic ? [] : [row], topics: topic ? [{ topic, mode: 'SparkplugB', signals: [row] }] : [] };
    const viewer = { registry, signalStore: store } as unknown as RVViewer;
    store.setPlcIndex(buildPlcIndex([iface]));
    const source = topic ? 'MQTT · Plant/Edge' : protocol;
    const comment = model;
    expect(store.plcMeta(name)?.comment).toBe(controller);
    expect(store.modelMeta(name)?.comment).toBe(model);
    expect(store.getSignalMeta(name)).toEqual({ address, comment, source, originDataType });
    const modelRow = collectModelPlcSignals(viewer).find(s => s.name === name);
    expect(modelRow).toMatchObject({ comment: model, originDataType });
    if (name === 'Gripper') expect(modelRow?.metadataAddress).toBe('Grip');
    if (name === 'Motor__Q0_0____Run') expect(modelRow?.metadataAddress).toBe('%Q0.0');
    store.registerSignalProvider({ interfaceId: iface.id, topic, signal: name }, true);
    const seen: unknown[] = [];
    const off = store.subscribeByPath(path, value => seen.push(value));
    try {
      // The connector module registers its factory on import. The saved references alone don't wire it.
      const connector = registry.getByPath('SignalConnector', 'Asset/Device');
      expect(connector).toBeInstanceOf(RVSignalConnector);
      expect(connector).toMatchObject({ isActive: true });

      // Copy runs from PLC output to PLC input. For input feedback, Peer supplies the output.
      if (inputSignal) store.set('Peer', sample);
      else store.createWriter(iface.id, 'interface').set(row.name, sample);
      expect(store.get(row.name)).toBe(sample);
      expect(store.get('Peer')).toBe(sample);
      expect(seen).toEqual([sample]);
      expect(store.getActivity(name, Date.now(), 'live')).toBe('live');
      const texts = { label: model, modelComment: model, plcComment: controller || undefined };
      expect(signalStoreJsonSignals(store)).toContainEqual({
        name, type, value: sample, address, comment, ...texts, unit: name === 'Line_Speed' ? 'm/min' : undefined,
      });
      const status = JSON.parse(await new McpRuntimeTools(() => viewer).webSignalStatus(name));
      expect(status.signals).toEqual([{
        name, address, comment, source, value: sample, plcType: type, label: model, modelComment: model,
        ...(controller ? { plcComment: controller } : {}),
        direction: inputSignal ? 'input' : 'output', activity: expect.any(String),
        ageMs: status.signals[0].ageMs === null ? null : expect.any(Number), forced: false,
      }]);
    } finally { off(); }

    const manager = new SignalBindingManager(store, registry);
    try {
      manager.getElementSlots(path, leaf, 'own');
      manager.bind(path, leaf, {
        kind: 'mapped-signal', componentPath: '.', slot: PLC_SIGNAL_SLOT,
        signal: name, interfaceId: iface.id, topic,
        direction: inputSignal ? 'plcInput' : 'plcOutput', enabled: true,
      });
      manager.tick(1 / 60);
      expect(manager.getBindingLiveness(path, PLC_SIGNAL_SLOT, '.')).toBe('live');
    } finally { manager.dispose(); }
  });

  it('generated placeholders live only in metadata and absent MCP fields are omitted', async () => {
    const f = makeSyncFixture(root => { node('Leaf', root, plc('PLCOutputBool', 'Plain')); });
    const h = addSignal(f.root, 'Ready', 'PLCOutputBool', f.store, f.registry, { at: f.root, ownerPath: 'Asset' });
    expect(f.store.getSignalMeta(h.name)?.comment).toBe('PLCOutputBool · Ready');
    expect(h.node.userData.realvirtual.PLCOutputBool).not.toHaveProperty('Comment');
    const status = JSON.parse(await new McpRuntimeTools(() => f.viewer).webSignalStatus('Plain'));
    expect(status.signals).toHaveLength(1);
    expect(status.signals[0].label).toBe('Leaf');
    for (const key of ['address', 'comment', 'source', 'modelComment', 'plcComment']) expect(status.signals[0]).not.toHaveProperty(key);
    f.store.setPlcIndex(buildPlcIndex([{ id: 'machine', type: 'S7', enabled: true, signals: [
      { name: 'Plain', type: 'PLCOutputBool', protocolAddress: '%Q0.0', comment: 'Start conveyor', record: false },
    ] }]));
    const plcOnly = JSON.parse(await new McpRuntimeTools(() => f.viewer).webSignalStatus('Plain'));
    expect(plcOnly.signals[0]).toMatchObject({
      address: '%Q0.0', source: 'S7', label: 'Start conveyor', plcComment: 'Start conveyor', comment: 'Start conveyor',
    });
    expect(plcOnly.signals[0]).not.toHaveProperty('modelComment');
  });
});
