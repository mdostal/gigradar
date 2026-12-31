// The settings, zone and sources every surface (page, MCP, scheduler) uses.
// Reads the raw config only: no secret is resolved here.
import { ownerTimeZone } from "../config/owner-zone.js";
import { readRawConfig } from "../config/save.js";
import { twoForTodaySettings } from "../config/two-for-today.js";
import type { runDay } from "./collect.js";
import { dealframeReference, dealframeSignals, withDealFrame } from "./provider.js";
import type { Seen, TwoContext } from "./room.js";

export const twoTodayContext = (now?: string, seen?: Seen): TwoContext =>
  ({ settings: twoForTodaySettings(readRawConfig().twoForToday), zone: ownerTimeZone(), ...(now ? { now } : {}), ...(seen ? { seen } : {}) });

/** Where events come from besides GigRadar itself. Another provider is one more entry. */
export const signalProviders = ({ settings }: TwoContext): NonNullable<Parameters<typeof runDay>[1]> =>
  [(work) => withDealFrame(dealframeReference(settings), (client) => work(dealframeSignals(client)))];
