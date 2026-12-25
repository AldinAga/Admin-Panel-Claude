import { LoadOptions, PosRegistry, PosUpstream, UpstreamKind, loadUpstreams, parseUpstreams } from './pos-upstreams';

// The list of hotels this MCP server may act on: {name, url, key} where key is that hotel's own automation key
// (mk_..., made by the hotel owner, see docs/runbooks/mcp-hotel.md). Same file rules, same checks and same secrecy as the
// POS list (pos-upstreams.ts); the path comes from MCP_HOTEL_UPSTREAMS_FILE.

export const HOTEL_KIND: UpstreamKind = { label: 'Hotel upstreams', noun: 'hotel', keyWord: 'hotel automation key', envVar: 'MCP_HOTEL_UPSTREAMS_FILE' };

export const parseHotelUpstreams = (text: string): PosUpstream[] => parseUpstreams(text, HOTEL_KIND);
export const loadHotelUpstreams = (path: string, o: LoadOptions = {}): PosUpstream[] => loadUpstreams(path, HOTEL_KIND, o);

// Error codes hotel_unknown and hotel_ambiguous; the message lists hotel names only.
export class HotelRegistry extends PosRegistry {
  constructor(list: PosUpstream[]) {
    super(list, 'hotel');
  }
}
