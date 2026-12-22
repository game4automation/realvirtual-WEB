// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// One initFragmentSecret() call per file: browser vitest cannot reset modules (plan-2353 Phase 3b).
import { afterEach, describe, expect, it } from 'vitest';
import { initFragmentSecret } from '../src/core/hmi/password-gate';

const original = location.href;
afterEach(() => { history.replaceState(null, '', original); });
describe('opening token scrub', () => {
  it('scrubs malformed tokens too and removes them from the address', () => {
    history.replaceState(null, '', `${location.pathname}#tk=bad!&public=yes`);
    initFragmentSecret();
    expect(location.hash).toBe('#public=yes');
  });
});
