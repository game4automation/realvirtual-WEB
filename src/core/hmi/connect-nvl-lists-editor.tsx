// SPDX-License-Identifier: AGPL-3.0-only
import { Box, Typography } from '@mui/material';
import { NumberEditor, BooleanEditor, StringEditor, EnumEditor } from './rv-field-editors';
import { InspectorRow } from './rv-inspector-row';
import { DIVIDER, FS, INK_MID } from './shared-sx';
import type { UdpSettings } from './connect-store';

/**
 * Telegrams a list needs: CODESYS puts up to 256 data bytes into one telegram and, without *Pack
 * variables*, one elementary item per telegram. Same rule as `nvlTelegramCount` in
 * `../import/codesys-nvl.ts` (a test keeps both equal); repeated here on purpose, because importing
 * that module would turn it into a chunk shared with the import dialog and grow the entry chunk.
 */
export function listTelegramCount(list: { pack: boolean; itemSizes: number[] }): number {
  let count = 0, bytes = 0;
  for (const size of list.itemSizes) { if (!bytes || !list.pack || bytes + size > 256) { count++; bytes = 0; } bytes += size; }
  return count;
}

/** Editable blocks of the CODESYS NVL lists of a UDP interface (plan-2366); lazy so the panel's eager graph stays small. */
export default function NvlListsEditor({ value, onChange }: { value: UdpSettings; onChange: (patch: Partial<UdpSettings>) => void }) {
  return (
    <Box role="group" aria-label="NVL lists" sx={{ my: 1 }}>
      {!value.nvlLists?.length && <Typography sx={{ fontSize: FS.micro, color: INK_MID }}>No lists yet. Import a .gvl file to add one.</Typography>}
      {(value.nvlLists ?? []).map((list, index) => {
        const patch = (change: Partial<typeof list>) => onChange({ nvlLists: value.nvlLists?.map((l, i) => i === index ? { ...l, ...change } : l) });
        const label = (field: string) => `${list.name} ${index + 1} ${field}`;
        const numeric = (field: 'listId' | 'intervalMs' | 'minGapMs' | 'timeoutMs', name: string) => <NumberEditor
          value={list[field]} min={0} max={field === 'listId' ? 65535 : 2147483647} step={1}
          ariaLabel={label(name)} unit={field === 'listId' ? undefined : 'ms'} liveCommit={false}
          validate={n => !Number.isInteger(n) ? 'Use a whole number.' : field === 'listId' && value.nvlLists?.some((l, i) => i !== index && l.listId === n) ? 'List ID already exists.' : null}
          onChange={n => patch({ [field]: n })} />;
        const telegrams = listTelegramCount(list);
        return <Box key={index} sx={{ border: `1px solid ${DIVIDER}`, borderRadius: 1, mb: 1, py: 0.5 }}>
          <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 0.5, px: 1, mb: 0.5 }}>
            <Typography sx={{ fontSize: FS.label, fontWeight: 600, overflowWrap: 'anywhere' }}>{list.name}</Typography>
            <Typography sx={{ fontSize: FS.micro, color: INK_MID }}>{list.totalBytes} bytes, {list.itemSizes.length} variables, {telegrams} {telegrams === 1 ? 'telegram' : 'telegrams'}</Typography>
          </Box>
          <InspectorRow label="Name"><StringEditor value={list.name} ariaLabel={label('List name')} onChange={name => patch({ name })} /></InspectorRow>
          <InspectorRow label="List ID">{numeric('listId', 'List ID')}</InspectorRow>
          <InspectorRow label="Direction" fullWidthField><EnumEditor value={list.direction} options={['Receive', 'Send']} labels={{ Receive: 'Receive (PLC sends)', Send: 'Send (PLC receives)' }} ariaLabel={label('List direction')} onChange={direction => patch({ direction: direction as 'Receive' | 'Send' })} /></InspectorRow>
          <InspectorRow label="Pack variables"><BooleanEditor value={list.pack} ariaLabel={label('Pack variables')} onChange={pack => patch({ pack })} /></InspectorRow>
          <InspectorRow label="Interval (ms)">{numeric('intervalMs', 'Interval')}</InspectorRow>
          <InspectorRow label="Send on change"><BooleanEditor value={list.onChange} ariaLabel={label('Send on change')} onChange={onChange => patch({ onChange })} /></InspectorRow>
          <InspectorRow label="Min. gap (ms)">{numeric('minGapMs', 'Min. gap')}</InspectorRow>
          <InspectorRow label="Timeout (ms)">{numeric('timeoutMs', 'Timeout')}</InspectorRow>
        </Box>;
      })}
    </Box>
  );
}
