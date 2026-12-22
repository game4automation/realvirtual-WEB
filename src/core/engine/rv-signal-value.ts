// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** The value of a signal in the SignalStore: boolean, number or text (plan-2370). Neutral engine-core module so embed and the public PLC surface can name it without reaching into interfaces/. */
export type SignalValue = boolean | number | string;
