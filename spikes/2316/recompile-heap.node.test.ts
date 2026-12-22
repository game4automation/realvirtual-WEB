// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2316 Phase A2, S9e: which part of a "recompile" grows the WASM memory.
// ONE case per process (env S9E_CASE = 0..8, default: all in order): the WASM memory only ever
// grows and freed blocks are reused, so cases run after each other in one process hide each
// other. Inside mjspec.node.test.ts the heap had already grown to 102 MB (S9d reported 0), while
// the browser run (S8b) showed +25 MB (spec) / +39 MB (text) over 50 recompiles.
//   for i in 0 1 2 3 4 5 6 7 8; do S9E_CASE=$i node scripts/with-test-lock.mjs vitest run \
//     -c spikes/2316/vitest.config.ts spikes/2316/recompile-heap.node.test.ts; done
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { MjModel } from '@mujoco/mujoco';
import { buildRodModel } from './rod-model';
import { RodWorld, type MuJoCo } from './rod-world';
import { ropeSkipOptions, ROPE_SKIP_DEFAULT } from './rope-scenes';
import { buildRopeSpec } from './spec-rope';

let mj: MuJoCo;
const N = 300;
const options = ropeSkipOptions(ROPE_SKIP_DEFAULT);
const reportUrl = new URL('./phase-a2-s9-heap-report.json', import.meta.url);
const only = process.env.S9E_CASE === undefined ? undefined : Number(process.env.S9E_CASE);
const rows: Record<string, unknown>[] = [];

beforeAll(async () => { mj = await (await import('@mujoco/mujoco')).default(); });
afterAll(() => {
  const previous: Record<string, Record<string, unknown>> = existsSync(reportUrl) ? JSON.parse(readFileSync(reportUrl, 'utf8')).results : {};
  for (const row of rows) previous[String(row.label)] = { ...row, ownProcess: only !== undefined };
  writeFileSync(reportUrl, JSON.stringify({ timestamp: new Date().toISOString(), iterations: N, units: 'bytes', results: previous }, null, 2) + '\n');
});

describe('plan-2316 Phase A2 S9e: WASM memory over repeated recompiles', () => {
  it('measures the selected case(s)', () => {
    const xml = buildRodModel(options).xml;
    const textModel = (): MjModel => {
      const vfs = new mj.MjVFS();
      try { return mj.MjModel.from_xml_string(xml, vfs); } finally { vfs.delete(); }
    };
    const rope = buildRopeSpec(mj, options);
    const specModel = () => rope.compile();
    const probe = new RodWorld(mj, specModel(), rope.layout); // only to read the memory size
    const heap = () => probe.heapBytes();
    const stepped = (make: () => MjModel, steps: number) => () => {
      const m = make(); const d = new mj.MjData(m);
      for (let i = 0; i < steps; i++) mj.mj_step(m, d);
      d.delete(); m.delete();
    };
    const swapping = (make: () => MjModel, steps: number) => {
      const w = new RodWorld(mj, make(), rope.layout);
      return () => { w.swapModel(make()); for (let i = 0; i < steps; i++) w.step(); };
    };
    const cases: [string, () => () => void][] = [
      ['text: from_xml_string + model.delete', () => () => textModel().delete()],
      ['spec: mj_compile + model.delete', () => () => specModel().delete()],
      ['text: model + data, 100 steps, delete both', () => stepped(textModel, 100)],
      ['spec: model + data, 100 steps, delete both', () => stepped(specModel, 100)],
      ['text: state hand-over (swap), no steps', () => swapping(textModel, 0)],
      ['text: state hand-over (swap) + 100 steps', () => swapping(textModel, 100)],
      ['spec: state hand-over (swap) + 100 steps', () => swapping(specModel, 100)],
      ['text: state hand-over (swap) + 500 steps', () => swapping(textModel, 500)],
      ['spec: state hand-over (swap) + 500 steps', () => swapping(specModel, 500)],
    ];
    cases.forEach(([label, make], index) => {
      if (only !== undefined && only !== index) return;
      const body = make();
      for (let i = 0; i < 3; i++) body(); // warm-up: the first uses grow the heap once
      const start = heap();
      const samples: number[] = [];
      for (let i = 0; i < N; i++) { body(); if ((i + 1) % 100 === 0) samples.push(heap() - start); }
      const row = { label, heapStartBytes: start, growthAfter100: samples[0], growthAfter200: samples[1], growthAfter300: samples[2],
        bytesPerRecompile: samples[2] / N };
      rows.push(row);
      console.log('[S9e]', JSON.stringify(row));
    });
    expect(rows.length).toBeGreaterThan(0);
  });
});
