declare const __RV_RELEASED_GATES__: readonly string[];
declare const __RV_KNOWN_GATES__: readonly string[];
const warned = new Set<string>();
export function isReleased(id: string): boolean {
  // Vite replaces the build defines with literals. Tests may override the released
  // ids with vi.stubGlobal before importing a registration or calling a surface.
  // This override is compiled out of production builds.
  if (import.meta.env.MODE === 'test' && Object.hasOwn(globalThis, '__RV_RELEASED_GATES__')) return (globalThis as typeof globalThis & { __RV_RELEASED_GATES__: readonly string[] }).__RV_RELEASED_GATES__.includes(id);
  if (typeof __RV_RELEASED_GATES__ !== 'undefined' && __RV_RELEASED_GATES__.includes(id)) return true;
  if (import.meta.env.DEV && !(typeof __RV_KNOWN_GATES__ !== 'undefined' && __RV_KNOWN_GATES__.includes(id)) && !warned.has(id)) {
    warned.add(id);
    console.warn(`[rv-release-gate] Unknown gate: ${id}`);
  }
  return false;
}
