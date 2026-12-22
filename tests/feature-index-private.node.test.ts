// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2674 P2 (9.1, 9.2, 9.4a, 9.5b) — the private feature indices generated from the private
 * tier manifest: drift, tier partition (customer = exactly commercial, internal = exactly
 * restricted + internal; SOL R2 #1), the recorded base order and the load plan of the private
 * build. Kept apart from feature-index-drift/-order so the core guards also run without the
 * private sibling (community checkout). Fix for a stale index: `npm run gen:feature-index`.
 */

import { describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PRIVATE_CUSTOMER_EXPORT, PRIVATE_CUSTOMER_INDEX_FILE, PRIVATE_INTERNAL_EXPORT, PRIVATE_INTERNAL_INDEX_FILE, parsePrivateIndexIds,
} from '../scripts/lib/feature-index.mjs';
import { renderFeatureIndices } from '../scripts/gen-feature-index.mjs';
import { featureTier, loadTierManifest } from '../scripts/_workspace-lib.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SCRIPT = join(ROOT, 'scripts/gen-feature-index.mjs');

// ---------------------------------------------------------------------------------------------
// Private indices (plan-2674 P2): customer + internal from tier-manifest.json
// ---------------------------------------------------------------------------------------------

const PRIVATE = resolve(ROOT, '..', 'realvirtual-WebViewer-Private~');
const HAS_PRIVATE = existsSync(join(PRIVATE, 'tier-manifest.json'));
const readPrivate = (rel: string) => readFileSync(join(PRIVATE, rel), 'utf8');
/** The internal registrations that used to be a hand list in internal-plugins.ts (F4). */
const SEVEN_INTERNAL = ['cad-live', 'agents', 'omniverse', 'aml-attributes', 'aml-import', 'demo-welcome', 'physics2d'];

describe.skipIf(!HAS_PRIVATE)('private indices are current and partition the manifest (9.1, 9.4a)', () => {
  it('both generated files equal the generator output', () => {
    const outs = renderFeatureIndices(ROOT, PRIVATE);
    for (const rel of [PRIVATE_CUSTOMER_INDEX_FILE, PRIVATE_INTERNAL_INDEX_FILE]) {
      const out = outs.find((o) => o.rel === rel)!;
      expect(readPrivate(rel).replace(/\r\n/g, '\n'), rel).toBe(out.text);
    }
  });

  it('customer = exactly commercial, internal = exactly restricted + internal; disjoint and complete (SOL R2 #1)', () => {
    const manifest = loadTierManifest(PRIVATE);
    const ids = Object.keys(manifest.registrations);
    const customer = parsePrivateIndexIds(readPrivate(PRIVATE_CUSTOMER_INDEX_FILE), PRIVATE_CUSTOMER_EXPORT);
    const internal = parsePrivateIndexIds(readPrivate(PRIVATE_INTERNAL_INDEX_FILE), PRIVATE_INTERNAL_EXPORT);
    expect(customer).toEqual(ids.filter((id) => featureTier(manifest, id) === 'commercial'));
    expect(internal).toEqual(ids.filter((id) => ['restricted', 'internal'].includes(featureTier(manifest, id))));
    expect(customer.filter((id) => internal.includes(id))).toEqual([]);
    expect([...customer, ...internal].sort()).toEqual([...ids].sort());
    for (const id of SEVEN_INTERNAL) {
      expect(internal, id).toContain(id);
      expect(customer, id).not.toContain(id);
    }
    expect(internal).toHaveLength(8); // plan-2700: the seven base entries plus design-lab (internal, development: dev server only).
  });

  it('an internal entry in the customer index turns --check red and names it', () => {
    const root = mkdtempSync(join(tmpdir(), 'feature-index-private-'));
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'tier-manifest.json'), readPrivate('tier-manifest.json'));
      for (const out of renderFeatureIndices(ROOT, root).filter((o) => o.root === root)) writeFileSync(join(root, out.rel), out.text);
      const run = () => spawnSync(process.execPath, [SCRIPT, '--private', root, '--check'], { encoding: 'utf8' });
      expect(run().status, run().stderr).toBe(0);
      const customer = readFileSync(join(root, PRIVATE_CUSTOMER_INDEX_FILE), 'utf8');
      writeFileSync(join(root, PRIVATE_CUSTOMER_INDEX_FILE), customer.replace('\n];', "\n  ['cad-live', () => import('./features/cad-live.register')],\n];"));
      const red = run();
      expect(red.status).toBe(1);
      expect(red.stderr).toContain('lists cad-live, which is not a customer registration of tier-manifest.json');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Private (plan-2674 P2): recorded on Private origin/main 7ce98b7b (src/private-plugins.ts
// useFeature calls, src/internal-plugins.ts registerInternalPlugins body). Immutable, see above.
// ---------------------------------------------------------------------------------------------

const BASE_PRIVATE_CUSTOMER: readonly string[] = Object.freeze([
  'collision-kernel', 'embed-pro', 'pack-pattern', 'tracking', 'asset-editor', 'parametric-blueprint', 'diagnostics', 'ai-prompt',
  'step-import', 'iges-import', 'jt-import', 'xt-import', 'inventor-import', 'usd-import', 'simready-import', 'asset-attribution',
  'simready-editor-import', 'usd-export', 'mesh-export', 'usd-record-animation', 'fbx-import', 'dxf-import', 'onshape-import',
  'asset-manager-import', 'ik-solver', 'robot-program-export', 'smooth-motion', 'path-blend', 'robot-tool-tcp', 'robot-tool-change',
  // plan-2742 P1a: signal-display (Commercial, D15)
  'signal-display',
  'motion-trail', 'kinematic-mechanism', 'mechanism-live-forces', 'mechanism-planner', 'machining', 'collision-derive', 'bag-forming',
  'training', 'training-faults', 'plc', 'physics', 'mujoco', 'feature-matrix', 'cinematic-render', 'video-record-ui', 'virtual-camera',
  'stereo', 'display-wall', 'flystick', 'raytraced-render', 'solidcraft-sync', 'maintenance-runtime', 'des-experiments', 'share-decrypt',
]);
/** Internal tier on the base: cad-live without await, the others awaited, in this order. */
const BASE_PRIVATE_INTERNAL: ReadonlyArray<readonly [string, boolean]> = Object.freeze([
  ['cad-live', true], ['agents', false], ['omniverse', false], ['aml-attributes', false], ['aml-import', false],
  ['demo-welcome', false], ['physics2d', false],
  ['design-lab', false], // plan-2700: design-lab (internal, development: dev server only)
] as const);


describe.skipIf(!HAS_PRIVATE)('private index order = recorded hand order (D3, D9)', () => {
  it('customer index = the 55 base calls, in order', () => {
    expect(parsePrivateIndexIds(readPrivate(PRIVATE_CUSTOMER_INDEX_FILE), PRIVATE_CUSTOMER_EXPORT)).toEqual(BASE_PRIVATE_CUSTOMER);
  });

  it('internal index = the 8 base calls, in order, cad-live without await', () => {
    const text = readPrivate(PRIVATE_INTERNAL_INDEX_FILE).replace(/\r\n/g, '\n');
    expect(parsePrivateIndexIds(text, PRIVATE_INTERNAL_EXPORT)).toEqual(BASE_PRIVATE_INTERNAL.map(([id]) => id));
    for (const [id, sync] of BASE_PRIVATE_INTERNAL) {
      expect(new RegExp(`^ {2}\\['${id}', \\w+${sync ? ', true' : ''}\\],$`, 'm').test(text), id).toBe(true);
    }
  });

  it('special forms are kept: plc gets the gated internal body, physics2d follows physics', () => {
    const customer = readPrivate(PRIVATE_CUSTOMER_INDEX_FILE);
    expect(customer).toMatch(/\['plc', async \(\) => \{[\s\S]*?adapter\.register\(target, __RV_INTERNAL__ \? \(\) => import\('\.\/features\/plc\.internal-body'\) : undefined\)/);
    expect(customer.match(/internal-body/g)).toHaveLength(1);
    const manifest = loadTierManifest(PRIVATE);
    const order = Object.keys(manifest.registrations);
    expect(order.indexOf('physics2d')).toBeGreaterThan(order.indexOf('physics'));
    expect(manifest.registrations.physics2d.after).toEqual(['physics']);
  });
});

describe.skipIf(!HAS_PRIVATE)('private load plan (9.5b)', () => {
  it('private build: serial, and a failing import or register stops no later entry', async () => {
    const { runCustomerFeatures } = await import('../../realvirtual-WebViewer-Private~/src/private-plugins');
    const log: string[] = [];
    let running = 0;
    const adapter = (id: string, fail?: 'import' | 'register') => async () => {
      log.push(`import ${id}`);
      if (fail === 'import') throw new Error(`import ${id}`);
      return { register: async () => {
        running++;
        expect(running).toBe(1);
        await Promise.resolve();
        log.push(`register ${id}`);
        running--;
        if (fail === 'register') throw new Error(`register ${id}`);
      } };
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runCustomerFeatures({} as never, [['a', adapter('a', 'import')], ['b', adapter('b', 'register')], ['c', adapter('c')]]);
    expect(log).toEqual(['import a', 'import b', 'register b', 'import c', 'register c']);
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });

  it('internal tier: sync entries are not awaited, a throwing entry stops no later one', async () => {
    vi.doMock('../../realvirtual-WebViewer-Private~/src/internal-plugins.generated', () => ({ INTERNAL_FEATURES: [] }));
    const { registerInternalPlugins } = await import('../../realvirtual-WebViewer-Private~/src/internal-plugins');
    const log: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await registerInternalPlugins({} as never, [
      ['s', () => { log.push('s'); return new Promise(() => {}); }, true],
      ['t', () => { log.push('t'); throw new Error('t'); }],
      ['u', async () => { log.push('u'); }],
    ]);
    expect(log).toEqual(['s', 't', 'u']);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
    vi.doUnmock('../../realvirtual-WebViewer-Private~/src/internal-plugins.generated');
  });
});
