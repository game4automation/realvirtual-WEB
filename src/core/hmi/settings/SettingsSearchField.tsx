// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useRef, useState } from 'react';
import { Box, TextField, List, ListItemButton, ListItemText } from '@mui/material';
import type { SettingsNavItem } from '../settings-sections';
import type { PluginSettingsSection } from '../PluginSettingsTabs';
import type { SettingsSearchItem } from './settings-search';
import { clearSettingsAnchor } from '../settings-anchor-store';
type Modules = [typeof import('./settings-search-index'), typeof import('./settings-search')];
const loadModules = (): Promise<Modules> => Promise.all([import('./settings-search-index'), import('./settings-search')]);
export function SettingsSearchField({ sections, plugins, onSelect, onSearching, loader = loadModules }: {
  sections: readonly SettingsNavItem[]; plugins: readonly PluginSettingsSection[];
  onSelect: (item: SettingsSearchItem) => void; onSearching: (active: boolean) => void;
  /** Test seam: replaces the lazy module import. */
  loader?: () => Promise<Modules>;
}) {
  const [query, setQuery] = useState('');
  const [modules, setModules] = useState<Modules | null>(null);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState(0);
  const loading = useRef(false);
  const results = modules ? modules[1].matchSettings(modules[1].buildSettingsSearchItems(sections, modules[0].FIXED_SETTINGS_SEARCH, plugins), query) : [];
  const change = (value: string) => { clearSettingsAnchor(); setQuery(value); setSelected(0); onSearching(!failed && value.trim().length >= 2); };
  const choose = (item: SettingsSearchItem) => { setQuery(''); onSearching(false); onSelect(item); };
  return <Box sx={{ px: 1, py: 0.5 }}>
    <TextField fullWidth size="small" placeholder="Search settings" inputProps={{ 'aria-label': 'Search settings', 'aria-controls': 'settings-search-results' }} value={query}
      onFocus={() => {
        if (loading.current) return;
        loading.current = true;
        void loader().then(setModules).catch(() => { setFailed(true); onSearching(false); });
      }}
      onChange={e => change(e.target.value)}
      onKeyDown={e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); change(''); }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setSelected(i => (i + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % (results.length || 1)); }
        if (e.key === 'Enter' && results.length) { e.preventDefault(); choose(results[Math.min(selected, results.length - 1)]); }
      }} />
    {failed && <Box role="status">Search unavailable</Box>}
    {!failed && query.trim().length >= 2 && <List id="settings-search-results" aria-label="Settings search results" sx={{ maxHeight: 260, overflow: 'auto' }}>
      {results.map((item, i) => <ListItemButton key={`${item.tabId}:${item.anchor ?? ''}`} selected={i === selected} onClick={() => choose(item)}>
        <ListItemText primary={item.label} secondary={`${item.groupLabel} › ${item.tabLabel}`} />
      </ListItemButton>)}
    </List>}
  </Box>;
}
