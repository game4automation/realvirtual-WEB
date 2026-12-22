// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Collapsed Inspector sections persist per `${nodePath}:${componentType}`: the whole
 * section (`rv-inspector-section-collapsed`) and its "N more fields" group
 * (`rv-inspector-collapsed`) are separate stores. Both sit behind module-level caches
 * in rv-component-section.tsx that outlive an unmount, so every test uses its own
 * nodePaths instead of relying on a clean module.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ComponentSection } from '../src/core/hmi/rv-component-section';

const SECTION_KEY = 'rv-inspector-section-collapsed';
const OTHER_KEY = 'rv-inspector-collapsed';
// An unregistered type has no consumed fields: both rows land in the "more fields" group.
const TYPE = 'CollapseProbe';
const DATA = { Alpha: 1, Beta: 2 };

beforeEach(() => localStorage.clear());
afterEach(cleanup);

function stored(storageKey: string): string[] {
  return JSON.parse(localStorage.getItem(storageKey) ?? '[]') as string[];
}

function section(nodePath: string) {
  return <ComponentSection nodePath={nodePath} componentType={TYPE} data={DATA}
    consumedOnly={false} overriddenFields={new Set()} viewer={null} signalStore={null}
    onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}} />;
}

const sectionToggle = () => screen.getByRole('button', { name: TYPE });
const otherToggle = () => screen.getByRole('button', { name: '2 more fields' });

describe('ComponentSection collapse persistence', () => {
  it('persists a collapsed section under its key and restores it after remount', () => {
    const path = 'Persist/Section';
    const key = `${path}:${TYPE}`;
    const first = render(section(path));
    expect(sectionToggle().getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(sectionToggle());
    expect(sectionToggle().getAttribute('aria-expanded')).toBe('false');
    expect(stored(SECTION_KEY)).toEqual([key]);
    expect(stored(OTHER_KEY)).toEqual([]);
    first.unmount();

    render(section(path));
    expect(sectionToggle().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Alpha')).toBeNull();

    fireEvent.click(sectionToggle());
    expect(sectionToggle().getAttribute('aria-expanded')).toBe('true');
    expect(stored(SECTION_KEY)).toEqual([]);
  });

  it('persists a collapsed "more fields" group under its own key and restores it', () => {
    const path = 'Persist/Other';
    const key = `${path}:${TYPE}`;
    const first = render(section(path));
    expect(screen.getByText('Alpha')).toBeTruthy();

    fireEvent.click(otherToggle());
    expect(otherToggle().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Alpha')).toBeNull();
    expect(stored(OTHER_KEY)).toEqual([key]);
    expect(stored(SECTION_KEY)).toEqual([]);
    first.unmount();

    render(section(path));
    expect(otherToggle().getAttribute('aria-expanded')).toBe('false');
    expect(sectionToggle().getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByText('Alpha')).toBeNull();

    fireEvent.click(otherToggle());
    expect(otherToggle().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Alpha')).toBeTruthy();
    expect(stored(OTHER_KEY)).toEqual([]);
  });

  it('keeps section, other group and a second section independent', () => {
    const a = 'Independent/A';
    const b = 'Independent/B';
    const keyA = `${a}:${TYPE}`;
    const keyB = `${b}:${TYPE}`;
    const view = render(<>{section(a)}{section(b)}</>);
    const sections = () => screen.getAllByRole('button', { name: TYPE });
    const others = () => screen.getAllByRole('button', { name: '2 more fields' });

    // Collapse the "more fields" group of A only: the section store stays untouched.
    fireEvent.click(others()[0]);
    expect(stored(OTHER_KEY)).toEqual([keyA]);
    expect(stored(SECTION_KEY)).toEqual([]);

    // Collapse the section of A: the other store stays as it was.
    fireEvent.click(sections()[0]);
    expect(stored(SECTION_KEY)).toEqual([keyA]);
    expect(stored(OTHER_KEY)).toEqual([keyA]);

    // B was never touched, neither in the DOM nor in storage.
    expect(sections()[0].getAttribute('aria-expanded')).toBe('false');
    expect(sections()[1].getAttribute('aria-expanded')).toBe('true');
    expect(others()).toHaveLength(1);
    expect(others()[0].getAttribute('aria-expanded')).toBe('true');
    expect(JSON.stringify([stored(SECTION_KEY), stored(OTHER_KEY)])).not.toContain(keyB);

    // Expanding A's section removes only its section entry.
    fireEvent.click(sections()[0]);
    expect(stored(SECTION_KEY)).toEqual([]);
    expect(stored(OTHER_KEY)).toEqual([keyA]);
    view.unmount();
  });
});
