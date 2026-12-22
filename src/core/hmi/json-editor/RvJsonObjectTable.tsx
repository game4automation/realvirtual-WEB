// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useRef, type ReactNode } from 'react';
import { Box, IconButton, Tooltip } from '@mui/material';
import { Close } from '@mui/icons-material';
import { FS, ICON_SIZE } from '../shared-sx';
import { AddActionButton } from '../rv-add-action-button';

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function canShowObjectTable(value: unknown[]): boolean {
  return value.length > 0 && value.every(row => plainObject(row) &&
    Object.values(row).every(cell => cell === null || ['string', 'number', 'boolean'].includes(typeof cell)));
}

/** The array stays in the field's existing draft; the table has no document write path. */
export function JsonObjectTable({ fieldKey, label, value, disabled, onChange, renderCell }: {
  fieldKey: string; label: string; value: unknown[]; disabled?: boolean;
  onChange(raw: string): void;
  renderCell(label: string, value: unknown, onChange: (raw: string) => void): ReactNode;
}) {
  const columns = [...new Set(value.flatMap(row => plainObject(row) ? Object.keys(row) : []))];
  // Removing a row must not transfer its incomplete numeric editor to the following row.
  const rowKeys = useRef<number[]>([]);
  const nextRowKey = useRef(0);
  rowKeys.current.length = Math.min(rowKeys.current.length, value.length);
  while (rowKeys.current.length < value.length) rowKeys.current.push(nextRowKey.current++);
  const write = (next: unknown[]) => { if (!disabled) onChange(JSON.stringify(next)); };
  return <Box sx={{ width: '100%', minWidth: 0, overflow: 'hidden' }}>
    <Box component="table" data-json-table={fieldKey} aria-label={label} sx={{
      width: '100%', minWidth: 0, tableLayout: 'fixed', borderCollapse: 'collapse', fontSize: FS.micro,
      '& th, & td': { minWidth: 0, p: 0.25, borderBottom: 1, borderColor: 'divider', overflow: 'hidden', overflowWrap: 'anywhere', verticalAlign: 'top' },
      '& th': { color: 'text.secondary', fontWeight: 'normal', textAlign: 'left' },
      '& th:last-child, & td:last-child': { width: ICON_SIZE.md + 8, textAlign: 'right' },
      '& input': { minWidth: 0, width: '100%', boxSizing: 'border-box' },
      '& .MuiCheckbox-root': { p: 0.25 },
    }}>
      <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}<th scope="col" aria-label="Row actions" /></tr></thead>
      <tbody>{value.map((row, index) => <tr key={rowKeys.current[index]}>
        {columns.map(column => <td key={column}>
          {plainObject(row) ? renderCell(`${label}[${index}].${column}`, Object.hasOwn(row, column) ? row[column] : undefined,
            raw => {
              // Incomplete numbers must keep the last valid array, including all other cells.
              let cell: unknown;
              try { cell = JSON.parse(raw); } catch { return; }
              write(value.map((entry, i) => i === index ? { ...row, [column]: cell } : entry));
            }) : column === columns[0] ? JSON.stringify(row) : null}
        </td>)}
        <td><Tooltip title="Remove"><span><IconButton size="small" disabled={disabled} aria-label={`Remove ${fieldKey} row ${index + 1}`}
          onClick={() => {
            if (disabled) return;
            rowKeys.current.splice(index, 1);
            write(value.filter((_, i) => i !== index));
          }}>
          <Close sx={{ fontSize: ICON_SIZE.sm }} />
        </IconButton></span></Tooltip></td>
      </tr>)}</tbody>
    </Box>
    <AddActionButton label="Add row" disabled={disabled} aria-label={`Add ${fieldKey} row`} onClick={() => {
      const last = value[value.length - 1];
      const row = Object.fromEntries(Object.entries(plainObject(last) ? last : {}).map(([key, cell]) =>
        [key, typeof cell === 'string' ? '' : typeof cell === 'number' ? 0 : typeof cell === 'boolean' ? false : null]));
      write([...value, row]);
    }} />
  </Box>;
}
