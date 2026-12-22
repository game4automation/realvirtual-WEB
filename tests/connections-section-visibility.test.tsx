// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { ConnectionsSection } from '../src/core/hmi/rv-connections-section';
import { registerCapabilities, usesConnectionsOf } from '../src/core/engine/rv-component-registry';
import { getConnectionSystem } from '../src/core/engine/rv-connection-registry';

afterEach(() => { cleanup(); getConnectionSystem().clearModel(); });

function inspect(componentType = 'ConnectionVisibilityPlain') {
  const node = new Object3D();
  node.userData.realvirtual = { [componentType]: {} };
  const viewer = { registry: { getNode: () => node } } as unknown as RVViewer;
  return render(<ConnectionsSection viewer={viewer} nodePath="Source" />);
}

describe('Connections section visibility', () => {
  it('hides an empty section without connection usage', () => {
    inspect();
    expect(screen.queryByText('CONNECTIONS')).toBeNull();
  });

  it('shows an empty section for a declared capability, including deduplicated keys', () => {
    registerCapabilities('ConnectionVisibilityUser', { usesConnections: true });
    inspect('ConnectionVisibilityUser_1');
    expect(screen.getByText('CONNECTIONS')).toBeTruthy();
  });

  it('defaults to false and respects exact capability overrides', () => {
    expect(usesConnectionsOf('ConnectionVisibilityUnknown')).toBe(false);
    registerCapabilities('ConnectionVisibilityBase', { usesConnections: true });
    registerCapabilities('ConnectionVisibilityBase_1', { usesConnections: false });
    expect(usesConnectionsOf('ConnectionVisibilityBase_1')).toBe(false);
    expect(usesConnectionsOf('ConnectionVisibilityBase_2')).toBe(true);
  });

  it.each(['in', 'out'])('shows an existing %s edge and hides again after removal', (direction) => {
    inspect();
    act(() => getConnectionSystem().addConnection({
      id: 'visibility-edge', type: 'StopOnExit',
      source: direction === 'out' ? 'Source' : 'Other',
      target: direction === 'in' ? 'Source' : 'Other',
    }));
    expect(screen.getByText('CONNECTIONS (1)')).toBeTruthy();
    act(() => getConnectionSystem().removeConnection('visibility-edge'));
    expect(screen.queryByText(/CONNECTIONS/)).toBeNull();
  });
});
