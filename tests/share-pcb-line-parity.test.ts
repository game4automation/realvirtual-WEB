// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 P1, D29 — the second acceptance case, the PCB line, rebuilt as a
 * synthetic fixture (no customer geometry, far below 2 MB; files-models 9):
 *
 *   module  doc_pcb_module  a transport module: body, signals Start/Stop/Busy/Done/Fault
 *                           and Ampel_Gruen (PLCOutputBool), a `Lamp` "Ampel" with an
 *                           UNWIRED `SignalLampOn` (a runtime slot)
 *   line                    4 placements Modul_1..4 of the module, each carrying the slot
 *                           mapping Ampel_Gruen → Lamp.SignalLampOn in its PlacementMeta
 *                           (the form `document.integrateReferences` refuses, so the
 *                           package must carry it); an ST program and a valid operator
 *                           panel in the main document; the PLC side declares
 *                           `Modul_n.{Start,Stop,Busy,Done,Fault}` again → 20
 *                           `signal-name-collision` findings (the real line's shape)
 *
 * The author opens the line and shares it as a package; the receiver opens it via the
 * real `?glb=` share boot while fetch and every library/project source THROW. Checks
 * (SOL-R3 #8):
 *  - 4 module placements, the ST program and the panel (valid config, no errors) in
 *    the main document, identical for author and receiver;
 *  - the mapping Ampel_Gruen → SignalLampOn is bound at RUNTIME in every copy: a
 *    write to `Modul_n.Ampel_Gruen` lights exactly the lamp of copy n;
 *  - the Problems list of author and receiver is identical, with exactly 20
 *    collisions asserted explicitly;
 *  - decodes are counted: one decode of the module document for 4 copies, on both
 *    sides, and the receiver decodes only package documents.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { buildSharePackage } from '../src/core/share/rv-share-package-author';
import { openShareBundle } from '../src/core/share/rv-share-bundle';
import { clearSharedGlb } from '../src/core/share/rv-share-store';
import { clearReceiverRestrictions } from '../src/core/share/rv-receiver-restrictions';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { clearDecodeTimings, getDecodeTimings } from '../src/core/engine/rv-model-cache';
import { createSignalWriter } from '../src/core/engine/rv-signal-store';
import type { RVLamp } from '../src/core/engine/rv-lamp';
import { bootRealLoaderViewer, type Booted } from './helpers/nested-placement-fixture';
import { waitForPlacements } from './helpers/wait-for-placements';
import { access, registerShareWorld } from './helpers/share-bundle-fixture';
import { buildPcbWorld, EXPECTED_COLLISION_IDS, MODULE, ST } from './helpers/share-pcb-fixture';
import '../src/core/engine/rv-lamp';

const SHARE_URL = 'https://files.example.org/pcb-line.glb';

let cleanups: Array<() => void> = [];
let booted: Booted | null = null;

afterEach(() => {
  booted?.h.dispose(); booted = null;
  for (const c of cleanups.splice(0)) c();
  vi.unstubAllGlobals();
  access.fetch.length = 0; access.library.length = 0;
  clearSharedGlb(); clearReceiverRestrictions(); resetProblemsForTests();
});

async function settle(b: Booted): Promise<void> {
  await waitForPlacements(b);
  await b.h.viewer.webOperatorPanels.whenReady();
}

interface Side {
  placed: string[];
  problems: string[];
  decodes: string[];
  plc: string | null;
  panels: Array<[string, string[]]>;
  lamps: string[];
  unresolved: number;
}

/** What both sides must agree on, measured on a settled viewer. */
function observe(b: Booted): Side {
  const v = b.h.viewer;
  const p = v.placements;
  let plc: string | null = null;
  v.currentModelRoot?.traverse(n => { const code = n.userData.realvirtual?.PLCProgram?.Code; if (typeof code === 'string') plc = code; });
  return {
    placed: p.placementEntries().filter(e => p.isPlacementRegistered(e.node)).map(e => `${e.id}=${e.node.name}`).sort(),
    problems: getProblems().map(x => `${x.code}|${x.id}`).sort(),
    decodes: getDecodeTimings().map(t => t.cacheKey),
    plc,
    panels: v.webOperatorPanels.entries.map(e => [e.panelId, [...e.errors]] as [string, string[]]),
    lamps: lit(b),
    unresolved: v.signalBindingManager ? [...v.signalBindingManager.getAllUnresolvedMappings().values()].reduce((n, l) => n + l.length, 0) : -1,
  };
}

/** Paths of the module lamps that are lit right now. */
function lit(b: Booted): string[] {
  return b.h.viewer.registry!.getAll<RVLamp>('Lamp').filter(r => r.path.includes('Modul_') && r.instance.LampOn).map(r => r.path).sort();
}

/** Write `Modul_n.Ampel_Gruen` as the PLC would; return the lit module lamps. */
function lightModule(b: Booted, n: number): string[] {
  const v = b.h.viewer;
  const writer = createSignalWriter(v.signalStore!, 'test:pcb-plc', 'interface');
  for (let i = 1; i <= 4; i++) writer.set(`Modul_${i}.Ampel_Gruen`, i === n);
  for (let i = 0; i < 3; i++) (v as unknown as { _tickOnce(dt: number): void })._tickOnce(1 / 60);
  return lit(b);
}

describe('plan-2810 P1, D29 — PCB line: author and receiver agree', () => {
  it('slot mapping bound per copy at runtime, ST + panel present, identical Problems with exactly 20 collisions, counted decodes', async () => {
    // signals.placementLocal is stable: placed signals are scoped `<placement>.<name>` as in the product.
    vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.receiverChoice', 'share.modeLock', 'signals.placementLocal']);
    const w = await buildPcbWorld();

    // ── Author ──
    cleanups.push(...registerShareWorld(w, false));
    clearDecodeTimings(); resetProblemsForTests();
    booted = await bootRealLoaderViewer({ plannerSignalLinking: true });
    await booted.h.viewer.loadModel('pcb-line.glb', { data: w.station.slice(0), selfContained: true });
    await settle(booted);
    const author = observe(booted);
    const authorLamps = [1, 2, 3, 4].map(n => lightModule(booted!, n));
    const built = await buildSharePackage(booted.h.viewer, w.station.slice(0), 'PCB_Line');
    booted.h.dispose(); booted = null;
    for (const c of cleanups.splice(0)) c();

    // The author really sees the line: 4 modules, ST, a valid panel, 20 collisions, one module decode.
    expect(author.placed.filter(p => /=Modul_\d$/.test(p))).toHaveLength(4);
    expect(author.plc).toBe(ST);
    expect(author.panels).toEqual([['pcb-line-panel', []]]);
    // B11: the 20 collisions are exactly the ones the fixture defines (4 modules × 5 names), not just 20 of them.
    expect(author.problems.filter(p => p.startsWith('signal-name-collision|')).map(p => p.split('|')[1]).sort()).toEqual(EXPECTED_COLLISION_IDS);
    expect(author.decodes).toHaveLength(1);
    expect(author.unresolved).toBe(0);
    // Runtime binding per copy: exactly the lamp of copy n is lit.
    expect(authorLamps.map(l => l.map(p => /Modul_(\d)/.exec(p)![1]))).toEqual([['1'], ['2'], ['3'], ['4']]);

    // The package carries one module document for 4 placements, and the mappings unchanged.
    const opened = await openShareBundle(built.bytes);
    expect(opened.manifest.documents.filter(d => d.assetId === MODULE)).toHaveLength(1);
    expect(opened.manifest.placements).toBe(4);

    // ── Receiver: only the package, everything else throws ──
    cleanups.push(...registerShareWorld(w, true));
    clearDecodeTimings(); resetProblemsForTests();
    booted = await bootRealLoaderViewer({ plannerSignalLinking: true });
    const fetchImpl = (async () => new Response(built.bytes.slice(0), { status: 200, headers: { 'content-type': 'model/gltf-binary' } })) as typeof fetch;
    const result = await bootSharedGlb(booted.h.viewer as unknown as ShareBootViewer, SHARE_URL, { fetch: { fetchImpl } });
    expect(result).toEqual({ ok: true });
    await settle(booted);
    const receiver = observe(booted);
    expect(access.fetch).toEqual([]);
    expect(access.library).toEqual([]);

    expect(receiver.placed).toEqual(author.placed);
    expect(receiver.plc).toBe(ST);
    expect(receiver.panels).toEqual([['pcb-line-panel', []]]);
    // Identical Problems, with the 20 collisions asserted explicitly (no new, none lost).
    expect(receiver.problems).toEqual(author.problems);
    expect(receiver.problems.filter(p => p.startsWith('signal-name-collision|')).map(p => p.split('|')[1]).sort()).toEqual(EXPECTED_COLLISION_IDS);
    // Decodes: one module decode for 4 copies, only from the package.
    expect(receiver.decodes).toHaveLength(1);
    expect(receiver.decodes.every(k => k.startsWith('resolved:share-package:'))).toBe(true);
    // The slot mapping is bound in every copy at runtime.
    expect(receiver.unresolved).toBe(0);
    for (const n of [1, 2, 3, 4]) {
      expect(lightModule(booted, n).map(p => /Modul_(\d)/.exec(p)![1]), `copy ${n}`).toEqual([String(n)]);
    }
  }, 300_000);
});
