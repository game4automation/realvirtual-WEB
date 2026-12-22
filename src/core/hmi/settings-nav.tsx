// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * SettingsNav — grouped vertical side navigation of the Settings panel (plan-2320)
 * and the drill-in back header. Not MUI `Tabs` (cannot host group headers); WAI-ARIA
 * vertical tabs: Up/Down/Home/End move focus, Enter/Space select (ButtonBase click).
 * `column` = beside the body; `list` = drill-in list (narrow panel, mobile).
 */

import { useRef, type KeyboardEvent, type Ref } from 'react';
import { Box, IconButton, ListItemButton, Typography } from '@mui/material';
import { ArrowBack, ChevronRight } from '@mui/icons-material';
import type { SettingsNavGroup } from './settings-sections';
import { ACCENT_TINT, ACCENT_TINT_HOVER, CHIP_HOVER, INK_HIGH, INK_LOW, INK_MID } from './shared-sx';

/** DOM id of a navigation item (section ids contain `:` and `#`). */
export function settingsNavDomId(sectionId: string): string {
  return `settings-nav-${sectionId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

/** DOM id of the body (`tabpanel`) the navigation controls. */
export const SETTINGS_TABPANEL_ID = 'settings-tabpanel';

interface SettingsNavProps {
  /** Visible items, grouped and ordered (`groupSettingsItems`). */
  groups: readonly SettingsNavGroup[];
  /** Selected section id (null: none). */
  selectedId: string | null;
  onSelect: (id: string) => void;
  variant: 'column' | 'list';
}

export function SettingsNav({ groups, selectedId, onSelect, variant }: SettingsNavProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const flat = groups.flatMap(g => g.items);
  // Roving tab stop: the selected item, else the first one.
  const tabStopId = flat.some(i => i.id === selectedId) ? selectedId : flat[0]?.id;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const tabs = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []);
    if (tabs.length === 0) return;
    e.preventDefault();
    const at = tabs.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'Home' ? 0
      : e.key === 'End' ? tabs.length - 1
      : e.key === 'ArrowDown' ? (at + 1) % tabs.length
      : (at <= 0 ? tabs.length - 1 : at - 1);
    tabs[next].focus();
  };

  const list = variant === 'list';
  return (
    <Box
      ref={listRef}
      role="tablist"
      aria-orientation="vertical"
      aria-label="Settings sections"
      onKeyDown={onKeyDown}
      data-testid="settings-nav"
      data-variant={variant}
      sx={{ py: 0.5 }}
    >
      {groups.map(g => (
        <Box key={g.id} role="presentation" sx={{ mb: g.showHeader ? 0.5 : 0 }}>
          {g.showHeader && (
            <Typography
              role="presentation"
              data-testid={`settings-nav-group-${g.id}`}
              sx={{
                px: 1.5, pt: 1, pb: 0.25, fontSize: 10, fontWeight: 600,
                letterSpacing: 0.6, textTransform: 'uppercase', color: INK_LOW,
              }}
            >
              {g.label}
            </Typography>
          )}
          {g.items.map(item => {
            const selected = item.id === selectedId;
            return (
              <ListItemButton
                key={item.id}
                component="div"
                role="tab"
                id={settingsNavDomId(item.id)}
                data-settings-nav-id={item.id}
                aria-selected={selected}
                aria-controls={SETTINGS_TABPANEL_ID}
                tabIndex={item.id === tabStopId ? 0 : -1}
                onClick={() => onSelect(item.id)}
                sx={{
                  minHeight: list ? 40 : 30,
                  py: list ? 1 : 0.5,
                  pl: g.showHeader ? 2.25 : 1.5,
                  pr: 1,
                  fontSize: 13,
                  color: selected ? INK_HIGH : INK_MID,
                  bgcolor: selected && !list ? ACCENT_TINT : 'transparent',
                  '&:hover': { bgcolor: selected && !list ? ACCENT_TINT_HOVER : CHIP_HOVER },
                }}
              >
                <Box component="span" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {item.label}
                </Box>
                {list && <ChevronRight aria-hidden sx={{ fontSize: 16, color: INK_LOW }} />}
              </ListItemButton>
            );
          })}
        </Box>
      ))}
    </Box>
  );
}

/** Drill-in mode: back arrow + title of the open section. */
export function SettingsSectionHeader({ title, onBack, backRef }: {
  title: string;
  onBack: () => void;
  backRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, px: 0.5, py: 0.5, flexShrink: 0, borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
      <IconButton ref={backRef} size="small" aria-label="Back" onClick={onBack} data-testid="settings-back" sx={{ color: INK_MID }}>
        <ArrowBack sx={{ fontSize: 18 }} />
      </IconButton>
      <Typography component="h2" sx={{ fontSize: 13, fontWeight: 600, color: INK_HIGH }}>{title}</Typography>
    </Box>
  );
}
