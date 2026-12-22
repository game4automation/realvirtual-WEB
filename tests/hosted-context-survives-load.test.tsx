// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * The `hosted` / `embedded` contexts say where the app runs. Boot sets them once; a model
 * load clears the dynamic contexts as a safety net and used to clear these two with them,
 * so a hosted customer link opened the welcome dialog after its start document had loaded
 * (Festo hosted link, 2026-11-18). They must survive every model load.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import {
  activateContext,
  getActiveContexts,
  isContextActive,
  resetDynamicContexts,
  setBootContext,
  useUIVisible,
} from '../src/core/hmi/ui-context-store';
import {
  WELCOME_AUTO_OPEN_UI_ELEMENT_ID,
  WELCOME_AUTO_OPEN_VISIBILITY_RULE,
} from '../src/core/hmi/welcome-modal-store';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';

/** The same question the logo badge asks before it opens the welcome dialog by itself. */
function AutoOpenProbe() {
  const allowed = useUIVisible(WELCOME_AUTO_OPEN_UI_ELEMENT_ID, WELCOME_AUTO_OPEN_VISIBILITY_RULE);
  return <span data-testid="auto-open">{allowed ? 'allowed' : 'suppressed'}</span>;
}

let handle: TestViewerHandle | null = null;

afterEach(() => {
  cleanup();
  handle?.dispose();
  handle = null;
  setBootContext('hosted', false);
  setBootContext('embedded', false);
  resetDynamicContexts();
});

describe('boot contexts survive a model load', () => {
  it('keeps hosted and embedded, clears a dynamic context, on resetDynamicContexts', () => {
    setBootContext('hosted', true);
    setBootContext('embedded', true);
    activateContext('fpv');

    resetDynamicContexts(['mode:hmi']);

    expect(isContextActive('hosted')).toBe(true);
    expect(isContextActive('embedded')).toBe(true);
    expect(isContextActive('mode:hmi')).toBe(true);
    expect(isContextActive('fpv')).toBe(false);
  });

  it('a boot context switched off is gone and stays gone', () => {
    setBootContext('hosted', true);
    setBootContext('hosted', false);
    resetDynamicContexts();
    expect(getActiveContexts().size).toBe(0);
  });

  it('after a model load in a hosted deploy the welcome dialog stays closed', async () => {
    handle = await createTestViewer('webgl');
    setBootContext('hosted', true);
    activateContext('fpv');
    render(<AutoOpenProbe />);
    expect(screen.getByTestId('auto-open').textContent).toBe('suppressed');

    // Every load starts by clearing the previous model; that is where the safety net runs.
    act(() => { handle!.viewer.clearModel(); });

    expect(isContextActive('fpv')).toBe(false);
    expect(isContextActive('hosted')).toBe(true);
    expect(screen.getByTestId('auto-open').textContent).toBe('suppressed');
  });

  it('without the hosted context the welcome dialog may still open by itself after a load', async () => {
    handle = await createTestViewer('webgl');
    render(<AutoOpenProbe />);
    act(() => { handle!.viewer.clearModel(); });
    expect(screen.getByTestId('auto-open').textContent).toBe('allowed');
  });
});
