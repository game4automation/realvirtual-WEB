// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useContext, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Box, ButtonBase } from '@mui/material';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Object3D } from 'three';
import type { HierarchySectionProps } from '../core/hmi/hierarchy-sections';
import { HierarchyRowActions } from '../core/hmi/HierarchySectionsHost';
import { TreeNodeRow, HierarchyRowLabel, TreeLeafSpacer, treeRowSx, type SelectMods } from '../core/hmi/HierarchyNodeRow';
import { hierarchyRowVisible, rowStyle } from '../core/hmi/rv-hierarchy-browser';
import { badgeRowSx } from '../core/hmi/hierarchy-badge-components';
import { SignalBadge } from '../core/hmi/rv-signal-badge';
import { SignalUsageButton } from '../core/hmi/rv-signal-usage-list';
import { ACCENT, FIELD_BORDER_HOVER, FS, INK_HIGH, INK_MID, NUMERIC_SX, RV_SCROLL_CLASS } from '../core/hmi/shared-sx';
import { usePointerRowHeight } from '../hooks/use-pointer-row-height';
import { resolveSignalAnchor } from './selection-signals.collect';
import { SignalsModeSelect } from './selection-signals-mode';
import { setSignalsMode } from './selection-signals-preferences';
import { SignalsSplit } from './selection-signals-split';
import { useSelectionSignals, type SignalRow } from './use-selection-signals';

const noExpansion = new Set<string>();

function SignalRows({ viewer, sectionId, rows, selected }: HierarchySectionProps & {
  rows: SignalRow[]; selected: readonly Object3D[];
}) {
  const instance = useId();
  const gestures = useContext(HierarchyRowActions);
  const height = usePointerRowHeight();
  const scroll = useRef<HTMLDivElement>(null);
  const start = useRef<Object3D | null>(null);
  const [cursor, setCursor] = useState<string>();
  const virtual = useVirtualizer({
    count: rows.length, getScrollElement: () => scroll.current, estimateSize: () => height,
    getItemKey: i => rows[i].key, overscan: 6, useAnimationFrameWithResizeObserver: true,
  });
  const items = virtual.getVirtualItems();
  const manager = viewer.selectionManager;
  const active = cursor ?? manager.primaryNode?.uuid;
  const id = (key: string) => 'hsec-' + sectionId + '-' + (key.startsWith('name-') ? instance : '') + key;
  const select = (index: number, mods?: SelectMods) => {
    const { node, key } = rows[index];
    setCursor(key);
    if (!node) return;
    const object = node.object;
    const anchor = start.current;
    const a = mods?.shift && anchor ? rows.findIndex(row => row.node?.object === anchor) : -1;
    if (a >= 0 && !mods?.toggle) {
      const range = rows.slice(Math.min(a, index), Math.max(a, index) + 1);
      manager.selectNodes(range.flatMap(row => row.node ? [row.node.object] : []));
    } else {
      start.current = object;
      if (mods?.toggle) manager.toggleNode(object);
      else manager.selectNode(object);
    }
  };

  function navigate(event: KeyboardEvent) {
    if (event.target !== event.currentTarget) return;
    const current = rows.findIndex(row => row.key === active);
    let next: number;
    switch (event.key) {
      case 'ArrowDown': next = Math.min(rows.length - 1, current + 1); break;
      case 'ArrowUp': next = Math.max(0, current - 1); break;
      case 'Home': next = 0; break;
      case 'End': next = rows.length - 1; break;
      case 'Enter':
      case ' ': next = Math.max(0, current); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    virtual.scrollToIndex(next, { align: 'auto' });
    select(next, { shift: event.shiftKey, toggle: event.ctrlKey || event.metaKey });
  }

  return <Box ref={scroll} role="tree" aria-label="Signals" aria-multiselectable tabIndex={0}
    aria-activedescendant={active && items.some(item => item.key === active) ? id(active) : undefined}
    className={RV_SCROLL_CLASS} onKeyDown={navigate}
    onMouseDown={event => {
      if (event.currentTarget.contains(event.target as Node)) scroll.current?.focus({ preventScroll: true });
    }}
    sx={{ flex: 1, overflow: 'auto', minHeight: 0, pb: 1,
      '&:focus-visible': { outline: '1px solid', outlineColor: ACCENT, outlineOffset: -1 } }}>
    <div style={{ position: 'relative', height: virtual.getTotalSize() }}>
      {items.map(item => {
        const { entry, key, node, label, path } = rows[item.index];
        const style = rowStyle(item.start, height);
        // No scene node: use the same leaf columns and badge, without inventing
        // a selectable object or looking up a stale path through NodeBadges.
        if (!node) return <Box key={key} role="treeitem" id={id(key)} aria-label={entry.name}
          aria-level={1} aria-posinset={item.index + 1} aria-setsize={rows.length}
          style={style} sx={treeRowSx(height)}>
          <TreeLeafSpacer />
          <HierarchyRowLabel label={label} title={path} />
          <Box sx={badgeRowSx}>
            <SignalBadge viewer={viewer} signalName={entry.name} plcType={viewer.signalStore?.getType(entry.name)}
              direction={entry.direction === 'PLCInput' ? 'input' : entry.direction === 'PLCOutput' ? 'output' : 'unknown'} />
          </Box>
          <SignalUsageButton viewer={viewer} name={entry.name} />
        </Box>;
        return <TreeNodeRow key={key} id={id(key)}
          row={{ node, rowKey: key, depth: 0, posInSet: item.index + 1, setSize: rows.length }}
          expanded={noExpansion} onToggleExpand={() => {}} getEffectiveVisible={row => hierarchyRowVisible(viewer, row)}
          viewer={viewer} signalStore={viewer.signalStore} logicEngine={viewer.logicEngine}
          selected={selected.includes(node.object)} rowHeight={height} virtualStyle={style}
          onSelect={(_, mods) => select(item.index, mods)}
          onHover={gestures?.onHover ?? (() => {})} onDoubleClick={gestures?.onDoubleClick ?? (() => {})}
          onContextMenu={gestures?.onContextMenu} />;
      })}
    </div>
  </Box>;
}

export function SelectionSignalsHierarchySection({ viewer, sectionId }: HierarchySectionProps) {
  const { mode, shown, selection, goUp } = useSelectionSignals(viewer);
  const panel = useContext(HierarchyRowActions)?.panelRef;
  const focus = useRef<'show' | 'mode' | null>(null);
  const show = useRef<HTMLButtonElement>(null);
  const select = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (mode === 'Off' && focus.current === 'show') {
      show.current?.focus();
      focus.current = null;
    } else if (mode === 'Selection' && focus.current === 'mode') {
      if (!shown && selection.primaryNode) return;
      if (shown) select.current?.focus();
      else panel?.current?.querySelector<HTMLElement>('[role="tree"]')?.focus();
      focus.current = null;
    }
  }, [mode, panel, selection, shown]);
  if (mode === 'Off') return <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    px: 1, py: 0.5, borderTop: 1, borderColor: FIELD_BORDER_HOVER, color: INK_MID,
    fontFamily: theme => theme.typography.fontFamily, fontSize: FS.label }}>
    <span>Signals · off</span>
    <ButtonBase ref={show} aria-label="Show signals of the selection" aria-expanded={false}
      sx={{ px: 1, py: 0.5, color: ACCENT, fontWeight: 600, fontSize: FS.label,
        '&:focus-visible': { outline: '1px solid' } }}
      onClick={() => {
        focus.current = 'mode';
        void setSignalsMode(viewer, 'Selection');
      }}>Show</ButtonBase>
  </Box>;
  if (!shown) return null;
  const { node, rows, unresolved } = shown;
  const root = resolveSignalAnchor(viewer, node, true).node;
  const parents: Object3D[] = [];
  if (node !== root) {
    for (let p = node.parent; p; p = p.parent) {
      if (viewer.registry?.getPathForNode(p)) parents.unshift(p);
      if (p === root) break;
    }
  }
  const label = node.name || viewer.registry?.getPathForNode(node) || node.type;
  const path = [...parents.map(parent => parent.name), label].join(' › ');
  const count = ' · ' + rows.length + (unresolved ? ' · ' + unresolved + ' unresolved' : '');
  const compact = path.length > 36;
  return <SignalsSplit count={rows.length} header={
    <Box sx={{ borderTop: rows.length ? 0 : 1, borderColor: FIELD_BORDER_HOVER, display: 'flex', alignItems: 'center', gap: 0.5,
      px: 1, py: 0.75, flexShrink: 0, containerType: 'inline-size', fontFamily: theme => theme.typography.fontFamily, color: INK_MID, fontSize: FS.label }}>
      <Box data-testid="selection-signals-heading" role="heading" aria-level={2} title={path} aria-label={'Signals · ' + path + count}
        sx={{ display: 'flex', alignItems: 'center', whiteSpace: 'pre',
          flex: 1, minWidth: 0, flexWrap: 'wrap', overflow: 'hidden' }}>
        <Box component="strong" sx={{ fontSize: FS.micro, textTransform: 'uppercase' }}>Signals</Box>
        {' · '}
        {parents.length > 0 && <Box sx={{ display: 'flex', color: ACCENT,
          '& button': { fontSize: 'inherit', whiteSpace: 'pre' },
          '& button:last-child::before': { content: '"…"', display: compact ? 'inline' : 'none' },
          '& button:not(:last-child), & .ancestor': { display: compact ? 'none' : 'inline-flex' },
          '@container (max-width: 17rem)': {
            '& button:not(:last-child), & .ancestor': { display: 'none' },
            '& button:last-child::before': { display: 'inline' },
          } }}>
          {parents.map(ancestor => <ButtonBase key={ancestor.uuid} title={path}
            aria-label={'Show ' + ancestor.name + ' signals'} onClick={() => goUp(ancestor)}>
            <span className="ancestor">{ancestor.name}</span>{' › '}
          </ButtonBase>)}
        </Box>}
        <Box component="span" sx={{ minWidth: 0, maxWidth: '14em', overflow: 'hidden', textOverflow: 'ellipsis', color: INK_HIGH, fontWeight: 600 }}>
          {label}
        </Box>
        <Box component="span" sx={{ ...NUMERIC_SX, flexShrink: 0 }}>
          {' · ' + rows.length}
        </Box>
        {unresolved > 0 && <Box component="span" sx={NUMERIC_SX}>{' · ' + unresolved + ' unresolved'}</Box>}
      </Box>
      <SignalsModeSelect onOff={() => { focus.current = 'show'; }} inputRef={select} />
    </Box>
  }>
    {rows.length ? <SignalRows key={node.uuid} viewer={viewer} sectionId={sectionId} rows={rows} selected={selection.nodes} />
      : <Box sx={{ px: 1, pb: 1, fontSize: FS.body, color: INK_MID }}>No signals for selection</Box>}
  </SignalsSplit>;
}
