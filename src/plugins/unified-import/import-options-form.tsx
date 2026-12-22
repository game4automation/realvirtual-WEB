// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Box, Checkbox, FormControl, FormControlLabel, FormHelperText, InputAdornment, InputLabel, MenuItem, Select, TextField } from '@mui/material';
import { useId } from 'react';
import type { ImportOptionField, ImportOptionValue } from '../../core/import/rv-import-format-types';

export type OptionData = Record<string, unknown>;
export function optionValue(field: ImportOptionField, values: OptionData): ImportOptionValue {
  const scope = field.path ? values[field.path] as OptionData | undefined : values;
  return (scope?.[field.key] as ImportOptionValue | undefined) ?? field.default;
}
export function setOptionValue(field: ImportOptionField, values: OptionData, value: ImportOptionValue): OptionData {
  return field.path ? { ...values, [field.path]: { ...(values[field.path] as OptionData), [field.key]: value } }
    : { ...values, [field.key]: value };
}
export function visibleOptionFields(fields: readonly ImportOptionField[], values: OptionData, companions: readonly string[] = [], capabilities: readonly string[] = [], mode?: 'editor' | 'planner') {
  return fields.filter(field => {
    if (field.modes && (!mode || !field.modes.includes(mode))) return false;
    if (field.capability && !capabilities.includes(field.capability)) return false;
    const when = field.when;
    if (!when) return true;
    if ('companion' in when) return companions.includes(when.companion.toLowerCase());
    const other = fields.find(f => f.key === when.key);
    return (other ? optionValue(other, values) : values[when.key]) === when.equals;
  });
}
export function hasMissingOptions(fields: readonly ImportOptionField[], values: OptionData): boolean {
  return fields.some(field => field.required && optionValue(field, values) === (field.unsetValue ?? ''));
}

export function ImportOptionsForm({ fields, values, onChange, companions = [], capabilities = [], mode, disabled = false }: {
  fields: readonly ImportOptionField[];
  values: OptionData;
  onChange: (values: OptionData, changedKey: string) => void;
  companions?: readonly string[];
  capabilities?: readonly string[];
  mode?: 'editor' | 'planner';
  disabled?: boolean;
}) {
  const id = useId();
  return <Box sx={{ display: 'grid', gap: 1, pt: 1 }}>
    {visibleOptionFields(fields, values, companions, capabilities, mode).map(field => {
      const value = optionValue(field, values);
      const error = Boolean(field.required && value === (field.unsetValue ?? ''));
      const change = (next: ImportOptionValue) => onChange(setOptionValue(field, values, next), field.key);
      if (field.type === 'bool') return <FormControlLabel key={field.key} label={field.label} title={field.help} disabled={disabled}
        control={<Checkbox size="small" checked={Boolean(value)} onChange={(_, checked) => change(checked)} />} />;
      if (field.type === 'enum') return <FormControl key={field.key} size="small" error={error} required={field.required} title={field.help} disabled={disabled}>
        <InputLabel id={`${id}-${field.key}`}>{field.label}</InputLabel>
        <Select labelId={`${id}-${field.key}`} label={field.label} value={String(value)}
          onChange={e => { const selected = field.values?.find(v => String(v.value) === e.target.value); if (selected) change(selected.value); }}>
          {!field.values?.some(v => v.value === value) && <MenuItem value={String(value)}>Automatic</MenuItem>}
          {field.values?.map(v => <MenuItem key={String(v.value)} value={String(v.value)}>{v.label}</MenuItem>)}
        </Select>
        {error && <FormHelperText>Select a value before importing.</FormHelperText>}
      </FormControl>;
      return <TextField key={field.key} size="small" label={field.label} type={field.type === 'number' ? 'number' : 'text'} title={field.help} disabled={disabled}
        value={value} error={error} required={field.required}
        slotProps={{ htmlInput: { min: field.min, max: field.max, step: field.step },
          input: { endAdornment: field.unit ? <InputAdornment position="end">{field.unit}</InputAdornment> : undefined } }}
        onChange={e => {
          if (field.type === 'string') change(e.target.value);
          else if (e.target.value !== '' && Number.isFinite(Number(e.target.value))) change(Number(e.target.value));
        }} />;
    })}
  </Box>;
}
