// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Fragment, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Box, Typography } from '@mui/material';
import { ChevronRight, ExpandMore } from '@mui/icons-material';
import { inspectorComponentGroups, inspectorComponentGroupMembers, inspectorComponentGroupsVersion,
  subscribeInspectorComponentGroups, type InspectorComponentGroup } from './rv-inspector-component-group-registry';
import { useInspectorFieldReveal } from './inspector-field-touch';
import { ACCENT, FS } from './shared-sx';
import { componentColor } from './rv-inspector-helpers';

interface ComponentData { type: string; data: Record<string, unknown> }
interface Props {
  components: readonly ComponentData[];
  nodePath: string;
  renderComponent: (component: ComponentData, embedded: boolean) => ReactNode;
}
function ComponentGroup({ group, components, nodePath, renderComponent }: Props & { group: InspectorComponentGroup }) {
  const [expanded, setExpanded] = useState(true);
  const reveal = useInspectorFieldReveal();
  useEffect(() => {
    if (reveal?.path === nodePath && components.some(c => c.type === reveal.componentType)) setExpanded(true);
    // A new reveal opens the group without changing the user's collapse preference.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.seq]);
  const members = inspectorComponentGroupMembers(group.id);
  const color = componentColor(group.anchor);
  return <Box>
    <Box role="button" tabIndex={0} aria-label={group.label} aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)} onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setExpanded(value => !value); }
      }} sx={{ display: 'flex', alignItems: 'center', px: 1, py: .375, minHeight: 24, cursor: 'pointer',
        bgcolor: color + '11', borderBlock: `1px solid ${color}22`,
        '&:focus-visible': { outline: `1px solid ${ACCENT}` } }}>
      {expanded ? <ExpandMore sx={{ fontSize: 16, color }} /> : <ChevronRight sx={{ fontSize: 16, color }} />}
      <Typography sx={{ fontSize: FS.label, fontWeight: 700, color }}>{group.label}</Typography>
    </Box>
    {/* Keep sections mounted while collapsed so reveal and in-flight draft guards remain active. */}
    <Box sx={{ display: expanded ? undefined : 'none' }}>
      {components.map(component => <Box key={component.type}>
        {component.type !== group.anchor && <Typography sx={{ px: 1, pt: 1, fontSize: FS.label, fontWeight: 600 }}>
          {members.find(member => member.componentType === component.type)?.label}
        </Typography>}
        {renderComponent(component, true)}
      </Box>)}
    </Box>
  </Box>;
}
/** Both authored and pathless real components use this same, type-neutral composition. */
export function InspectorComponentList({ components, nodePath, renderComponent }: Props) {
  useSyncExternalStore(subscribeInspectorComponentGroups, inspectorComponentGroupsVersion);
  const grouped = new Map<string, { group: InspectorComponentGroup; components: ComponentData[] }>();
  const consumed = new Set<string>();
  for (const group of inspectorComponentGroups()) {
    const anchor = components.find(component => component.type === group.anchor && !consumed.has(component.type));
    if (!anchor) continue;
    const entries = [anchor]; consumed.add(anchor.type);
    for (const member of inspectorComponentGroupMembers(group.id)) {
      const component = components.find(c => c.type === member.componentType && !consumed.has(c.type));
      if (component) { entries.push(component); consumed.add(component.type); }
    }
    grouped.set(anchor.type, { group, components: entries });
  }
  return <>{components.map(component => {
    const entry = grouped.get(component.type);
    if (entry) return <ComponentGroup key={entry.group.id} {...entry} nodePath={nodePath} renderComponent={renderComponent} />;
    // The list owns the key: a caller's renderComponent need not set one.
    return consumed.has(component.type) ? null : <Fragment key={component.type}>{renderComponent(component, false)}</Fragment>;
  })}</>;
}
