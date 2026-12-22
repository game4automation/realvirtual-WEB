// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { readMainBootSources } from './helpers/main-boot-sources';
import { BOOT_ABSENCE_RULES, mainBootAbsenceViolations } from './helpers/main-boot-contract';

const sources = readMainBootSources();
for (const rule of Object.keys(BOOT_ABSENCE_RULES) as Array<keyof typeof BOOT_ABSENCE_RULES>) {
  it(`${rule}: the boot sources contain no forbidden construct`, () => {
    expect(mainBootAbsenceViolations(sources, rule)).toEqual([]);
  });
  it.each(Object.keys(sources.files))(`${rule}: detects injection into %s`, file => {
    const injected = { ...sources, files: { ...sources.files,
      [file]: sources.files[file] + '\n' + BOOT_ABSENCE_RULES[rule][1] } };
    expect(mainBootAbsenceViolations(injected, rule)).toEqual([file]);
  });
}
