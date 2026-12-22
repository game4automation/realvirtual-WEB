// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Trust is read from the live occurrence and the loader's gates, never from payload extras. */
import type { Object3D } from 'three';
import type { SignatureState } from '../persistence/rv-sig-verify';
import type { PlacementInstancer } from './rv-placement-instancer';
import { effectivePlacedState, isPlacedChainGated } from './rv-placement-integrate';
import { weakestSignatureState } from './rv-glb-compose';
import { byteOriginOf } from './rv-script-trust';
import { computeWebComponentNodePath } from './rv-web-component-registry';
import { getAssetOverrides, getAssetReference } from './rv-asset-reference';
import { IntegrationRefusal } from './rv-reference-integrate-refusals';
import { identityIdOf } from './rv-decode-identity';

export interface IntegrationTrustHost {
  placements: PlacementInstancer;
  getSignatureState(): SignatureState;
  allowUntrustedLogic: boolean;
  scriptsAllowedFor?: (path: string) => boolean;
}

/** Inactive/routed script patches have no live script root whose permission can
 * be queried. Losing their authoring file's boundary would lose that consent. */
function assertScriptOverrides(node: Object3D, part: string): void {
  const pending: unknown[] = [getAssetOverrides(node)];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    const overrides = value as Record<string, unknown>;
    for (const map of [overrides.byAddress, overrides.legacyByPath]) {
      if (!map || typeof map !== 'object') continue;
      for (const patch of Object.values(map)) {
        if (!patch || typeof patch !== 'object') continue;
        if ('WebComponent' in patch) throw new IntegrationRefusal('integration-script-overrides', `${part}, ${node.name}`);
        if ('AssetOverrides' in patch) pending.push(patch.AssetOverrides);
      }
    }
  }
}

/** Also used again immediately before committing, since consent can change during a read. */
export function assertIntegrationTrust(host: IntegrationTrustHost, source: Object3D, visible?: Object3D,
  checked = new Set<Object3D>(),
): void {
  if (visible && checked.has(visible)) return;
  if (visible) checked.add(visible);
  const part = `${visible?.name ?? source.name} (${getAssetReference(visible ?? source)?.assetId ?? source.name})`;
  const instance = visible ? host.placements.instanceOf(visible) : null;
  if (!visible || !instance || !host.placements.isPlacementRegistered(visible)) {
    throw new IntegrationRefusal(host.placements.state === 'materializing'
      ? 'integration-reference-loading' : 'integration-trust-unknown', part);
  }
  const own = instance.baked.signatureState;
  const document = host.getSignatureState();
  if (!own || !document) throw new IntegrationRefusal('integration-trust-unknown', part);
  const effective = effectivePlacedState(instance.chainState, own);
  if (isPlacedChainGated(instance.chainState, own, document, host.allowUntrustedLogic)) {
    throw new IntegrationRefusal('integration-logic-gated', part);
  }
  if (effective !== document && weakestSignatureState(effective, document) === effective) {
    throw new IntegrationRefusal('integration-trust-lower', part);
  }
  // Script permission belongs to the WebComponent plugin. Ask its existing public
  // gate, including ancestor origins, manual stops and live-connection consent.
  // A foreign script would become local authored code on reload even after a
  // session consent, so that provenance loss is refused separately.
  const liveScripts = new Set<string>();
  const inspect = (node: Object3D): void => {
    assertScriptOverrides(node, part);
    const ref = getAssetReference(node);
    if (node !== visible && ref && !ref.embedded) {
      if (ref.enabled === false) return;
      const nested = host.placements.instanceOf(node);
      if (!nested) throw new IntegrationRefusal('integration-trust-unknown', `${part}, ${node.name}`);
      // Even a retained reference loses its containing trust boundary. Read its
      // existing bake, without acquiring or changing the referenced source.
      assertIntegrationTrust(host, nested.baked.template, node, checked);
      return;
    }
    if (node.userData.realvirtual?.WebComponent !== undefined) {
      if (!host.scriptsAllowedFor?.(computeWebComponentNodePath(node))) {
        throw new IntegrationRefusal('integration-logic-gated', `${part}, ${node.name}`);
      }
      const id = identityIdOf(node);
      if (id) liveScripts.add(id);
      for (let boundary: Object3D | null = visible; boundary; boundary = boundary.parent) {
        if (boundary !== visible && !getAssetReference(boundary)
          && typeof boundary.userData._layoutId !== 'string' && typeof boundary.userData._layoutNestedOf !== 'string') continue;
        if (byteOriginOf(boundary).originClass === 'foreign-or-unknown') {
          throw new IntegrationRefusal('integration-trust-lower', `${part}, ${node.name}`);
        }
      }
    }
    node.children.forEach(inspect);
  };
  inspect(visible);
  const inspectSource = (node: Object3D): void => {
    assertScriptOverrides(node, part);
    const ref = getAssetReference(node);
    if (node !== source && ref && !ref.embedded) return;
    if (node.userData.realvirtual?.WebComponent !== undefined) {
      const id = identityIdOf(node);
      // A carried source root is represented by the placement itself. Otherwise
      // insist on identity: a bake/override may have hidden a source script.
      if (!(id && liveScripts.has(id))
        && !(node === source && visible.userData.realvirtual?.WebComponent !== undefined)) {
        throw new IntegrationRefusal('integration-trust-unknown', `${part}, ${node.name}`);
      }
    }
    node.children.forEach(inspectSource);
  };
  inspectSource(source);
}

/** The marker drops the document signature too. An unrelated weaker placement
 * must not start running merely because another part was integrated. */
export function assertDocumentIntegrationTrust(host: IntegrationTrustHost, root: Object3D): void {
  if (host.getSignatureState() !== 'valid') return;
  const checked = new Set<Object3D>();
  root.traverse(node => {
    const ref = getAssetReference(node);
    if (node === root || !ref || ref.embedded || checked.has(node)) return;
    const instance = host.placements.instanceOf(node);
    if (!instance) throw new IntegrationRefusal(ref.enabled === false
      ? 'integration-disabled-trust-unknown' : 'integration-trust-unknown', node.name);
    assertIntegrationTrust(host, instance.baked.template, node, checked);
  });
}
