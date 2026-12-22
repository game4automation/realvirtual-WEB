// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node

/**
 * plan-2585 9.11, structural proof of "ONE codebase" (Thomas 2026-12-01): apart from
 * `rv-path-visual.ts` / `rv-pose-triad.ts` no path consumer builds point batches itself, and the
 * colour and state tables live only in `rv-path-colors.ts`. Reads both repositories. Named
 * exceptions until the gate `path.visual` is stable: the gate-off branches of the IK visualizer
 * (its 1 px polyline) and of the mechanism waypoints (their fat line); mechanism-own trajectory and
 * runner (`Line2`) and the Motion TCP trace (`Line`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB = resolve(__dirname, '..'), PRIVATE = resolve(WEB, '../realvirtual-WebViewer-Private~');
const read = (root: string, file: string) => readFileSync(resolve(root, file), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const count = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).length;

const consumers = [
  { root: WEB, file: 'src/plugins/ik-path-visualizer-plugin.ts', lineSegments: 1, lineSegments2: 0 },
  { root: WEB, file: 'src/core/engine/rv-robot-point-triads.ts', lineSegments: 0, lineSegments2: 0 },
  { root: PRIVATE, file: 'src/kinematic-mechanism/rv-mechanism-trajectory-visualizer.ts', lineSegments: 0, lineSegments2: 1 },
  { root: PRIVATE, file: 'src/plugins/plc/motion-target-overlay-plugin.ts', lineSegments: 0, lineSegments2: 0 },
];

describe('one path drawing codebase (plan-2585 9.11)', () => {
  it.each(consumers)('$file builds no triad batch and only its named legacy line', ({ root, file, lineSegments, lineSegments2 }) => {
    if (root === PRIVATE && !existsSync(PRIVATE)) return; // Community checkout: the private consumers are absent.
    const text = read(root, file);
    expect(count(text, /new PoseTriad\(/g), 'PoseTriad only in rv-path-visual.ts').toBe(0);
    expect(count(text, /new LineSegments\(/g)).toBe(lineSegments);
    expect(count(text, /new LineSegments2\(/g)).toBe(lineSegments2);
  });

  it('the colour and state tables live only in rv-path-colors.ts', () => {
    const literals = ['0.729, 0.408, 0.784', '0.161, 0.714, 0.965', '1.0, 0.654, 0.149', '0xce93d8', '0xff4d4d', '0x9e9e9e', '0xff3333', '0.35'];
    for (const { root, file } of consumers) {
      if (root === PRIVATE && !existsSync(PRIVATE)) continue;
      const text = read(root, file);
      for (const literal of literals) expect(text.includes(literal), `${file} repeats ${literal}`).toBe(false);
    }
    const table = read(WEB, 'src/core/engine/rv-path-colors.ts');
    for (const literal of literals) expect(table.includes(literal), `rv-path-colors.ts holds ${literal}`).toBe(true);
    // The drawing block itself takes its colours from the table.
    const block = read(WEB, 'src/core/engine/rv-path-visual.ts');
    for (const literal of literals) expect(block.includes(literal)).toBe(false);
  });

  it('eager consumers import only the colour table; the block comes through the slot', () => {
    expect(read(WEB, 'src/plugins/ik-path-visualizer-plugin.ts')).not.toMatch(/from '[^']*rv-path-visual'/);
    if (!existsSync(PRIVATE)) return;
    expect(read(PRIVATE, 'src/kinematic-mechanism/rv-mechanism-trajectory-visualizer.ts')).not.toMatch(/from '[^']*rv-path-visual'/);
    expect(read(PRIVATE, 'src/plugins/plc/motion-target-overlay-plugin.ts')).not.toMatch(/from '[^']*rv-path-visual'/);
  });
});
