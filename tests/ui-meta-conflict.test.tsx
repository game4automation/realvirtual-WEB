// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { ensureUiMeta, uiMetaDiagnostics, uiMetaLoadError } from '../src/core/engine/rv-ui-meta';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { McpComponentSchemaTool } from '../src/plugins/mcp-bridge/rv-mcp-component-schema-tool';

vi.mock('../schema/v1/rv-odt.ui.json', () => ({ default: {
  '$defs/ConflictFixture/properties/Value': { advanced: true, group: 'Data' },
  '$defs/ConflictFixture/properties/Neighbour': { group: 'Data', unsetValue: 0 },
  '$defs/ConflictFixture/properties/Conditional': { group: 'Data', visibleWhen: { field: 'Enabled', eq: true } },
} }));
afterEach(cleanup);
registerComponentSchema('ConflictFixture', {
  Value: { type: 'number', default: 1 },
  Neighbour: { type: 'number', default: 2 },
  Conditional: { type: 'number', default: 3 },
  Enabled: { type: 'boolean', default: false },
});
const props = {
  nodePath: 'Part', componentType: 'ConflictFixture', overriddenFields: new Set<string>(), consumedOnly: true,
  viewer: null, signalStore: null, onFieldEdit: vi.fn(), onFieldReset: vi.fn(), onResetComponent: vi.fn(),
};
it('resolves conflicts, shows the notice and preserves ordinary rows, neighbours and later sections', async () => {
  localStorage.clear();
  const data = { Value: 1, Neighbour: 2, Conditional: 3, Enabled: false };
  const first = render(<ComponentSection {...props} data={data} />);
  await expect(ensureUiMeta()).resolves.toBeUndefined();
  await expect(ensureUiMeta()).resolves.toBeUndefined();
  await loadFieldGroups();
  expect(uiMetaLoadError()).toBeUndefined();
  expect(uiMetaDiagnostics()).toEqual([{ component: 'ConflictFixture', field: 'Value', message: expect.stringMatching(/ConflictFixture.*Value/) }]);
  const heading = await screen.findByRole('button', { name: 'Data' });
  expect(screen.getByRole('alert').textContent).toMatch(/ConflictFixture.*Value/);
  expect(first.container.querySelector('[data-field="Conditional"]')).toBeNull();
  fireEvent.click(heading);
  expect(first.container.querySelector('[data-field="Value"]')!.hasAttribute('hidden')).toBe(false);
  expect(first.container.querySelector('[data-field="Neighbour"]')!.hasAttribute('hidden')).toBe(true);
  const later = render(<ComponentSection {...props} nodePath="Later" data={{ ...data, Enabled: true }} />);
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Data' })).toHaveLength(2));
  expect(later.container.querySelector('[data-field="Conditional"]')).not.toBeNull();
  expect(later.container.querySelector('[data-field="Neighbour"]')!.hasAttribute('hidden')).toBe(true);
  expect(later.container.querySelector('[data-field="Value"]')!.hasAttribute('hidden')).toBe(false);
  // The conflict belongs to ConflictFixture alone: a section of another component shows no notice.
  registerComponentSchema('UnrelatedFixture', { Speed: { type: 'number', default: 1 } });
  const unrelated = render(<ComponentSection {...props} nodePath="Other" componentType="UnrelatedFixture" data={{ Speed: 1 }} />);
  await waitFor(() => expect(unrelated.container.querySelector('[data-field="Speed"]')).not.toBeNull());
  expect(unrelated.container.querySelector('[role="alert"]')).toBeNull();
  expect(first.container.querySelector('[role="alert"]')).not.toBeNull();
  const tool = new McpComponentSchemaTool(async () => '');
  const info = JSON.parse(await tool.webComponentSchema('ConflictFixture'));
  expect(info.warning).toMatch(/ConflictFixture.*Value/);
  const other = JSON.parse(await tool.webComponentSchema('Drive'));
  expect(other.warning ?? '').not.toMatch(/ConflictFixture|Value/);
});
