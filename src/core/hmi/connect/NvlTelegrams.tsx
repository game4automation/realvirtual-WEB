// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { Box, Typography } from '@mui/material';
import { InspectorSubheader } from '../rv-inspector-blocks';
import { InspectorRow } from '../rv-inspector-row';
import { formatDecimal } from '../rv-number-format';
import { DIVIDER, FS, INK_HIGH, INK_MID, MONO, WARN } from '../shared-sx';
import type { NvlTelegramDetails } from './nvl-telegram-details';

/** Read-only live diagnostics, reached only from the lazy CONNECT panel. */
export function NvlTelegrams({ details }: { details: NvlTelegramDetails }) {
  return <Box role="group" aria-label="Telegrams" sx={{ my: 1, minWidth: 0 }}>
    <InspectorSubheader>Telegrams</InspectorSubheader>
    {details.lists.map((list, index) => <Box key={index} sx={{ border: `1px solid ${DIVIDER}`, borderRadius: 1, mb: 0.5, py: 0.5 }}>
      <InspectorRow label={list.name} labelTitle={list.name} labelColor={INK_HIGH} fullWidthField>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, color: INK_MID, fontSize: FS.label, fontFamily: MONO, overflowWrap: 'anywhere' }}>
          {list.listId !== undefined && <span>list ID {formatDecimal(list.listId)}</span>}
          <span>{list.direction}</span>
          {list.direction === 'Send' ? (
            list.telegramsSent !== undefined && <span>sent {formatDecimal(list.telegramsSent)}</span>
          ) : <>
            {list.telegramsReceived !== undefined && <span>received {formatDecimal(list.telegramsReceived)}</span>}
            {list.completeImages !== undefined && <span>complete {formatDecimal(list.completeImages)}</span>}
            {list.completeImages === 0 ? <Box component="span" sx={{ color: WARN }}>never received</Box>
              : list.lastCompleteAgeMs !== undefined && <span>last {formatDecimal(list.lastCompleteAgeMs / 1000, 1)} s ago</span>}
            {list.layoutMismatches !== undefined && list.layoutMismatches > 0 && <Box component="span" sx={{ color: WARN }}>layout mismatches {formatDecimal(list.layoutMismatches)}</Box>}
          </>}
        </Box>
      </InspectorRow>
    </Box>)}
    {details.lastSender && <InspectorRow label="Last sender:" fullWidthField>
      <Typography sx={{ fontSize: FS.label, color: INK_MID, fontFamily: MONO, overflowWrap: 'anywhere' }}>{details.lastSender}</Typography>
    </InspectorRow>}
    {details.foreignTelegrams !== undefined && details.foreignTelegrams > 0 && <InspectorRow label="" fullWidthField>
      <Typography sx={{ fontSize: FS.label, color: WARN, overflowWrap: 'anywhere' }}>
        {details.foreignListIds.length ? <>Telegrams with unconfigured list ID <Box component="span" sx={{ fontFamily: MONO }}>{details.foreignListIds.map(id => formatDecimal(id)).join(', ')}</Box></>
          : 'Telegrams with an unconfigured list ID'}: <Box component="span" sx={{ fontFamily: MONO }}>{formatDecimal(details.foreignTelegrams)}</Box>. Check the list identifier in the network properties of the CODESYS variable list.
      </Typography>
    </InspectorRow>}
    {details.invalidDatagrams !== undefined && details.invalidDatagrams > 0 && <InspectorRow label="" fullWidthField>
      <Typography sx={{ fontSize: FS.label, color: WARN }}>Invalid datagrams: <Box component="span" sx={{ fontFamily: MONO }}>{formatDecimal(details.invalidDatagrams)}</Box></Typography>
    </InspectorRow>}
  </Box>;
}
