// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Integration writes mappings onto their exact slot owner. Free-node readers keep
 * their existing own scope; addresses are document-relative, never carrier-relative.
 * This is a container move, not a second inventory of document references. */
import type { Object3D } from 'three';
import { getSignalSlotFields } from './rv-component-registry';
import { identityIdOf } from './rv-decode-identity';
import { parseNodeAddress } from './rv-node-id';
import { IntegrationPlanError, integrationNodes } from './rv-reference-integrate-plan';
import type { ForwardMap } from './rv-reference-integrate-map';

type Mapping = Record<string, unknown>;
export interface IntegrationSignalLinks { carrierId: string | null; mappings: Mapping[] }
const rvOf = (node: Object3D): Record<string, unknown> => node.userData.realvirtual ?? {};
const record = (value: unknown): value is Mapping => !!value && typeof value === 'object' && !Array.isArray(value);
function unbindable(mapping: Mapping, why: string): never {
  throw new IntegrationPlanError('integration-signal-mapping-unbindable',
    `Signal "${String(mapping.signal ?? '(unnamed)')}", slot "${String(mapping.slot ?? '(missing)')}" (component "${String(mapping.componentType ?? '(unspecified)')}", kind "${String(mapping.kind ?? 'mapped-signal')}"): ${why}. Unbind this mapping before integrating.`);
}

/** Remove source containers from the PRIVATE copy before the root dissolves. */
export function takeIntegrationSignalLinks(nodes: readonly Object3D[]): IntegrationSignalLinks[] {
  const result: IntegrationSignalLinks[] = [];
  for (const node of nodes) {
    const rv = rvOf(node); const links = rv.SignalLinks;
    if (links === undefined) continue;
    if (!record(links) || !Array.isArray(links.Mappings)) unbindable({}, 'the SignalLinks container is invalid');
    if (Object.keys(links).some(key => key !== 'Mappings')) unbindable({}, 'the SignalLinks container has unsupported fields');
    if (links.Mappings.length === 0) continue; // an empty, unchanged component stays verbatim
    result.push({ carrierId: identityIdOf(node), mappings: links.Mappings.map(value => {
      if (!record(value)) return unbindable({}, 'the stored mapping is invalid');
      return { ...value };
    }) });
    delete rv.SignalLinks;
  }
  return result;
}

export function relocateIntegrationSignalLinks(
  placement: Object3D, forward: ForwardMap, sourceLinks: readonly IntegrationSignalLinks[], placementMappings: readonly Mapping[],
): void {
  const nodes = new Map(integrationNodes(placement).flatMap(node => {
    const id = identityIdOf(node); return id ? [[id, node] as const] : [];
  }));
  const pending: Array<{ target: Object3D; mapping: Mapping }> = [];
  const add = (original: Mapping, sourceCarrier?: string | null): void => {
    if (typeof original.componentAddress !== 'string' || !original.componentAddress.includes('#')) {
      unbindable(original, 'no explicit componentAddress identifies its slot owner');
    }
    const mapped = forward.contentRelative(original.componentAddress as string);
    if (mapped.unresolved) unbindable(original, 'the componentAddress is outside the integration map');
    const address = parseNodeAddress(mapped.address);
    const target = !address.occurrence ? nodes.get(address.nodeId) : undefined;
    if (!target || rvOf(target).AssetReference) unbindable(original, 'the owner is not an owned node of this integration');
    if (sourceCarrier !== undefined && sourceCarrier !== identityIdOf(target!)) {
      unbindable(original, 'the source container does not belong to its own slot owner');
    }
    // resolveBindableSlots ALWAYS visits its own root. It also needs a live
    // NodeRegistry, resolved component instances/SlotIO and a SignalStore; the
    // file tree being inserted has none of those. Do not fabricate them or guess
    // synthetic runtime slots from their names. Only own schema slots are proved
    // here; runtime-only/synthetic slots remain an explicit, named refusal.
    const candidates = Object.keys(rvOf(target!)).filter(component =>
      getSignalSlotFields(component).some(field => field.field === original.slot));
    if (candidates.length !== 1 || (typeof original.componentType === 'string' && original.componentType !== candidates[0])) {
      unbindable(original, 'the addressed node has no unique own schema slot of this component and name; runtime-only or synthetic slots require instance and signal-store resolution, which is unavailable during integration');
    }
    const componentType = candidates[0]!;
    const values = rvOf(target!)[componentType] as Mapping;
    const wired = values?.[String(original.slot)];
    const field = getSignalSlotFields(componentType).find(field => field.field === original.slot)!;
    const kind = original.kind ?? 'mapped-signal'; // EXACTLY applyMappings' default
    if (!['mapped-signal', 'direct-property', 'direct-feedback'].includes(String(kind))
      || (kind === 'mapped-signal' && !(typeof wired === 'string' && wired || record(wired) && wired.type === 'ComponentReference' && (wired.address || wired.path)))
      || (kind !== 'mapped-signal' && wired !== null && wired !== undefined && wired !== '')
      || (kind === 'direct-property' && field.direction !== 'plcOutput')
      || (kind === 'direct-feedback' && field.direction !== 'plcInput')) {
      unbindable(original, 'the stored binding kind cannot bind this own slot');
    }
    const mapping: Mapping = { ...original, componentType, componentAddress: mapped.address };
    // fromStoredMapping derives '.' from #<this-node-id> only when no path masks it.
    delete mapping.componentPath;
    delete mapping.sourceUnresolved;
    if (sourceCarrier !== undefined && mapping.sourceKind === 'internal' && typeof mapping.sourceAddress === 'string') {
      // resolveSourceAddress reads ROOT_OCCURRENCE: for SignalLinks saved IN a
      // part, that part is itself the main document. This address still belongs
      // to that source file, so map it to the receiving document. Placement
      // mappings already belong to the receiving document; its final inventory
      // handles those. Neither form is relative to the SignalLinks carrier.
      const source = forward.contentRelative(mapping.sourceAddress);
      if (source.unresolved) unbindable(original, 'the internal source is outside the integration map');
      mapping.sourceAddress = source.address;
    }
    pending.push({ target: target!, mapping });
  };
  for (const links of sourceLinks) for (const mapping of links.mappings) add(mapping, links.carrierId);
  for (const mapping of placementMappings) add(mapping);
  // Check the complete move BEFORE writing any container, including links left by
  // a recursively integrated level or an override. Same slot names bind only once.
  const occupied = new Map<Object3D, Set<string>>();
  for (const { target, mapping } of pending) {
    let slots = occupied.get(target);
    if (!slots) {
      const links = rvOf(target).SignalLinks as { Mappings?: Mapping[] } | undefined;
      slots = new Set((links?.Mappings ?? []).map(entry => String(entry.slot)));
      occupied.set(target, slots);
    }
    const slot = String(mapping.slot);
    if (slots.has(slot)) throw new IntegrationPlanError('integration-signal-mapping-conflict',
      `Signal "${String(mapping.signal)}", slot "${slot}" on node ${identityIdOf(target)} would bind twice. Unbind the conflicting mapping before integrating.`);
    slots.add(slot);
  }
  for (const { target, mapping } of pending) {
    const rv = rvOf(target);
    const links = rv.SignalLinks as { Mappings: Mapping[] } | undefined;
    rv.SignalLinks = { ...links, Mappings: [...(links?.Mappings ?? []), mapping] };
  }
}
