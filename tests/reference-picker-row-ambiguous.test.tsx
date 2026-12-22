// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * reference-picker-row-ambiguous.test.tsx — plan-765 9.7 (UI half).
 *
 * Two sibling nodes with the same authored name (`Sep/Pin`, `Sep/Pin` — the
 * second loads as `Pin_1`, stamped `Pin`) share one authored path, so a
 * reference cannot address either of them. The picker lists the path once,
 * DISABLED, with the reason in its tooltip — and never writes it.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { ReferencePickerRow } from '../src/core/hmi/ReferencePickerRow';

function child(parent: Object3D, name: string, extras?: Record<string, unknown>): Object3D {
  const n = new Object3D();
  n.name = name;
  if (extras) n.userData.realvirtual = extras;
  parent.add(n);
  return n;
}

/** Cell / Sep / Pin + Pin_1 (stamped `Pin`), both Sensors; Cell / Belt a unique Sensor; Cell / Step the owner. */
function makeViewer(): RVViewer {
  const root = new Object3D();
  root.name = 'Cell';
  const sep = child(root, 'Sep');
  const a = child(sep, 'Pin', { Sensor: {} });
  const b = child(sep, 'Pin_1', { Sensor: {} });
  b.userData._rvOrigName = 'Pin';
  const belt = child(root, 'Belt', { Sensor: {} });
  const step = child(root, 'Step', { LogicStep_WaitForSensor: {} });
  const entries: Array<[string, Object3D]> = [
    ['Cell/Sep/Pin', a], ['Cell/Sep/Pin_1', b], ['Cell/Belt', belt], ['Cell/Step', step],
  ];
  return {
    currentModelRoot: root,
    registry: {
      forEachNode: (cb: (p: string, n: Object3D) => void) => entries.forEach(([p, n]) => cb(p, n)),
      getNode: (p: string) => entries.find(([q]) => q === p)?.[1] ?? null,
    },
  } as unknown as RVViewer;
}

afterEach(cleanup);

describe('plan-765 9.7 — ReferencePickerRow refuses an ambiguous authored path', () => {
  it('renders the shared sibling path once, disabled, with the reason as title; a normal path stays pickable', async () => {
    const onEdit = vi.fn();
    render(
      <ReferencePickerRow
        fieldName="Sensor"
        value={null}
        target={{ kind: 'component', componentType: 'Sensor' }}
        viewer={makeViewer()}
        nodePath="Cell/Step"
        onEdit={onEdit}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Sensor: choose Sensor' }));
    await screen.findByRole('listbox');
    const listbox = screen.getByRole('listbox');

    const pins = within(listbox).getAllByRole('option').filter((o) => o.getAttribute('aria-label')?.replace(/^Use /, '') === 'Pin');
    expect(pins).toHaveLength(1);
    const pin = pins[0];
    expect(pin.getAttribute('aria-disabled')).toBe('true');
    expect(pin.getAttribute('title')).toBe(
      'Sep/Pin: 2 siblings share this name — not addressable by path; rename one in the source',
    );

    const belt = within(listbox).getAllByRole('option').find((o) => o.getAttribute('aria-label')?.replace(/^Use /, '') === 'Belt')!;
    expect(belt.getAttribute('aria-disabled')).not.toBe('true');
    expect(belt.getAttribute('title')).toBe('Belt');

    // Clicking the disabled row writes nothing; the normal row writes its path.
    fireEvent.click(pin);
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.click(belt);
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onEdit.mock.calls[0][0]).toEqual({ type: 'ComponentReference', path: 'Belt', componentType: 'Sensor' });
  });
});

// plan-2410 P3: schema-driven unions use the same shared input and refusal.
import { referenceTargetOf } from '../src/core/hmi/rv-reference-field';
import { RV_CARRIED_ROOT_KEYS_KEY } from '../src/core/engine/rv-carried-root-keys';

it.each([['MotionGroup', 'Kinematics'], ['IKPath', 'RobotIK'], ['ExternalAxis', 'Robot']])(
  'offers RobotIK and occupied AssetSocket and refuses a wrong current type (%s.%s)', async (component, field) => {
    const root = new Object3D(); root.name = 'Cell';
    const robot = child(root, 'Robot', { RobotIK: {} });
    const mount = child(root, 'Mount', { AssetSocket: {}, RobotIK: {} });
    mount.userData[RV_CARRIED_ROOT_KEYS_KEY] = ['RobotIK'];
    const wrong = child(root, 'Wrong', { Drive: {} });
    const owner = child(root, 'Owner', { [component]: {} });
    const nodes = [robot, mount, wrong, owner];
    const viewer = { currentModelRoot: root, registry: {
      forEachNode: (cb: (p: string, n: Object3D) => void) => nodes.forEach(n => cb(`Cell/${n.name}`, n)),
      getNode: (path: string) => nodes.find(n => `Cell/${n.name}` === path) ?? null,
      readStoredRef: () => ({ status: 'unresolved', reason: 'missing' }),
    } } as unknown as RVViewer;
    const onEdit = vi.fn();
    render(<ReferencePickerRow fieldName={field} value={{ type: 'ComponentReference', path: 'Wrong', componentType: 'Drive' }}
      target={referenceTargetOf(component, field)!} viewer={viewer} nodePath="Cell/Owner" onEdit={onEdit} />);
    fireEvent.click(screen.getByRole('button', { name: `${field}: choose RobotIK or AssetSocket` }));
    await screen.findByRole('listbox');
    let options = within(screen.getByRole('listbox')).getAllByRole('option');
    // A kept invalid stored value stays visible, but the input refuses it.
    fireEvent.click(options.find(o => o.getAttribute('aria-label')?.replace(/^Use /, '') === 'Wrong')!);
    expect(onEdit).not.toHaveBeenCalled();
    if (!screen.queryByRole('listbox')) fireEvent.click(screen.getByRole('button', { name: `${field}: choose RobotIK or AssetSocket` }));
    await screen.findByRole('listbox');
    options = within(screen.getByRole('listbox')).getAllByRole('option');
    fireEvent.click(options.find(o => o.getAttribute('aria-label')?.replace(/^Use /, '') === 'Mount')!);
    expect(onEdit).toHaveBeenLastCalledWith({ type: 'ComponentReference', path: 'Mount', componentType: 'AssetSocket' });
    fireEvent.click(screen.getByRole('button', { name: `${field}: choose RobotIK or AssetSocket` }));
    await screen.findByRole('listbox');
    fireEvent.click(within(screen.getByRole('listbox')).getAllByRole('option').find(o => o.getAttribute('aria-label')?.replace(/^Use /, '') === 'Robot')!);
    expect(onEdit).toHaveBeenLastCalledWith({ type: 'ComponentReference', path: 'Robot', componentType: 'RobotIK' });
  },
);
