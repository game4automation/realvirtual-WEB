// SPDX-License-Identifier: AGPL-3.0-only
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Box, CssBaseline, ThemeProvider } from '@mui/material';
import { rvDarkTheme } from '../../src/core/hmi/theme';
import { FieldMessage } from '../../src/core/hmi/rv-inspector-hint';
import { InspectorGutter, InspectorRow, inspectorLayoutSx } from '../../src/core/hmi/rv-inspector-row';
import { InspectorActionRow } from '../../src/core/hmi/rv-inspector-blocks';
import { FieldRow } from '../../src/core/hmi/rv-field-row';
import { StringEditor } from '../../src/core/hmi/rv-field-editors';
import { ReferencePickerRow } from '../../src/core/hmi/ReferencePickerRow';
import { SignalSlotRow } from '../../src/core/hmi/rv-signal-slot-row';
import { INSPECTOR_SCALAR_MAX, inspectorLabelColumn } from '../../src/core/hmi/layout-constants';

afterEach(cleanup);
const props = { status: 'consumed' as const, isOverridden: false, onEdit: () => {}, onReset: () => {}, viewer: null, signalStore: null };
function fieldCell(label: string) {
  return screen.getByText(label).closest('.rv-inspector-row')!.querySelector('.rv-inspector-field') as HTMLElement;
}
function mount(width: number) {
  return render(<ThemeProvider theme={rvDarkTheme}><CssBaseline />
    <Box data-testid="panel" sx={{ width, ...inspectorLayoutSx(width) }}>
      <FieldRow {...props} fieldName="TargetSpeed" value={1} descriptor={{ type: 'number' }} />
      <FieldRow {...props} fieldName="Description" value="Some text" descriptor={{ type: 'string' }} />
      <SignalSlotRow row={{ slot: 'Forward', kind: 'mapped-signal', type: 'bool', direction: 'plcOutput' }} />
      <ReferencePickerRow fieldName="Sensor" value={null} target={{ kind: 'component', componentType: 'Sensor' }} viewer={null} nodePath="Cell/Part" onEdit={() => {}} />
      <InspectorRow label="Message"><span>Warning</span></InspectorRow>
      <InspectorRow label="Free text"><StringEditor ariaLabel="Free text" value="Direct" onChange={() => {}} /></InspectorRow>
      <InspectorActionRow data-testid="action"><button>Run</button></InspectorActionRow>
      <FieldRow {...props} fieldName="Settings" value={{ Gain: 1 }} />
      <InspectorRow fullWidthField label="Composite"><span>XYZ</span></InspectorRow>
      <InspectorRow label="Enabled" alignField="end"><button>Toggle</button></InspectorRow>
    </Box>
  </ThemeProvider>);
}

describe('inspector shared value edge', () => {
  it.each([240, 320, 480])('aligns scalar, slot, reference, action and nested values at %i px', async width => {
    mount(width);
    await document.fonts.ready;
    const cells = ['Target speed', 'Description', 'Forward', 'Sensor', 'Message', 'Gain', 'Composite', 'Enabled'].map(fieldCell);
    const action = screen.getByTestId('action').firstElementChild as HTMLElement;
    const edges = [...cells, action].map(cell => cell.getBoundingClientRect().left);
    expect(Math.max(...edges) - Math.min(...edges)).toBe(0);
    expect(getComputedStyle(screen.getByTestId('panel')).getPropertyValue('--rv-inspector-label-col').trim()).toBe(`${inspectorLabelColumn(width)}px`);
    expect(getComputedStyle(fieldCell('Enabled')).justifyContent).toBe('flex-end');
    const panel = screen.getByTestId('panel');
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
  });
  it('caps numbers at 640 px while strings and composite fields fill the value column', async () => {
    mount(640);
    await document.fonts.ready;
    expect(fieldCell('Target speed').getBoundingClientRect().width).toBe(INSPECTOR_SCALAR_MAX);
    expect(fieldCell('Composite').getBoundingClientRect().width).toBeGreaterThan(INSPECTOR_SCALAR_MAX);
    expect(fieldCell('Description').getBoundingClientRect().width).toBe(fieldCell('Composite').getBoundingClientRect().width);
    expect(screen.getByRole('textbox', { name: 'Description' }).getBoundingClientRect().width).toBeGreaterThan(INSPECTOR_SCALAR_MAX);
    // 6.11.4 quick fix: a StringEditor placed straight into an InspectorRow (no FieldRow, no wideField) is not capped either.
    expect(fieldCell('Free text').getBoundingClientRect().width).toBe(fieldCell('Composite').getBoundingClientRect().width);
  });
  it('collapses the gutter without moving wide strings out of the value column', () => {
    render(<ThemeProvider theme={rvDarkTheme}><CssBaseline />
      <Box sx={{ width: 520, ...inspectorLayoutSx(520) }}>
        <InspectorGutter collapsed>
          <FieldRow {...props} fieldName="Label" value="Infeed" descriptor={{ type: 'string' }} />
          <FieldRow {...props} fieldName="Comment" value={null} descriptor={{ type: 'string', format: 'multiline' }} />
          <FieldRow {...props} fieldName="Speed" value={1} descriptor={{ type: 'number' }} />
          <FieldRow {...props} fieldName="Mode" value="Auto" descriptor={{ type: 'enum', enumMap: { Auto: 'Auto' } }} />
          <FieldMessage id="note" severity="info" text="Applies on restart." />
        </InspectorGutter>
      </Box>
    </ThemeProvider>);
    const label = fieldCell('Label');
    const comment = fieldCell('Comment');
    const speed = fieldCell('Speed');
    const mode = fieldCell('Mode');
    expect(parseFloat(getComputedStyle(label.parentElement!).gridTemplateColumns)).toBe(0);
    expect(label.offsetWidth).toBeGreaterThan(INSPECTOR_SCALAR_MAX);
    expect(comment.offsetWidth).toBe(label.offsetWidth);
    expect(speed.offsetWidth).toBe(INSPECTOR_SCALAR_MAX);
    expect(mode.offsetWidth).toBe(INSPECTOR_SCALAR_MAX);
    for (const cell of [comment, speed, mode, screen.getByRole('status')]) {
      expect(cell.getBoundingClientRect().left).toBe(label.getBoundingClientRect().left);
    }
  });
  it('retains the four legacy tracks and one-line labels outside the inspector', () => {
    render(<ThemeProvider theme={rvDarkTheme}><div style={{ width: 640 }}>
      <InspectorRow label="Dialog field"><span>Value</span></InspectorRow>
    </div></ThemeProvider>);
    const label = screen.getByText('Dialog field');
    const grid = label.closest('.rv-inspector-row')!;
    const tracks = getComputedStyle(grid).gridTemplateColumns.split(' ').map(parseFloat);
    expect(tracks).toHaveLength(4);
    expect(tracks[0]).toBe(14);
    expect(Math.abs(tracks[1] - (640 - 16) * 0.4)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(tracks[3] - (640 - 16) * 0.5)).toBeLessThanOrEqual(0.5);
    expect(getComputedStyle(label).whiteSpace).toBe('nowrap');
  });
  it('wraps display labels on at most two lines, keeping the technical accessible name', async () => {
    render(<ThemeProvider theme={rvDarkTheme}><Box sx={{ width: 240, ...inspectorLayoutSx(240) }}>
      <FieldRow {...props} fieldName="SourceGenerateOnDistance" value={1} descriptor={{ type: 'number' }} aiKey="stable-field-id" />
    </Box></ThemeProvider>);
    await document.fonts.ready;
    const label = screen.getByText('Source generate on distance');
    const css = getComputedStyle(label);
    expect(css.whiteSpace).toBe('normal');
    expect(css.webkitLineClamp).toBe('2');
    expect(css.textOverflow).toBe('ellipsis');
    // The row label carries the technical name as its one native title; the tooltip trigger inside adds none.
    expect(label.title).toBe('');
    expect(label.closest('[title]')?.getAttribute('title')).toBe('SourceGenerateOnDistance');
    expect(label.closest('.rv-inspector-row')!.querySelectorAll('[title="SourceGenerateOnDistance"]')).toHaveLength(1);
    expect(screen.getByRole('textbox', { name: 'SourceGenerateOnDistance' })).toBeTruthy();
    expect(label.closest('[data-rv-button-id]')?.getAttribute('data-rv-button-id')).toBe('stable-field-id');
  });
});
