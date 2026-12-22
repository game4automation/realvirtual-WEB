// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

export const NVL_STATUS_DETAILS = {
  framing: 'CodesysNvl', localBindAddress: '0.0.0.0', localPort: 1203,
  remoteHost: '127.0.0.1', remotePort: 1202, remote: '127.0.0.1:1202',
  invalidDatagrams: 0, foreignTelegrams: 42,
  foreignLists: [{ listId: 1, telegrams: 42 }],
  ownEcho: 0, lastSender: '127.0.0.1:50321',
  lists: [
    { listId: 101, name: 'PlcToTwin', direction: 'Receive', totalBytes: 120, telegrams: 1,
      telegramsSent: 0, telegramsReceived: 0, completeImages: 0, layoutMismatches: 0,
      lastCounter: 0, lastCompleteAgeMs: null, stale: true },
    { listId: 102, name: 'TwinToPlc', direction: 'Send', totalBytes: 64, telegrams: 1,
      telegramsSent: 310, telegramsReceived: 0, completeImages: 0, layoutMismatches: 0,
      lastCounter: 309, lastCompleteAgeMs: null, stale: false },
  ],
};
