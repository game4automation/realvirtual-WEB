// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * `drive.jog` (inspector Jog − / Jog +, MCP `web_drive_jog`) only sets the
 * drive's jog flags — the simulation step moves the axis. In a mode that
 * detaches the runtime (the asset editor while authoring) nothing steps, so the
 * click used to do nothing at all. The command now answers with a reason, which
 * the inspector shows as the disabled button's tooltip and MCP returns as the
 * error. Superseded 2026-11-27 (plan-2459 J1): a paused runtime refuses the jog
 * with a reason instead of arming it to move on resume.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { Object3D } from 'three';
import { RVDrive } from '../src/core/engine/rv-drive';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSimCommandsRegistered, JOG_NEEDS_RUNTIME } from '../src/plugins/sim-controller/sim-commands';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

function viewerWith(attached: boolean | undefined): RVViewer {
  const runtime = attached === undefined ? undefined : { isAttached: attached, isPaused: false };
  const node = new Object3D(); node.name = 'Axis';
  const drive = new RVDrive(node); drive.initDrive();
  const registry = new NodeRegistry();
  registry.registerNode('Axis', node); registry.register('Drive', 'Axis', drive);
  return { drives: [drive], registry, runtime } as unknown as RVViewer;
}

describe('drive.jog — detached runtime', () => {
  beforeAll(() => { ensureSimCommandsRegistered(); });

  it('is refused with JOG_NEEDS_RUNTIME in UI and MCP while the runtime is detached', async () => {
    const viewer = viewerWith(false), args = { name: 'Axis', forward: true };
    expect(commandRegistry.enabled('drive.jog', args, viewer))
      .toEqual({ reason: JOG_NEEDS_RUNTIME });
    expect(await commandRegistry.execute('drive.jog', args, { viewer, origin: 'ui' }))
      .toMatchObject({ ok: false, kind: 'disabled', reason: JOG_NEEDS_RUNTIME });
    expect(JSON.parse(await new McpCommandTools(() => viewer).webExecute('drive.jog', JSON.stringify(args))))
      .toMatchObject({ ok: false, kind: 'disabled', error: JOG_NEEDS_RUNTIME });
  });

  it('is enabled while the runtime is attached', () => {
    expect(commandRegistry.enabled('drive.jog', { name: 'Axis', forward: true }, viewerWith(true))).toBe(true);
  });

  it('a viewer without a runtime object is refused during early loading', () => {
    expect(commandRegistry.enabled('drive.jog', { name: 'Axis', forward: true }, viewerWith(undefined)))
      .toEqual({ reason: JOG_NEEDS_RUNTIME });
  });

  it('an unknown drive still reports the drive, not the runtime', () => {
    const r = commandRegistry.enabled('drive.jog', { name: 'Nope', forward: true }, viewerWith(false));
    expect(r).toEqual({ reason: 'Drive "Nope" not found' });
  });
});
