// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The one backdrop every document thumbnail is captured on and shown on: the
 * opaque base of the Glass Window tier (Private DESIGN.md). A design token like
 * those in `hmi/shared-sx.ts`, kept in this leaf module so it costs nothing in
 * the eager start graph — the capture and every thumbnail surface load on
 * demand.
 */
export const THUMBNAIL_BACKDROP = '#181818';
