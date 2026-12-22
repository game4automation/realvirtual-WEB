// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export type Args = { id: string };
export const implementation = { run: (args: Args) => args.id };
