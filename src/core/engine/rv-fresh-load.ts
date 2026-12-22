// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-fresh-load.ts — the load policy behind `?fresh=1` (plan-2677 F6).
 *
 * A debug URL switch like `?noresume=1`, without a release gate. With it, this page load reads
 * nothing from and writes nothing to the persistent byte caches of the `?project=&doc=` path:
 * the GLB blob cache (network with `cache: 'reload'`), no eviction after a parse error, no CAD
 * or parametric cache, no automatic draft and no session resume. Nothing is deleted or
 * overwritten: a draft, a cache entry and the remembered session stay exactly where they are
 * for the next normal load. The viewer registers no service worker, so there is none to bypass.
 *
 * Read once, when the module is evaluated, from the address bar as the page was opened; a later
 * `replaceState` (the `?doc=` normalisation) does not change the decision for this load.
 */

import { isSessionOnly } from '../rv-session-policy';

/** True when `search` carries `fresh=1`. */
export function freshParamOf(search: string): boolean {
  return new URLSearchParams(search).get('fresh') === '1';
}

const fromUrl = typeof location !== 'undefined' && freshParamOf(location.search);
let override: boolean | null = null;

/** The load policy of this page: true means bypass every persistent byte cache, never write one. */
export function isFreshLoad(): boolean {
  // plan-2852 P1b A (D29): a session-only page runs every load like `?fresh=1`: one mechanism, no second one.
  return override ?? (fromUrl || isSessionOnly());
}

/** Test seam: force the policy (`null` restores the address-bar value). */
export function _setFreshLoadForTests(value: boolean | null): void {
  override = value;
}
