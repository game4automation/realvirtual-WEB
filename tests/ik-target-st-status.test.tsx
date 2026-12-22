// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Object3D } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { registerIKPointBindingProvider, notifyIKPointBindingChanged } from '../src/core/engine/rv-ik-point-binding';
import { STBindingRow } from '../src/core/hmi/IKTargetQuickEdit';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import type { RVViewer } from '../src/core/rv-viewer';

// plan-2527: the point binding provider registers only where robot.pointBinding is released (dev/beta audience).
Object.defineProperty(globalThis, '__RV_RELEASED_GATES__', { value: ['robot.pointBinding'], configurable: true, writable: true });

const offs: Array<() => void> = [];
afterEach(() => { cleanup(); offs.splice(0).reverse().forEach(off => off()); vi.restoreAllMocks(); });
describe('point window ST status', () => {
  it('shows bound/diagnostic status and permits the open command while the inspector is read-only', async () => {
    const node = new Object3D(), registry = new NodeRegistry();
    setNodeId(node, 'point'); registry.registerNode('Cell/Point', node); registry.registerNodeId(node, '');
    let status = { variable: 'P_Pick', group: 'Arm', diagnostic: undefined as string | undefined };
    offs.push(registerIKPointBindingProvider({ robot: () => null, status: (r, n) => r === registry && n === node ? status : null }));
    offs.push(setViewLockPolicy({ readOnlyInspector: true }));
    const viewer = { registry } as RVViewer;
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: { applied: [] } });
    render(<RVViewerProvider value={viewer}><STBindingRow path="Cell/Point" /></RVViewerProvider>);
    expect(screen.getByText('ST: P_Pick · bound')).not.toBeNull();
    const button = screen.getByRole('button', { name: 'Open ST binding: P_Pick' });
    expect(button.hasAttribute('disabled')).toBe(false); fireEvent.click(button);
    expect(execute).toHaveBeenCalledWith('ik.target.openStBinding', { target: '#point' }, { viewer, origin: 'ui' });
    act(() => { status = { ...status, diagnostic: 'Choose a MotionGroup.' }; notifyIKPointBindingChanged(); });
    expect(screen.getByText('ST: P_Pick · Choose a MotionGroup.')).not.toBeNull();
    fireEvent.mouseOver(screen.getByRole('button'));
    expect((await screen.findByRole('tooltip')).textContent).toContain('does not re-solve the stored joint angles');
  });
  it('updates for undo/removal and a document switch without retaining the previous binding', () => {
    const node = new Object3D(), registry = new NodeRegistry(); registry.registerNode('Cell/Point', node);
    let present = true;
    offs.push(registerIKPointBindingProvider({ robot: () => null, status: (r, n) => present && r === registry && n === node ? { variable: 'P_A', group: '' } : null }));
    const viewer = { registry } as RVViewer;
    const ui = render(<RVViewerProvider value={viewer}><STBindingRow path="Cell/Point" /></RVViewerProvider>);
    expect(screen.getByText('ST: P_A · bound')).not.toBeNull();
    act(() => { present = false; notifyIKPointBindingChanged(); }); expect(screen.queryByText(/ST:/)).toBeNull();
    act(() => { present = true; notifyIKPointBindingChanged(); });
    expect(screen.getByText('ST: P_A · bound')).not.toBeNull();
    viewer.registry = new NodeRegistry();
    ui.rerender(<RVViewerProvider value={viewer}><STBindingRow path="Cell/Point" /></RVViewerProvider>);
    expect(screen.queryByText(/ST:/)).toBeNull();
  });
});
