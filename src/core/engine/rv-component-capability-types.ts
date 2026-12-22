// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export type PickMode = 'none' | 'select' | 'action';

/** UI-facing declarations — hierarchy badge, filter dropdown, tooltip, inspector. */
export interface ComponentUiCapabilities {
  /** Badge color (hex) in the hierarchy browser. Default: the registry's DEFAULT_BADGE_COLOR. */
  badge?: string;
  /** Label in the search/filter dropdown and the visibility auto-filters; also
   *  the membership test of the exclusive hover mode. null = not filterable. */
  filter?: string | null;
  /** Coarse category id for the hierarchy filter chips and the search grouping
   *  (plan-597; ids in `CATEGORY_ORDER`, rv-component-category.ts). The
   *  `filter` label is the fine second level inside the category. null = derive
   *  (built-in rule, else 'other'); an unknown id is normalised to 'other'. */
  category?: string | null;
  /** Tooltip content type (key in tooltip-registry). null = no tooltip. */
  tooltip?: string | null;
  /** Tooltip section priority — HIGHER renders first in the bubble (hover AND pinned). Default: 5 */
  priority?: number;
  /** Clicking an already selected node may request a tooltip pin. Default: true. */
  pinOnClick?: boolean;
  /** Hide the component from the Property Inspector and the hierarchy chips. Default: false */
  hidden?: boolean;
}

