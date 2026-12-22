// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** CacheStorage double for Node integration tests; production cache keys and reads stay real. */
export function memoryCacheStorage() {
  const buckets = new Map<string, Map<string, Response>>();
  const keyOf = (request: RequestInfo) => typeof request === 'string' ? request : request.url;
  return {
    async open(name: string) {
      let entries = buckets.get(name);
      if (!entries) { entries = new Map(); buckets.set(name, entries); }
      const store = entries;
      return {
        async match(request: RequestInfo) { return store.get(keyOf(request))?.clone(); },
        async put(request: RequestInfo, response: Response) { store.set(keyOf(request), response.clone()); },
        async delete(request: RequestInfo) { return store.delete(keyOf(request)); },
        async keys() { return [...store.keys()].map(url => new Request(url)); },
      };
    },
    async delete(name: string) { return buckets.delete(name); },
  };
}
