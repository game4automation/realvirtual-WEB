// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { pointKindRig } from './helpers/point-kind-rig';
import { ikEditStore } from '../src/core/hmi/ik-edit-store';
import { popoverContentRegistry } from '../src/core/hmi/popover-store';
import '../src/core/hmi/IKTargetQuickEdit';
vi.mock('../src/hooks/use-viewer', () => ({ useOptionalViewer: () => null }));
afterEach(() => { cleanup(); ikEditStore.clear(); vi.unstubAllGlobals(); });
it('keeps the pose shell and renders declarative adapter fields without path fields', () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']);
  const r = pointKindRig();
  try {
    r.selectPoint(); const Content = popoverContentRegistry.get('ik-target')!; render(<Content />);
    expect(screen.getByText('Published pose')).toBeTruthy(); expect(screen.getByText('ready')).toBeTruthy();
    expect(screen.getByLabelText('Pos (mm) X')).toBeTruthy();
    expect(screen.queryByText('Interpolation')).toBeNull(); expect(screen.queryByText('+ before')).toBeNull();
  } finally { r.dispose(); }
});
