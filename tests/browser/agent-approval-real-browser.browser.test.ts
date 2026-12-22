// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, it } from 'vitest';

describe.skip('plan-2400: needs a CONNECT-served page (run in the Phase 5 acceptance)', () => {
  it.todo('A real browser on a CONNECT-served page can GET /agent-approval with X-RV-Local-Page: 1 and no Origin header.');
  it.todo('A real browser using the CONNECT dev proxy can read same-origin agent approval.');
  it.todo('A foreign page on 127.0.0.1 cannot read agent approval, even with a valid gateway or developer key.');
  it.todo('Missing Sec-Fetch-Site, same-site, a foreign Origin or Host, or a missing local-page header is rejected.');
});
