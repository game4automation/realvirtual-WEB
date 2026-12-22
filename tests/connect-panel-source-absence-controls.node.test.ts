// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { readConnectPanelSourceFiles } from './helpers/connect-panel-sources';
import { CONNECT_PANEL_ABSENCE_RULES, connectPanelAbsenceViolations } from './helpers/connect-panel-contract';

const sources = readConnectPanelSourceFiles();
for (const rule of Object.keys(CONNECT_PANEL_ABSENCE_RULES) as Array<keyof typeof CONNECT_PANEL_ABSENCE_RULES>) {
  it(`${rule}: the panel sources contain no direct writer`, () => {
    expect(connectPanelAbsenceViolations(sources, rule)).toEqual([]);
  });
  it.each(Object.keys(sources))(`${rule}: detects injection into %s`, file => {
    const injected = { ...sources, [file]: sources[file] + '\n' + CONNECT_PANEL_ABSENCE_RULES[rule][1] };
    expect(connectPanelAbsenceViolations(injected, rule)).toEqual([file]);
  });
}
