import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { fixturePayloadSize, fixtureSizeViolation, fixtureSizeViolations, FIXTURE_MAX_BYTES } from './helpers/fixture-size';

describe('fixture payload budget (files-models rule 9)', () => {
  it('keeps every WEB fixture at or below 2 MB, with no exceptions', () => {
    expect(fixtureSizeViolations(fileURLToPath(new URL('./fixtures/', import.meta.url)), {})).toEqual([]);
  });

  it('enforces payload bytes in an LFS pointer, including CRLF', () => {
    const pointer = `version https://git-lfs.github.com/spec/v1\r\noid sha256:${'a'.repeat(64)}\r\nsize 2000001\r\n`;
    const size = fixturePayloadSize(pointer, pointer.length);
    expect(size).toBe(2_000_001);
    expect(fixtureSizeViolation('new.glb', size, {})).toContain('exceeds');
    expect(fixtureSizeViolation('small.glb', FIXTURE_MAX_BYTES, {})).toBeNull();
  });

  it('refuses malformed pointers instead of budgeting their tiny text', () => {
    expect(() => fixturePayloadSize('version https://git-lfs.github.com/spec/v1\nsize nope\n', 80)).toThrow(/pointer/);
  });

  it('does not exempt a new path just because another path has an exception', () => {
    expect(fixtureSizeViolation('new.glb', 3_000_000, { 'legacy.glb': 3_000_000 })).toContain('2000000');
  });
});
