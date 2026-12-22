// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Shared engine/host leaf: optional idle-frame work, without loading a feature. */
export type RenderIdleHook = (host: object, frameStamp?: number) => void;

let idleHook: RenderIdleHook | null = null;

/** The owning module may keep its hook for its lifetime, or clear it with null. */
export function setRenderIdleHook(hook: RenderIdleHook | null): void {
  idleHook = hook;
}

/** Empty dispatch is constant time and retains neither the host nor the stamp. */
export function runRenderIdleHook(host: object, frameStamp?: number): void {
  idleHook?.(host, frameStamp);
}
