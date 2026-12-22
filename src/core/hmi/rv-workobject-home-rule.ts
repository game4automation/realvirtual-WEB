// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { FieldWriteContext } from '../engine/rv-component-registry';
import { registerFieldCandidateCheck } from '../engine/rv-field-candidate-checks';
import { carriedRootKeysOf } from '../engine/rv-carried-root-keys';

export const WORKOBJECT_HOME_PLACED_REFUSAL = 'ikpath-workobject-home-placed-unsupported: Edit the WorkObject home in the IKPath document; placed-content overrides are not supported yet.';
export function workObjectHomeRefusal(context?: Pick<FieldWriteContext, 'registry' | 'node'>): string | undefined {
  if (!context) return 'ikpath-workobject-home-context-unavailable: The IKPath document is unavailable.';
  if (context && (context.registry.docOccurrenceOf(context.node)
    || carriedRootKeysOf(context.node).some(key => key.replace(/_\d+$/, '') === 'IKPath')))
    return WORKOBJECT_HOME_PLACED_REFUSAL;
}
let installed = false;
export function registerWorkObjectHomeWriteRule(): void {
  if (installed) return;
  installed = true;
  registerFieldCandidateCheck('IKPath', (_data, changes, _address, context): Record<string, string> => {
    const reason = workObjectHomeRefusal(context);
    if (!reason) return {};
    const errors: Record<string, string> = {};
    for (const field of ['WorkObjectHomePos', 'WorkObjectHomeRot']) if (Object.hasOwn(changes, field)) errors[field] = reason;
    return errors;
  }, { before: true });
  registerFieldCandidateCheck('AssetOverrides', (_data, changes): Record<string, string> => {
    const containsHome = (value: unknown): boolean => {
      if (!value || typeof value !== 'object') return false;
      const bag = (value as Record<string, unknown>).byAddress;
      if (!bag || typeof bag !== 'object') return false;
      return Object.values(bag).some(patch => patch && typeof patch === 'object'
        && Object.entries(patch).some(([type, data]) => data && typeof data === 'object'
          && (type.replace(/_\d+$/, '') === 'IKPath'
            && ['WorkObjectHomePos', 'WorkObjectHomeRot'].some(field => Object.hasOwn(data, field))
            || type.replace(/_\d+$/, '') === 'AssetOverrides' && containsHome(data))));
    };
    return containsHome(changes) ? { byAddress: WORKOBJECT_HOME_PLACED_REFUSAL } : {};
  }, { before: true });
}
