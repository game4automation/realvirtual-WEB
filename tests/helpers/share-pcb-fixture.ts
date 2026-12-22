// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 D29 — the synthetic PCB line (no customer geometry, far below 2 MB):
 * 4 placements Modul_1..4 of one transport module (signals Start/Stop/Busy/Done/Fault
 * and Ampel_Gruen, an unwired Lamp slot bound by each placement's mapping), the ST
 * program "Linie" and a valid operator panel in the main document; the PLC side names
 * `Modul_n.{Start,Stop,Busy,Done,Fault}` again. Shared by the WEB parity test and the
 * Commercial PLC integration (post-impl B11).
 */
import { BoxGeometry, Mesh, MeshStandardMaterial, type Group } from 'three';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { refNode, type ShareWorld } from './share-bundle-fixture';
import { group, withComponent } from '../fixtures/bake-fixture';

export const MODULE = 'doc_pcb_module';
export const COLLIDING = ['Start', 'Stop', 'Busy', 'Done', 'Fault'];
export const ST = [
  'PROGRAM Linie',
  'VAR_EXTERNAL',
  '  PB_Start : BOOL;',
  '  LP_Betrieb : BOOL;',
  ...[1, 2, 3, 4].map(i => `  Gn${i} : BOOL; (* @signal: Modul_${i}.Ampel_Gruen *)`),
  'END_VAR',
  'LP_Betrieb := PB_Start;',
  ...[1, 2, 3, 4].map(i => `Gn${i} := PB_Start;`),
  'END_PROGRAM',
].join('\n');
export const PANEL = {
  version: 1, id: 'pcb-line-panel', title: 'PCB line',
  buttons: [{ label: 'Start', signal: 'PB_Start', capColor: 'white', lamp: { signal: 'LP_Betrieb', color: 'green' }, row: 1, col: 1 }],
  selectors: [], estops: [], stackLight: [], status: [],
};

export function moduleTree(): Group {
  const root = group('Modul');
  const body = new Mesh(new BoxGeometry(1, 0.3, 0.6), new MeshStandardMaterial({ color: 0x228844 }));
  body.name = 'ModulBody';
  root.add(body);
  for (const name of [...COLLIDING, 'Ampel_Gruen']) {
    const n = withComponent(group(name), 'PLCOutputBool', { Name: name, Status: { Value: false } });
    setNodeId(n, `nid-sig-${name.toLowerCase()}`);
    root.add(n);
  }
  // An unwired slot: bound only by the placement's mapping at runtime.
  const lamp = withComponent(group('Ampel'), 'Lamp', { SignalLampOn: null, Intensity: 2, Period: 1, Flashing: false });
  setNodeId(lamp, 'nid-ampel');
  root.add(lamp);
  return root;
}

export function lineTree(): Group {
  const root = group('PCB_Line');
  for (let i = 1; i <= 4; i++) {
    const modul = refNode(`Modul_${i}`, `nid-modul-${i}`, { assetId: MODULE }, [i * 1.2, 0, 0]);
    modul.userData.realvirtual.PlacementMeta = { signalMappings: [{
      kind: 'direct-property', componentType: 'Lamp', componentAddress: '#nid-ampel', slot: 'SignalLampOn',
      sourceKind: 'internal', sourceAddress: `nid-modul-${i}#nid-sig-ampel_gruen`, signal: `Modul_${i}.Ampel_Gruen`,
      direction: 'plcOutput', enabled: true,
    }] };
    root.add(modul);
  }
  const signals = group('Signale');
  setNodeId(signals, 'nid-signale');
  for (const [name, type] of [['PB_Start', 'PLCInputBool'], ['LP_Betrieb', 'PLCOutputBool']] as const) {
    const n = withComponent(group(name), type, { Name: name, Status: { Value: false } });
    setNodeId(n, `nid-${name.toLowerCase()}`);
    signals.add(n);
  }
  // The PLC side names the module signals again: the real line's 20 collisions.
  for (let i = 1; i <= 4; i++) for (const name of COLLIDING) {
    const n = withComponent(group(`Modul_${i}.${name}`), 'PLCInputBool', { Name: `Modul_${i}.${name}`, Status: { Value: false } });
    setNodeId(n, `nid-plc-${i}-${name.toLowerCase()}`);
    signals.add(n);
  }
  const plc = withComponent(group('Steuerung'), 'PLCProgram', { Name: 'Linie', Language: 'st', Active: true, Code: ST });
  setNodeId(plc, 'nid-steuerung');
  const panel = withComponent(group('Bedienpanel'), 'WebOperatorPanel', { Title: '', Config: JSON.stringify(PANEL) });
  setNodeId(panel, 'nid-bedienpanel');
  // A main-document lamp with an internal link: the line's own runtime binding (as the
  // real line's Source ← Q_EinlaufFreigabe), so a plaintext receiver has an internal manager.
  const betrieb = withComponent(group('BetriebLampe'), 'Lamp', { SignalLampOn: null, Intensity: 2, Period: 1, Flashing: false });
  setNodeId(betrieb, 'nid-betrieb-lampe');
  betrieb.userData.realvirtual.SignalLinks = { Mappings: [{
    kind: 'direct-property', componentType: 'Lamp', componentAddress: '#nid-betrieb-lampe', slot: 'SignalLampOn',
    sourceKind: 'internal', sourceAddress: '#nid-lp_betrieb', signal: 'LP_Betrieb', direction: 'plcOutput', enabled: true,
  }] };
  root.add(signals, plc, panel, betrieb);
  return root;
}

export async function buildPcbWorld(): Promise<ShareWorld> {
  return {
    files: new Map([[MODULE, await objectToGlb(moduleTree())]]),
    projectIds: [MODULE], libs: {}, station: await objectToGlb(lineTree()),
  };
}

/** The 20 collisions of the line, written down from the fixture (not measured). */
export const EXPECTED_COLLISION_IDS: readonly string[] = [1, 2, 3, 4]
  .flatMap(i => COLLIDING.map(name => `signal-name-collision:Modul_${i}.${name}`)).sort();
