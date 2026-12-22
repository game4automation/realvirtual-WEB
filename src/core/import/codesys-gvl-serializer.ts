// SPDX-License-Identifier: AGPL-3.0-only
import type { GvlExportOptions } from './codesys-gvl-export';

/** Provisional receiver-fixture format. Phase 0 must fix final XML shape, encoding/BOM,
 * comment syntax and network settings of a sender list before user delivery. */
export const PROVISIONAL_GVL_FORMAT = 'receiver-fixture-phase-1';

export function assertXmlText(text: string): void {
  if (/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(text)) throw new Error('Text contains characters invalid in XML.');
}

function attribute(text: string): string {
  assertXmlText(text);
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function serializeGvl(name: string, listId: number, declarations: string[], sender: boolean, options: GvlExportOptions): string {
  const text = ['VAR_GLOBAL', ...declarations, 'END_VAR'].join('\r\n');
  assertXmlText(text);
  return [
    `<GVL Name="${attribute(name)}">`,
    `  <Declarations><![CDATA[${text.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></Declarations>`,
    '  <NetvarSettings Protocol="UDP">',
    `    <ListIdentifier>${listId}</ListIdentifier>`,
    `    <Pack>${options.pack === false ? 'False' : 'True'}</Pack>`,
    '    <Checksum>False</Checksum>',
    '    <Acknowledge>False</Acknowledge>',
    '    <CyclicTransmission>True</CyclicTransmission>',
    '    <TransmissionOnChange>False</TransmissionOnChange>',
    '    <TransmissionOnEvent>False</TransmissionOnEvent>',
    `    <Interval>T#${options.intervalMs}ms</Interval>`,
    `    <MinGap>T#${options.minGapMs}ms</MinGap>`,
    '    <EventVariable></EventVariable>',
    '    <ProtocolSettings>',
    `      <ProtocolSetting Name="Broadcast Adr." Value="${attribute(sender ? options.senderAddress : '192.168.1.1')}" />`,
    `      <ProtocolSetting Name="Port" Value="${sender ? options.senderPort : options.receiverPort}" />`,
    '    </ProtocolSettings>',
    '  </NetvarSettings>',
    '</GVL>', '',
  ].join('\r\n');
}
