// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { CommandRegistry, type CommandContext } from '../../src/core/hmi/rv-command-registry';
import { ensureDiagnoseCommandsRegistered } from '../../src/core/diagnostics/diagnose-command-descriptors';
import { setWiringSnapshot } from '../../src/core/connect/rv-wiring-explain';

afterEach(() => setWiringSnapshot(null));

function setup(inDes = true) {
  const a = new Object3D(); a.name = 'A';
  const b = new Object3D(); b.name = 'B'; b.position.set(3, 0, 0);
  const scene = new Object3D(); scene.add(a, b);
  const viewer = {
    simulationKernel: { desControl: () => (inDes ? ({}) : null) },
    registry: { findNodeForUser: (p: string) => ({ A: a, B: b }[p] ? { node: ({ A: a, B: b } as Record<string, Object3D>)[p] } : null) },
  } as unknown as CommandContext['viewer'];
  const registry = new CommandRegistry();
  ensureDiagnoseCommandsRegistered(registry);
  const run = (args: object) => registry.execute('des.wiring', args, { origin: 'mcp', viewer });
  return { a, b, registry, run };
}

describe('des.wiring command', () => {
  it('is a read-only command with a schema, so web_query reaches it and no undo or macro line exists', () => {
    const { registry } = setup();
    const d = registry.get('des.wiring')!;
    expect(d.readOnly).toBe(true);
    expect(d.argsSchema).toEqual({ component: 'string' });
    expect((d as { macro?: unknown }).macro).toBeUndefined();
    expect((d as { toolClass?: unknown }).toolClass).toBeUndefined();
  });

  it('explains a bound component through findNodeForUser, with the beyond-radius reason', async () => {
    const { a, b, run } = setup();
    setWiringSnapshot({
      connectables: [a, b].map((root) => ({ root, kind: 'conveyor', connectionType: 'material-flow' })),
      registry: null, links: [], sinkLinks: [],
    });
    const r = await run({ component: 'A' });
    expect(r).toMatchObject({ ok: true, value: { component: 'A', kind: 'conveyor', links: [] } });
    if (!r.ok) throw new Error(r.reason);
    expect((r.value as { reasons: { code: string }[] }).reasons.map((x) => x.code)).toContain('beyond-radius');
  });

  it('refuses a missing argument, an unknown node, an unbound node and a missing pass', async () => {
    const { a, run } = setup();
    expect((await run({})).ok).toBe(false);
    setWiringSnapshot({ connectables: [{ root: a, kind: 'conveyor', connectionType: 'material-flow' }], registry: null, links: [], sinkLinks: [] });
    expect((await run({ component: 'Nope' })).ok).toBe(false);
    expect((await run({ component: 'B' })).ok).toBe(false);
    setWiringSnapshot(null);
    expect((await run({ component: 'A' })).ok).toBe(false);
  });

  it('is unavailable outside DES mode', async () => {
    const { run } = setup(false);
    expect((await run({ component: 'A' })).ok).toBe(false);
  });
});

describe('des.wiring resolves a placement name to its DES component', () => {
  function placed(registryHit: 'placement' | 'none') {
    const placement = new Object3D(); placement.name = 'Turntable';
    const inner = new Object3D(); inner.name = 'Turntable'; placement.add(inner);
    const other = new Object3D(); other.name = 'PalletSink'; const otherInner = new Object3D(); otherInner.name = 'PalletSink'; other.add(otherInner);
    const paths = new Map<Object3D, string>([[placement, 'Turntable'], [inner, 'Turntable/Turntable'], [other, 'PalletSink'], [otherInner, 'PalletSink/PalletSink']]);
    const viewer = {
      simulationKernel: { desControl: () => ({ statistics: () => ({ components: [{ path: 'Turntable/Turntable' }, { path: 'PalletSink/PalletSink' }] }) }) },
      registry: {
        findNodeForUser: () => (registryHit === 'placement' ? { node: placement } : null),
        getPathForNode: (n: Object3D) => paths.get(n) ?? null,
        getNodeExact: (path: string) => [...paths].find(([, p]) => p === path)?.[0] ?? null,
      },
    } as unknown as CommandContext['viewer'];
    const registry = new CommandRegistry();
    ensureDiagnoseCommandsRegistered(registry);
    setWiringSnapshot({ connectables: [inner, otherInner].map((root) => ({ root, kind: 'conveyor', connectionType: 'material-flow' })), registry: null, links: [], sinkLinks: [] });
    return (component: string) => registry.execute('des.wiring', { component }, { origin: 'mcp', viewer });
  }

  it('explains the inner component when the registry answers the placement', async () => {
    expect(await placed('placement')('Turntable')).toMatchObject({ ok: true, value: { component: 'Turntable' } });
  });

  it('explains the inner component when the registry finds nothing (ambiguous name)', async () => {
    expect(await placed('none')('PalletSink')).toMatchObject({ ok: true });
  });
});
