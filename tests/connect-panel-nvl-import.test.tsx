import { afterEach, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { useState } from 'react';
import { UdpFieldsBlock } from '../src/core/hmi/ConnectPanel';
import NvlImportDialog from '../src/core/hmi/connect-nvl-import';
import NvlListsEditor, { listTelegramCount } from '../src/core/hmi/connect-nvl-lists-editor';
import { nvlTelegramCount } from '../src/core/import/codesys-nvl';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { UDP_SETTINGS_DEFAULTS, _resetConnectStore, fetchInterfaceTypes, gatewaySupportsNvl, type UdpSettings, getAvailableInterfaceTypes } from '../src/core/hmi/connect-store';
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); _resetConnectStore(); });
it('gates NVL editing without a gateway catalog and preserves copied settings', () => {
  _resetConnectStore();
  const value = { ...UDP_SETTINGS_DEFAULTS, framing: 'CodesysNvl' as const, nvlStringEncoding: 'Latin1' as const };
  render(<UdpFieldsBlock value={value} onChange={() => { throw new Error('Must not mutate on render'); }} />);
  expect(screen.getByText('CONNECT >= 1.11 needed for CODESYS NVL')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Import .gvl…' }) as HTMLButtonElement).disabled).toBe(true);
  expect(value.nvlStringEncoding).toBe('Latin1');
  expect(getAvailableInterfaceTypes().some(t => t.preset === 'CODESYS-NVL')).toBe(true);
  expect(gatewaySupportsNvl()).toBe(false);
});
it('shows elementary layout as read-only and edits encoding with a capable gateway', async () => {
  _resetConnectStore();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ types: [{ type: 'Udp', preset: 'CODESYS-NVL', label: 'CODESYS NVL', defaults: {} }] }), { headers: { 'Content-Type': 'application/json' } })));
  await fetchInterfaceTypes();
  let saved: UdpSettings;
  function Fields() { const [value, setValue] = useState<UdpSettings>({ ...UDP_SETTINGS_DEFAULTS, framing: 'CodesysNvl', nvlStringEncoding: 'Latin1', nvlLists: [{ name: 'GVL', listId: 1, direction: 'Receive', pack: true, totalBytes: 2, itemSizes: [2], intervalMs: 50, minGapMs: 20, onChange: false, timeoutMs: 1000 }] }); saved = value; return <UdpFieldsBlock value={value} onChange={patch => setValue(v => ({ ...v, ...patch }))} />; }
  render(<Fields />);
  expect(await screen.findByRole('group', { name: 'NVL lists' })).toBeTruthy(); expect(screen.getByText('2 bytes, 1 variables, 1 telegram')).toBeTruthy();
  expect(screen.getByRole('textbox', { name: 'GVL 1 List name' })).toBeTruthy();
  expect(screen.getByRole('combobox', { name: 'GVL 1 List direction' }).textContent).toBe('Receive (PLC sends)');
  for (const field of ['List ID', 'Interval', 'Min. gap', 'Timeout']) expect(screen.getByRole('textbox', { name: `GVL 1 ${field}` })).toBeTruthy();
  expect(screen.getByRole('checkbox', { name: 'GVL 1 Pack variables' })).toBeTruthy();
  expect(screen.getByRole('checkbox', { name: 'GVL 1 Send on change' })).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'String encoding' })); fireEvent.click(await screen.findByRole('option', { name: 'UTF-8' }));
  expect(saved!.nvlStringEncoding).toBe('Utf8');
});
it('shows the empty-list import hint without changing settings', () => {
  const change = vi.fn();
  render(<NvlListsEditor value={{ ...UDP_SETTINGS_DEFAULTS, nvlLists: [] }} onChange={change} />);
  expect(screen.getByText('No lists yet. Import a .gvl file to add one.')).toBeTruthy();
  expect(change).not.toHaveBeenCalled();
});
const gvl = '<GVL><Declarations><![CDATA[VAR_GLOBAL value:INT; END_VAR]]></Declarations><NetvarSettings><ListIdentifier>42</ListIdentifier></NetvarSettings></GVL>';
const destination = { decision: 'destination-required', suggestedFile: 'model.connect.json', readOnly: false, model: 'Model', hostTakeover: false };
const replacement = { decision: 'replace-required', readOnly: false, otherDocument: { projectId: 'p', documentId: 'other' } };
const imported = { imported: true, conflicts: [] };
async function upload(label: string, name: string, text: string) {
  const file = new File([text], name);
  await act(async () => { fireEvent.change(screen.getByLabelText(label), { target: { files: [file] } }); });
}
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const confirmation = () => screen.getByRole('checkbox', { name: 'Confirm replacement' }) as HTMLInputElement;

it('previews a new GVL and redispatches the lease choice without a replacement confirmation', async () => {
  const execute = vi.spyOn(commandRegistry, 'execute')
    .mockResolvedValueOnce({ ok: true, value: destination } as never)
    .mockResolvedValueOnce({ ok: true, value: imported } as never);
  const close = vi.fn(); render(<NvlImportDialog targetInterfaceId={null} interfaces={[]} onClose={close} />);
  await upload('GVL file', 'variables.gvl', gvl);
  await screen.findByText('variables');
  expect(screen.getByText('42')).toBeTruthy();
  const signals = screen.getByRole('table', { name: 'NVL signals' });
  expect(signals.textContent).toContain('NameTypeOffset'); expect(signals.textContent).toContain('valueINT0');
  expect(execute).not.toHaveBeenCalled();
  expect(screen.queryByText('Confirm replacement')).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Allow writing to PLC' })).toBeTruthy();
  expect(button('Import').disabled).toBe(false);
  fireEvent.click(button('Import'));
  await screen.findByRole('button', { name: 'Save in project' }); expect(execute.mock.calls[0][0]).toBe('connect.nvlImport');
  fireEvent.click(screen.getByRole('button', { name: 'Save in project' })); await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(execute.mock.calls[1][1]).toMatchObject({ destination: 'project', list: { listId: 42 }, targetInterfaceId: null });
});

for (const pending of ['destination', 'replacement'] as const) {
  it.each(['Target', 'Direction', 'GVL file', 'TYPE declarations'])(
    `changing %s invalidates the pending ${pending} decision and earlier replies`, async field => {
      // Re-ask after an answer so the test observes stale choice as well as a stale prompt.
      const execute = vi.spyOn(commandRegistry, 'execute')
        .mockResolvedValueOnce({ ok: true, value: destination } as never)
        .mockResolvedValueOnce({ ok: true, value: replacement } as never)
        .mockResolvedValueOnce({ ok: true, value: pending === 'destination' ? destination : replacement } as never)
        .mockResolvedValueOnce({ ok: true, value: imported } as never);
      const close = vi.fn();
      render(<NvlImportDialog targetInterfaceId="First" onClose={close} interfaces={['First', 'Second'].map(id => ({
        id, type: 'Udp' as const, enabled: true, signals: [], udp: { ...UDP_SETTINGS_DEFAULTS, framing: 'CodesysNvl' as const },
      }))} />);
      await upload('GVL file', 'variables.gvl', gvl);
      await screen.findByText('variables');
      expect(button('Import').disabled).toBe(true);
      fireEvent.click(confirmation());
      fireEvent.click(button('Import'));
      fireEvent.click(await screen.findByRole('button', { name: 'Keep on CONNECT' }));
      await screen.findByText('Replace the other document gateway configuration?');
      fireEvent.click(confirmation());
      expect(button('Replace').disabled).toBe(true);
      fireEvent.click(confirmation());
      fireEvent.click(button('Replace'));
      await waitFor(() => expect(execute).toHaveBeenCalledTimes(3));
      expect(execute.mock.calls[2][1]).toMatchObject({ destination: 'gateway', replaceGatewayConfig: true });
      await waitFor(() => expect(button(pending === 'destination' ? 'Save in project' : 'Replace').disabled).toBe(false));

      if (field === 'Target' || field === 'Direction') {
        fireEvent.mouseDown(screen.getByRole('combobox', { name: field }));
        fireEvent.click(await screen.findByRole('option', { name: field === 'Target' ? 'Second' : 'Send' }));
      } else if (field === 'GVL file') {
        await upload(field, 'changed.gvl', gvl.replace('42', '43'));
        await screen.findByText('changed');
      } else {
        await upload(field, 'types.txt', 'TYPE Sample : INT; END_TYPE');
      }

      await waitFor(() => expect(confirmation().disabled).toBe(false));
      expect(confirmation().checked).toBe(false);
      expect(button('Import').disabled).toBe(true);
      expect(screen.queryByText('Replace the other document gateway configuration?')).toBeNull();
      expect(screen.queryByText('Save in project')).toBeNull();
      fireEvent.click(confirmation());
      fireEvent.click(button('Import'));
      await waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(execute.mock.calls[3][1]).not.toHaveProperty('destination');
      expect(execute.mock.calls[3][1]).not.toHaveProperty('replaceGatewayConfig');
    });
}

it('the lists editor counts telegrams like the import parser', () => {
  const layouts = [[1], [256], [200, 57], [1, 4, 8, 256, 2], Array.from({ length: 300 }, () => 2), []];
  for (const itemSizes of layouts) for (const pack of [true, false]) {
    expect(listTelegramCount({ pack, itemSizes }), `${pack} ${itemSizes.length}`).toBe(nvlTelegramCount({ pack, itemSizes }));
  }
});
