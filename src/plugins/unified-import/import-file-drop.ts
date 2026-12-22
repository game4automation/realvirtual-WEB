// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Snapshot handles synchronously while the drop data store is readable. */
export function captureImportDrop(data: DataTransfer): Promise<File[]> {
  const fallback = Array.from(data.files);
  const entries = Array.from(data.items).map(item => item.webkitGetAsEntry?.() ?? null);
  const handles = Array.from(data.items).map(item => {
    const get = (item as DataTransferItem & { getAsFileSystemHandle?: () => Promise<FileSystemHandle | null> }).getAsFileSystemHandle;
    return get ? get.call(item).catch(() => null) : Promise.resolve(null);
  });
  return (async () => {
    const files: File[] = [];
    async function walk(handle: FileSystemHandle, prefix: string): Promise<void> {
      if (handle.kind === 'file') {
        const file = await (handle as FileSystemFileHandle).getFile();
        Object.defineProperty(file, 'webkitRelativePath', { value: prefix + file.name, configurable: true });
        files.push(file);
      } else {
        const directory = handle as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
        for await (const child of directory.values()) await walk(child, prefix + handle.name + '/');
      }
    }
    async function walkEntry(entry: FileSystemEntry, prefix: string): Promise<void> {
      if (entry.isFile) {
        const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
        Object.defineProperty(file, 'webkitRelativePath', { value: prefix + file.name, configurable: true });
        files.push(file);
      } else {
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        for (;;) {
          const children = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
          if (!children.length) break;
          for (const child of children) await walkEntry(child, prefix + entry.name + '/');
        }
      }
    }
    const resolved = await Promise.all(handles);
    for (const [i, handle] of resolved.entries()) {
      if (handle) await walk(handle, '');
      else if (entries[i]) await walkEntry(entries[i]!, '');
      else if (fallback[i]) files.push(fallback[i]);
    }
    return files.length ? files : fallback;
  })();
}

