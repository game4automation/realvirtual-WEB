// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { readLocalStorage } from '../../core/rv-safe-storage';
import { importFormatRegistry } from '../../core/import/rv-import-formats';
import { importProviderRegistry, fileExtensionOf, type CadImportProvider, type ImportFileGroup } from '../../core/import/rv-import-provider';
import type { ImportNotice } from '../../core/import/rv-import-format-types';
import { optionValue, setOptionValue, type OptionData } from './import-options-form';

export function initialOptionData(provider: CadImportProvider, formatId: string, defaultOverrides: OptionData = {}): OptionData {
  let data: OptionData = {};
  for (const field of provider.options?.[formatId] ?? []) data = setOptionValue(field, data, optionValue(field, defaultOverrides));
  try {
    const saved: unknown = JSON.parse(readLocalStorage(`rv.import.options.${formatId}`) ?? '{}');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      const restored = provider.prepareOptions?.(saved as OptionData) ?? saved;
      for (const [key, value] of Object.entries(restored)) {
        data[key] = value && typeof value === 'object' ? { ...(data[key] as OptionData), ...value } : value;
      }
    }
  } catch { /* Defaults remain usable with damaged or unavailable storage. */ }
  return provider.prepareOptions?.(data) ?? data;
}
export function applyNoticeDefaults(provider: CadImportProvider, formatId: string, data: OptionData, notices: readonly ImportNotice[], touched: ReadonlySet<string>): OptionData {
  let next = data;
  for (const notice of notices) {
    const change = notice.setDefault;
    const field = provider.options?.[formatId]?.find(f => f.key === change?.key);
    if (change && field && !touched.has(field.key)) next = setOptionValue(field, next, change.value);
  }
  return provider.prepareOptions?.(next) ?? next;
}
export function groupCompanions(group: ImportFileGroup): string[] {
  return [...group.files, ...group.dependencies].map(f => fileExtensionOf(f.name));
}
export const zipImportMessage = () => 'ZIP archives are only supported for SolidWorks/Parasolid/NX packs';

export async function expandImportContainers(files: readonly File[], ensure: (owner: string) => Promise<unknown>): Promise<File[]> {
  let expanded = [...files];
  for (const registered of importProviderRegistry.list()) {
    if (!registered.containers?.some(ext => expanded.some(f => fileExtensionOf(f.name) === ext))) continue;
    const formats = registered.formats ?? registered.importFormats?.map(f => f.id) ?? [];
    const owner = importFormatRegistry.raw().find(([owner, declarations]) => !owner.startsWith('provider:') && declarations.some(f => formats.includes(f.id)))?.[0];
    if (owner) await ensure(owner);
    const provider = importProviderRegistry.get(registered.id) ?? registered;
    if (!provider.expand) continue;
    const containers = expanded.filter(f => provider.containers?.includes(fileExtensionOf(f.name)));
    const contents = await provider.expand(containers);
    expanded = [...expanded.filter(f => !containers.includes(f)), ...contents];
  }
  return expanded;
}
