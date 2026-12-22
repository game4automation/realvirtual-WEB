import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { listImportFormats } from '../src/core/import/rv-import-format-list';
import { ImportSupportedList } from '../src/plugins/unified-import/import-supported-list';
vi.mock('../src/core/import/rv-import-format-list', () => ({ listImportFormats: vi.fn(() => [{ id: 'test', label: 'Registered format', extensions: ['foo'], stage: 'beta', hint: 'A hint' }]) }));
afterEach(() => cleanup());

it('renders registered formats with stage and hint in a native tooltip', () => {
  render(<ImportSupportedList />);
  const label = screen.getByText('Registered format');
  expect(label.closest('p')?.textContent).toContain('Supported:');
  expect(label.closest('p')?.textContent).toContain('Registered format');
  expect(label.tagName).toBe('SPAN');
  expect(label.getAttribute('title')).toBe('.foo · beta · A hint');
  expect(screen.queryByRole('table')).toBeNull();
});

it('renders format labels in list order separated by commas', () => {
  vi.mocked(listImportFormats).mockReturnValueOnce([
    { id: 'a', owner: 'test', label: 'A', extensions: ['a'], stage: 'beta' },
    { id: 'b', owner: 'test', label: 'B', extensions: ['b'], stage: 'beta' },
  ]);
  const { container } = render(<ImportSupportedList />);
  expect(container.querySelector('p')?.textContent).toBe('Supported: A, B');
});
