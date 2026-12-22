// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '../src/core/engine/rv-scene-loader';
import { RVCollisionRole } from '../src/core/engine/rv-collision-role';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { makeInlineSlotFixture } from './_inline-slot-fixture';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('shows Override only with an active provider, and preserves a stored Community value read-only with the commercial notice', async () => {
  const f = makeInlineSlotFixture({ withManager: false });
  let declared = true;
  const manager = { candidateProvider: null as object | null };
  Object.assign(f.viewer, { features: { isDeclared: () => declared }, collisionManager: manager, on: () => () => {} });
  const data: Record<string, unknown> = { CollisionRole: 'Robot' };
  f.node.userData.realvirtual = { CollisionRole: data };
  f.registry.register('CollisionRole', f.nodePath, new RVCollisionRole(f.node));
  const edit = vi.fn(), reset = vi.fn();
  const section = (readOnlyLive = false) => <ComponentSection nodePath={f.nodePath} componentType="CollisionRole"
    data={{ ...data }} overriddenFields={new Set()} consumedOnly viewer={f.viewer} signalStore={f.store}
    readOnlyLive={readOnlyLive} onFieldEdit={edit} onFieldReset={reset} onResetComponent={reset} />;
  const { rerender } = render(section());
  expect(screen.queryByRole('combobox', { name: 'Collision override' })).toBeNull();
  manager.candidateProvider = {}; rerender(section());
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Collision override' }).getAttribute('aria-disabled')).not.toBe('true'));
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Collision override' }));
  fireEvent.click(await screen.findByRole('option', { name: 'IntendedContact' }));
  expect(edit).toHaveBeenCalledWith('Override', 'IntendedContact');
  expect(screen.getByText('Takes effect at the next collision tick.')).toBeTruthy();
  rerender(section(true));
  expect(screen.queryByRole('combobox', { name: 'Collision override' })).toBeNull();
  data.Override = 'ProtectionZone'; manager.candidateProvider = null; rerender(section());
  expect(screen.queryByRole('combobox', { name: 'Collision override' })).toBeNull();

  declared = false; rerender(section());
  const field = await screen.findByRole('combobox', { name: 'Collision override' });
  expect(field.getAttribute('aria-disabled')).toBe('true'); expect(field.textContent).toContain('ProtectionZone');
  edit.mockClear(); fireEvent.keyDown(field, { key: 'ArrowDown' });
  expect(screen.queryByRole('listbox')).toBeNull(); expect(edit).not.toHaveBeenCalled(); expect(reset).not.toHaveBeenCalled();
  expect(screen.getByText('Collision overrides are available in realvirtual Commercial.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Compare editions' }));
  expect(screen.getByTestId('commercial-feature-notice')).toBeTruthy();
  expect(screen.getByTestId('commercial-feature-demo')).toBeTruthy();
  expect(data.Override).toBe('ProtectionZone');
  cleanup(); delete data.Override;
  render(section());
  expect(screen.queryByRole('combobox', { name: 'Collision override' })).toBeNull();
});
