// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// LOP #915: the hover menu / context toolbar host must be mounted for every provider that docks
// through registerHoverMenu, even when another provider docked on the registry directly first.
import { describe, expect, it } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { hoverMenuFor, type HoverMenuEntry } from '../src/core/hmi/hover-menu-registry';
import { registerHoverMenu } from '../src/core/hmi/register-hover-menu';

const entry: HoverMenuEntry = { id: 'home', label: 'Home', icon: () => null, appliesTo: () => true,
  command: { id: 'ik.robot.goTo', args: () => ({}) } };
const viewer = () => ({ uiRegistry: new UIPluginRegistry() }) as unknown as RVViewer;
const hosts = (v: RVViewer) => v.uiRegistry.getSlotComponents('overlay').filter(e => e.pluginId === 'object-hover-menu').length;

describe('registerHoverMenu host slot (LOP #915)', () => {
  it('mounts the host although a provider registered directly on the registry first', () => {
    const v = viewer();
    const offDirect = hoverMenuFor(v).register('plc-point-name', [entry]); // Commercial PLC docks here, no host
    expect(hosts(v)).toBe(0);
    const offRobot = registerHoverMenu(v, 'robot-quick-program', [entry]);
    expect(hosts(v)).toBe(1);
    offRobot(); // the direct provider still holds entries: the host stays
    expect(hosts(v)).toBe(1);
    offDirect();
  });

  it('remounts after a model clear released every wrapper provider, and releases at size 0', () => {
    const v = viewer();
    const offDirect = hoverMenuFor(v).register('plc-point-name', [entry]);
    let offRobot = registerHoverMenu(v, 'robot-quick-program', [entry]);
    offDirect(); offRobot(); // registry empty -> host released
    expect(hosts(v)).toBe(0);
    hoverMenuFor(v).register('plc-point-name', [entry]);
    offRobot = registerHoverMenu(v, 'robot-quick-program', [entry]); // next model-loaded
    expect(hosts(v)).toBe(1);
    const offJog = registerHoverMenu(v, 'robot-jog', [entry]);
    expect(hosts(v)).toBe(1);
    offJog(); offRobot();
  });
});
