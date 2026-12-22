// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Box, ButtonBase, CircularProgress, IconButton, TextField, Typography } from '@mui/material';
import { HelpOutline } from '@mui/icons-material';
import { buildSections, flattenRows, interfaceCatalogKey } from './add-interface-catalog';
import { BetaChip } from './BetaChip';
import { interfaceTypeLabel } from './connect-panel-shared';
import {
  isModelManagedInterfaceType,
  MODEL_MANAGED_INTERFACE_HINT,
  type ConnectInterfaceTypeDef,
} from './connect-store';
import {
  ACCENT, ACCENT_TINT, DIVIDER, ERROR, FS, ICON_SIZE, INK_HIGH, INK_LOW, INK_MID,
  ROW_HOVER, RV_SCROLL_CLASS, inspectorInputSx,
} from './shared-sx';

export interface AddInterfaceListProps {
  defs: ConnectInterfaceTypeDef[];
  recentKeys: string[];
  creatingType: string | null;
  error?: string | null;
  onPick: (def: ConnectInterfaceTypeDef) => void;
}

/** Catalog presentation and keyboard navigation; creation stays with the dialog. */
export function AddInterfaceList({ defs, recentKeys, creatingType, error, onPick }: AddInterfaceListProps) {
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const sections = useMemo(() => buildSections(defs, query, recentKeys), [defs, query, recentKeys]);
  const rows = useMemo(() => {
    const ids = sections.flatMap(section => section.rows.map(def =>
      `add-interface-opt-${section.id}-${interfaceCatalogKey(def)}`));
    return flattenRows(sections).map((def, index) => ({ def, id: ids[index] }));
  }, [sections]);
  const selectable = rows.filter(row => !isModelManagedInterfaceType(row.def.type));
  const active = selectable.find(row => row.id === activeId)
    ?? (query.trim() ? selectable[0] : undefined);

  useEffect(() => {
    if (active) {
      const option = listRef.current?.ownerDocument.getElementById(active.id);
      option?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [active?.id]);

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || creatingType) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!selectable.length) return;
      const index = selectable.findIndex(row => row.id === active?.id);
      const next = index < 0
        ? (event.key === 'ArrowDown' ? 0 : selectable.length - 1)
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + selectable.length) % selectable.length;
      setActiveId(selectable[next].id);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (active) onPick(active.def);
    }
  };

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', minHeight: 0, gap: 1 }}>
      <TextField
        autoFocus
        fullWidth
        size="small"
        placeholder="Search interfaces…"
        value={query}
        onChange={event => { setQuery(event.target.value); setActiveId(null); }}
        inputProps={{
          'data-testid': 'add-interface-search',
          'aria-label': 'Search interfaces',
          role: 'combobox',
          'aria-autocomplete': 'list',
          'aria-expanded': true,
          'aria-controls': listId,
          'aria-activedescendant': active?.id,
          onKeyDown: handleKeyDown,
        }}
        sx={{ ...inspectorInputSx, '& .MuiInputBase-input': { fontSize: FS.body, color: INK_HIGH } }}
      />
      {error && <Typography role="alert" sx={{ fontSize: FS.label, color: ERROR }}>{error}</Typography>}
      <Box
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label="Interfaces"
        aria-busy={!!creatingType}
        className={RV_SCROLL_CLASS}
        sx={{ overflowY: 'auto', maxHeight: '50vh', minHeight: 0 }}
      >
        {!rows.length && (
          <Typography data-testid="add-interface-empty" sx={{ fontSize: FS.body, color: INK_MID, p: 1 }}>
            No interface matches
          </Typography>
        )}
        {sections.map(section => (
          <Box key={section.id} role="group" aria-labelledby={`${listId}-${section.id}`}>
            <Typography
              component="div"
              id={`${listId}-${section.id}`}
              data-testid={`add-interface-group-${section.id}`}
              sx={{
                fontSize: FS.micro, fontWeight: 600, color: INK_LOW, textTransform: 'uppercase',
                letterSpacing: 0.5, px: 1.25, pt: 1, pb: 0.5, borderBottom: 1, borderColor: DIVIDER,
              }}
            >
              {section.title}
            </Typography>
            {section.rows.map(def => {
              const key = interfaceCatalogKey(def);
              const id = `add-interface-opt-${section.id}-${key}`;
              const prefix = section.kind === 'recent' ? 'add-interface-recent' : 'add-interface';
              const managed = isModelManagedInterfaceType(def.type);
              const disabled = managed || !!creatingType;
              const selected = active?.id === id;
              const label = interfaceTypeLabel(def);
              return (
                <Box key={key} role="presentation" sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                  <ButtonBase
                    component="div"
                    role="option"
                    id={id}
                    data-testid={`${prefix}-row-${key}`}
                    aria-label={`Add ${label}`}
                    aria-selected={selected}
                    aria-disabled={disabled || undefined}
                    disabled={disabled}
                    tabIndex={-1}
                    onClick={() => { if (!disabled) onPick(def); }}
                    sx={{
                      display: 'flex', flex: 1, minWidth: 0, textAlign: 'left', alignItems: 'center',
                      gap: 1, px: 1.25, py: 1, borderRadius: 1,
                      bgcolor: selected ? ACCENT_TINT : undefined,
                      opacity: managed || (!!creatingType && creatingType !== key) ? 0.4 : 1,
                      '&:hover': disabled ? undefined : { bgcolor: ROW_HOVER },
                      '&.Mui-focusVisible': { outline: '2px solid', outlineColor: ACCENT },
                    }}
                  >
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Box sx={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
                        <Typography noWrap sx={{ fontSize: FS.body, fontWeight: 600, color: INK_HIGH }}>
                          {label}
                        </Typography>
                        {def.beta && <BetaChip testId={`${prefix}-beta-${key}`} />}
                      </Box>
                      <Typography noWrap title={def.description} sx={{ fontSize: FS.micro, color: INK_MID }}>
                        {def.description}
                      </Typography>
                      {managed && (
                        <Typography
                          data-testid={section.kind === 'group' ? 'add-interface-managed-hint' : undefined}
                          sx={{ fontSize: FS.micro, color: INK_MID, fontStyle: 'italic' }}
                        >
                          {MODEL_MANAGED_INTERFACE_HINT}
                        </Typography>
                      )}
                    </Box>
                    {creatingType === key && <CircularProgress size={ICON_SIZE.sm} />}
                  </ButtonBase>
                  {def.docSlug && (
                    <IconButton
                      component="a"
                      size="small"
                      data-testid={`${prefix}-doc-${key}`}
                      href={`https://realvirtual.io/doc/web/connect/interfaces/protocols/${def.docSlug}/`}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Documentation for ${label}`}
                      sx={{ color: INK_MID, '&.Mui-focusVisible': { outline: '2px solid', outlineColor: ACCENT } }}
                    >
                      <HelpOutline sx={{ fontSize: ICON_SIZE.sm }} />
                    </IconButton>
                  )}
                </Box>
              );
            })}
          </Box>
        ))}
      </Box>
    </Box>
  );
}
