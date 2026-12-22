// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** The registry checks this gate before loading the body; shared with the lazy refusal table. */
export const INTEGRATION_READ_ONLY_REFUSAL = {
  reason: 'This document is read-only. Open a writable project document first.',
  details: { code: 'integration-read-only-document' },
};
