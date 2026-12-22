// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Checkbox, FormControlLabel, MenuItem, TextField } from '@mui/material';
import type { MqttSettings } from '../connect-types';

export function MqttSettingsFields({ value, onChange, brokerUrl }: {
  value: MqttSettings;
  onChange: (patch: Partial<MqttSettings>) => void;
  brokerUrl: string;
}) {
  const schemeTls = /^(mqtts|ssl):\/\//i.test(brokerUrl.trim());
  return <>
    <TextField fullWidth select size="small" label="Protocol version" value={value.protocolVersion ?? '5.0'}
      onChange={e => onChange({ protocolVersion: e.target.value as MqttSettings['protocolVersion'] })} sx={{ mb: 1 }}>
      {['3.1.1', '5.0', '3.1'].map(version => <MenuItem key={version} value={version}>{version}</MenuItem>)}
    </TextField>
    <TextField fullWidth size="small" label="Username" value={value.username ?? ''}
      onChange={e => onChange({ username: e.target.value })} sx={{ mb: 1 }} />
    <TextField fullWidth size="small" label="Password" type="password" value={value.password ?? ''}
      placeholder="Stored password unchanged" helperText="Leave empty to keep the stored password."
      onChange={e => onChange({ password: e.target.value || null })} sx={{ mb: 1 }} />
    <FormControlLabel label="TLS" control={<Checkbox checked={schemeTls || Boolean(value.useTls)} disabled={schemeTls}
      onChange={e => onChange({ useTls: e.target.checked })} />} />
    <FormControlLabel label="Allow untrusted certificate" control={<Checkbox checked={Boolean(value.allowUntrustedCertificate)}
      onChange={e => onChange({ allowUntrustedCertificate: e.target.checked })} />} />
  </>;
}
