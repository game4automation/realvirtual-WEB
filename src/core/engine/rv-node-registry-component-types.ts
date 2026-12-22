// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * A component type key is a SIGNAL type (a PLC signal node), not a signal
 * CONSUMER. Used by the parent-walk to skip past `Signals` container children
 * and stop at the first owning NON-signal component (Drive/Sensor/…), and by
 * `buildPreBakeRegistry` to index signal nodes without pulling the whole signal
 * construction stack (and its drive imports) into `prepare`. Kept local to
 * avoid importing rv-inspector-helpers (which imports from the engine — would
 * create a cycle).
 *
 * Deliberately a PREFIX test rather than the `SIGNAL_TYPES` list: it must keep
 * answering for a signal type added later without a second edit site.
 */
export function isSignalComponentTypeKey(type: string): boolean {
  return type.startsWith('PLCInput') || type.startsWith('PLCOutput');
}

/**
 * Bare component name from a Unity componentType.
 *
 * The GLB serializer writes the C# type NAMESPACED (`realvirtual.MachiningTool`,
 * `UnityEngine.Transform`), while every TypeScript component is registered under its
 * bare name (`MachiningTool`). Callers that compare exactly must strip the namespace
 * first, or the component is reported as unknown even though it exists.
 *
 * `UnityEngine.Transform` is deliberately NOT stripped: `resolve()` treats that exact
 * string as the wire contract for a plain node reference, and a bare `Transform` is
 * not a component the registry knows.
 */
export function stripComponentNamespace(componentType: string): string {
  if (!componentType || componentType === 'UnityEngine.Transform') return componentType;
  const dot = componentType.lastIndexOf('.');
  return dot >= 0 ? componentType.slice(dot + 1) : componentType;
}

