// SPDX-License-Identifier: AGPL-3.0-only
// @rv-requires-private: the bundled Laser Welding fixtures live in the Private project (plan-2331).
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2361 test 9.3: the Laser Welding demo shows MU data (RFID on the pallets, DataMatrix and
// Barcode on the valves) in V1 and V2 without changing the station sequence. Real viewer + virtual
// PLC harness as in the V2 smoke test; continuous commissioning, fixed 60 Hz steps.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlcPlugin } from '@rv-private/plugins/plc/plc-plugin';
import { registerPlcProgramComponent } from '@rv-private/plc/rv-plc-program';
import { registerMotionComponents } from '@rv-private/plc/rv-motion-group';
import { getPlcRuntime } from '../src/core/plc-control';
import type { RVViewer } from '../src/core/rv-viewer';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';

const DT = 1 / 60;
const RFID_STATIONS = ['Stopper03', 'Index01', 'Index02', 'Index03', 'Index04', 'Index05', 'Stopper02'];
const READERS = [...RFID_STATIONS.map((s) => `${s}_RFID`), 'FG01_DM', 'Stopper02_BC'];
const VERSIONS = [
  { label: 'V1', model: '/private-assets/LaserWeldingAssemblyStation/LaserWeldingAssemblyStation.glb' },
  { label: 'V2', model: '/private-assets/LaserWeldingAssemblyStation/LaserWeldingAssemblyStation-Motion.glb' },
];
/** `PALLET.JIG.ASM.<type>_<nr>` carries RFID_PalletId = type * 100 + nr and RFID_PalletType = type. */
const palletIdOf = (name: string): { id: number; type: number } => {
  const m = /^PALLET\.JIG\.ASM\.(\d)_(\d+)$/.exec(name);
  if (!m) throw new Error(`not a pallet: ${name}`);
  return { id: Number(m[1]) * 100 + Number(m[2]), type: Number(m[1]) };
};

interface MULike { id: number; getName(): string; node?: { userData: { tag?: string } } }
interface Store { get(id: number, field: string): unknown; fields(id: number): readonly { Name: string }[] }

for (const version of VERSIONS) {
  describe(`Laser Welding ${version.label} MU data (plan-2361)`, () => {
    let handle: TestViewerHandle;
    let viewer: RVViewer;
    let plc: PlcPlugin;
    let store: Store;
    const v = (): any => viewer as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    const sig = (name: string): unknown => v().signalStore.get(name);
    const mus = (): MULike[] => v().transportManager.mus as MULike[];
    // Parts standing on a pallet are loads of it, not active transport MUs: look at the pre-placed ones too.
    const allMus = (): MULike[] => [...new Set([...mus(), ...(v().transportManager.preplacedMUs as MULike[])])];
    const tagged = (tag: string) => allMus().filter((m) => m.node?.userData.tag === tag);
    const expectHealthy = () => {
      const runtime = getPlcRuntime()!;
      for (const program of runtime.programs()) {
        expect(program.lastError, `${program.name} error`).toBeNull();
        expect(program.state, `${program.name} state`).toBe('running');
      }
      expect(runtime.conflicts()).toEqual([]);
    };

    beforeAll(async () => {
      handle = await createTestViewer('webgl', { desRunner: false });
      viewer = handle.viewer;
      if (!viewer.modes.has('commissioning')) viewer.modes.register({ id: 'commissioning', label: 'Commissioning', runtime: 'simulation' });
      viewer.modes.setMode('commissioning');
      registerMotionComponents();
      registerPlcProgramComponent();
      plc = new PlcPlugin();
      viewer.use(plc, 'internal');
      await viewer.loadModel(version.model);
      await viewer.whenSceneReady();
      await plc.whenProgramsReady();
      viewer.scene.updateMatrixWorld();
      const { getMUDataHandle } = await import('../src/features/mu-data.body');
      store = getMUDataHandle(viewer)!.store as unknown as Store;
      expectHealthy();
    }, 240_000);

    afterAll(() => handle?.dispose());

    it('every pallet carries its RFID data, every pre-placed valve its DataMatrix serial', () => {
      const pallets = tagged('Pallet');
      expect(pallets).toHaveLength(14);
      for (const p of pallets) {
        const { id, type } = palletIdOf(p.getName());
        expect(store.get(p.id, 'RFID_PalletId'), p.getName()).toBe(id);
        expect(store.get(p.id, 'RFID_PalletType'), p.getName()).toBe(type);
        // 0 on the main line; a pallet that stands at Stopper04 at load is already written to 1 (return).
        expect([0, 1], p.getName()).toContain(store.get(p.id, 'RFID_Status'));
      }
      // By MU id, not by transport list: a valve already gripped or carried at the first assertion is in neither list.
      const serials: number[] = [];
      for (let id = 1; id < 4096; id++) {
        if (!store.fields(id).some((f) => f.Name === 'DM_Serial')) continue;
        const s = store.get(id, 'DM_Serial') as number;
        if (s > 0) serials.push(s);
      }
      serials.sort((a, b) => a - b);
      // The 11 pre-placed valves carry 1..11; a valve the line already moved past the part-feed nest (the
      // DM writer) before this first look carries its new serial from 12 instead. Never lost, never doubled.
      const preplaced = serials.filter((s) => s <= 11);
      const all = `serials ${serials.join(',')}`;
      expect(new Set(serials).size, all).toBe(serials.length);
      expect(serials.length, all).toBeGreaterThanOrEqual(11);
      expect(preplaced.length, all).toBeGreaterThanOrEqual(9);
      // Caps and connectors carry no data.
      for (const m of [...tagged('Cap'), ...tagged('Connector')]) expect(store.get(m.id, 'DM_Serial'), m.getName()).toBeUndefined();
    });

    it('every reader reads, the RFID ids belong to pallets, new valves get serials from 12, status 0 -> 1', () => {
      const ids = new Set(tagged('Pallet').map((p) => palletIdOf(p.getName()).id));
      const okReads = Object.fromEntries(READERS.map((r) => [r, 0]));
      const lastOk = Object.fromEntries(READERS.map((r) => [r, sig(`MD_${r}_ReadOK`) === true]));
      const dm: number[] = [];
      const bc: number[] = [];
      let returned = false;
      const wallStart = performance.now();
      let done = false;
      for (let scan = 0; scan < 300 / DT && !done; scan++) {
        if (scan % 600 === 0) {
          if (performance.now() - wallStart > 240_000) throw new Error(`wall-clock budget exceeded; reads=${JSON.stringify(okReads)}`);
          expectHealthy();
        }
        v()._tickOnce(DT);
        viewer.scene.updateMatrixWorld();
        for (const r of READERS) {
          const ok = sig(`MD_${r}_ReadOK`) === true;
          if (ok && !lastOk[r]) {
            okReads[r]++;
            const value = sig(`MD_${r}_DataInt`) as number;
            if (r.endsWith('_RFID')) expect(ids.has(value), `${r} read ${value}`).toBe(true);
            if (r === 'FG01_DM') dm.push(value);
            if (r === 'Stopper02_BC') bc.push(value);
          }
          lastOk[r] = ok;
        }
        if (tagged('Pallet').some((p) => store.get(p.id, 'RFID_Status') === 1)) returned = true;
        done = returned && READERS.every((r) => okReads[r] >= 1) && dm.some((s) => s >= 12) && bc.length >= 2;
      }
      expect(done, `reads=${JSON.stringify(okReads)} dm=${dm.join(',')} bc=${bc.join(',')} returned=${returned}`).toBe(true);
      // The counter numbers every valve at the end check once, in order (a valve already standing there at load gets 1).
      bc.forEach((code, i) => { if (i > 0) expect(code, `barcode ${i}`).toBe(bc[i - 1] + 1); });
      for (const s of dm) expect(s).toBeGreaterThanOrEqual(1);
      expectHealthy();
    }, 300_000);

    it('a forced NoRead is only a status: the line keeps running', () => {
      const reader = v().registry.getAll('BarcodeReader')
        .find((e: { path: string }) => e.path.endsWith('DM_FG01'))?.instance as { NoReadRate: number } | undefined;
      expect(reader).toBeTruthy();
      reader!.NoReadRate = 100;
      let noRead = false;
      let parked = 0;
      let last = sig('SIM_Parked_Station01') === true;
      for (let scan = 0; scan < 120 / DT && !(noRead && parked >= 1); scan++) {
        v()._tickOnce(DT);
        viewer.scene.updateMatrixWorld();
        if (sig('MD_FG01_DM_NoRead') === true) noRead = true;
        const now = sig('SIM_Parked_Station01') === true;
        if (now && !last) parked++;
        last = now;
      }
      expect(noRead).toBe(true);
      expect(parked, 'Station01 finishes a cycle after the NoRead').toBeGreaterThanOrEqual(1);
      expectHealthy();
    }, 200_000);
  });
}
