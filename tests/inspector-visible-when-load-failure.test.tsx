// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { registerUiMeta } from '../src/core/engine/rv-ui-meta';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { warmInspectorRuleModules } from './helpers/inspector-rule-setup';

// A throwing vi.mock factory is reported as an unhandled rejection by the browser runner and aborts the
// whole run, so the failing load is simulated at the loader API instead.
const ensure = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('../src/core/engine/rv-ui-meta', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/engine/rv-ui-meta')>(),
  uiMetaLoaded: () => false,
  ensureUiMeta: ensure,
}));
// Fetch adapter/group chunks before the test; the mocked metadata rejection stays in the case.
await warmInspectorRuleModules();
afterEach(cleanup);

it('keeps rows editable and flat when UI metadata cannot load', async () => {
  let entered!: () => void;
  const metadataStarted = new Promise<void>(resolve => { entered = resolve; });
  let metadata!: Promise<void>;
  ensure.mockImplementation(() => {
    metadata = Promise.reject(new Error('UI metadata unavailable'));
    entered();
    return metadata;
  });
  const type = 'VisibilityLoadFailure';
  registerComponentSchema(type, { Value: { type: 'number' } });
  registerUiMeta(type, { fields: { Value: { group: 'Hidden', visibleWhen: { field: 'Missing', eq: true } } } });
  render(<ComponentSection nodePath="Part" componentType={type} data={{ Value: 2 }}
    overriddenFields={new Set()} consumedOnly viewer={null} signalStore={null}
    onFieldEdit={vi.fn()} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />);
  // Loader entry and its captured rejection settle inside act before the fallback assertions.
  await act(async () => { await metadataStarted; await metadata.catch(() => undefined); });
  expect(ensure).toHaveBeenCalled();
  expect(screen.getByRole('textbox', { name: 'Value' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Hidden' })).toBeNull();
});
