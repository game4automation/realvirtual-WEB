// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * ReferenceDisplay must render every stored reference form without throwing:
 * a plain node reference carries no componentType (Transform / GameObject
 * fields, KinematicJoint.BodyA/BodyB, WebVisibility.AdditionalTargets), and a
 * web-saved reference is address-form without a path (plan-769). Either one
 * used to crash the whole HMI root through `componentType.split`.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { ReferenceDisplay } from '../src/core/hmi/rv-reference-display';

afterEach(() => cleanup());

describe('ReferenceDisplay with untyped and address-form references', () => {
  it('renders a node reference without componentType', () => {
    const value = { type: 'ComponentReference', path: 'Delta/MainLink1' } as unknown as
      Parameters<typeof ReferenceDisplay>[0]['value'];
    render(<ReferenceDisplay value={value} viewer={null} signalStore={null} />);
    expect(screen.getByText('MainLink1')).toBeTruthy();
  });

  it('renders an address-form reference without path and componentType', () => {
    const value = { type: 'ComponentReference', address: '#3f2a' } as unknown as
      Parameters<typeof ReferenceDisplay>[0]['value'];
    render(<ReferenceDisplay value={value} viewer={null} signalStore={null} />);
    expect(screen.getByText('#3f2a')).toBeTruthy();
  });
});
