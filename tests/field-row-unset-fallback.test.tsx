// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '../src/core/engine/rv-web-start-layout';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { getFieldDescriptor } from '../src/core/engine/rv-component-registry';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import * as ruleUi from '../src/core/hmi/rv-field-groups';

const loading = vi.hoisted(() => ({ publishRules: null as null | ((module: typeof ruleUi) => void) }));
// Control the actual section's ruleUi boundary, leaving rulesFor's loading fallback intact.
vi.mock('../src/core/hmi/rv-inspector-adapters', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/hmi/rv-inspector-adapters')>(),
  watchSection: (_root: unknown, rules: (module: typeof ruleUi) => void) => {
    loading.publishRules = rules;
    return () => { loading.publishRules = null; };
  },
}));
afterEach(() => { cleanup(); });

describe('non-RobotIK numeric sentinel display', () => {
  it.each([undefined, null, 0, 2])('preserves WebStartLayout.SpeedFactor=%s while rules load and after hydration', async value => {
    await ensureUiMeta();
    expect(getFieldDescriptor('WebStartLayout', 'SpeedFactor')).toMatchObject({ type: 'number', unsetValue: 0 });
    const data = { SpeedFactor: value }, onFieldEdit = vi.fn();
    render(<ComponentSection nodePath="Layout" componentType="WebStartLayout" data={data}
      overriddenFields={new Set()} consumedOnly viewer={null} signalStore={null}
      onFieldEdit={onFieldEdit} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />);
    await waitFor(() => expect(loading.publishRules).toBeTypeOf('function'));
    const input = screen.getByRole('textbox', { name: 'SpeedFactor' }) as HTMLInputElement;
    // An unlabeled sentinel must not opt into JogSpeed's descriptor-only reset/display fallback.
    expect(input.value).toBe(String(value));
    expect(input.placeholder).toBe('');
    fireEvent.blur(input);
    expect(onFieldEdit).not.toHaveBeenCalled();
    await act(async () => { loading.publishRules!(ruleUi); });
    // Loaded metadata retains the existing sentinel display for an explicitly stored zero.
    expect(input.value).toBe(value === 0 ? '' : String(value));
    expect(input.placeholder).toBe(value === 0 ? 'off' : '');
    expect(screen.queryByRole('button', { name: /Set SpeedFactor/ })).toBeNull();
    fireEvent.blur(input);
    expect(onFieldEdit).not.toHaveBeenCalled();
    expect(data).toEqual({ SpeedFactor: value });
  });
});
