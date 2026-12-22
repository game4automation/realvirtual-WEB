// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '../src/core/engine/rv-zone';
import { ComponentSection } from '../src/core/hmi/rv-component-section';

afterEach(cleanup);

describe('Zone DetectWindow visibility', () => {
  it.each([undefined, 'Overlap', 'AtStop'])('filters seeded and stored rows for DetectMode %s', mode => {
    const onFieldEdit = vi.fn();
    const data: Record<string, unknown> = mode === undefined ? {} : { DetectMode: mode };
    const section = () => <ComponentSection nodePath="Zone" componentType="Zone" data={data}
      consumedOnly overriddenFields={new Set()} viewer={null} signalStore={null}
      onFieldEdit={onFieldEdit} onFieldReset={() => {}} onResetComponent={() => {}} />;
    const { rerender } = render(section());
    expect(screen.queryByText('Detect window') !== null).toBe(mode === 'AtStop');
    expect(data).not.toHaveProperty('DetectWindow');
    data.DetectWindow = 20;
    // A new data reference makes the section recompute its filtered rows.
    rerender(<ComponentSection nodePath="Zone" componentType="Zone" data={{ ...data }}
      consumedOnly overriddenFields={new Set()} viewer={null} signalStore={null}
      onFieldEdit={onFieldEdit} onFieldReset={() => {}} onResetComponent={() => {}} />);
    expect(screen.queryByText('Detect window') !== null).toBe(mode === 'AtStop');
    expect(onFieldEdit).not.toHaveBeenCalled();
  });
});
