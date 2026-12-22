// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { withoutLegacyArrays } from './rv-project-documents';
import type { RvProject } from './rv-project-types';

/** Compare the complete persisted content, ignoring only the project's own timestamp. */
export function manifestContentEquals(a: RvProject, b: RvProject): boolean {
  const content = (project: RvProject): string => {
    const out = { ...withoutLegacyArrays(project) };
    delete out.modifiedAt;
    // Sort object keys at every depth; array order and all unknown fields still count.
    return JSON.stringify(out, (_key, value: unknown) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
      const record = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
    });
  };
  return content(a) === content(b);
}
