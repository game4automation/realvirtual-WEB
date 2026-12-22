import { closeSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Decimal MB: the contract says 2 MB, not 2 MiB.
export const FIXTURE_MAX_BYTES = 2_000_000;

/** Inspect only the header; an LFS checkout must enforce the same payload limit as a hydrated one. */
export function fixturePayloadSize(header: string, diskBytes: number): number {
  if (!header.startsWith('version https://git-lfs.github.com/spec/v1')) return diskBytes;
  const match = /^size (\d+)\r?$/m.exec(header);
  const size = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(size) || size < 0 || !/^oid sha256:[a-f0-9]{64}\r?$/m.test(header)) {
    throw new Error('Invalid Git LFS fixture pointer');
  }
  return size;
}

export function fixtureSizeViolation(path: string, size: number, exceptions: Readonly<Record<string, number>>): string | null {
  const cap = Object.hasOwn(exceptions, path) ? exceptions[path] : FIXTURE_MAX_BYTES;
  return size > cap ? `${path}: payload ${size} bytes exceeds ${cap} bytes` : null;
}

export function fixtureSizeViolations(root: string, exceptions: Readonly<Record<string, number>>): string[] {
  const failures: string[] = [];
  function walk(rel: string) {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      const abs = join(root, path);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const fd = openSync(abs, 'r');
        const header = Buffer.alloc(1024);
        let length: number;
        try { length = readSync(fd, header, 0, header.length, 0); } finally { closeSync(fd); }
        const size = fixturePayloadSize(header.subarray(0, length).toString('utf8'), lstatSync(abs).size);
        const violation = fixtureSizeViolation(path, size, exceptions);
        if (violation) failures.push(violation);
      } else failures.push(`${path}: fixture must be a regular file or directory`);
    }
  }
  walk('');
  return failures.sort();
}
