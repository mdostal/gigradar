// What worked (PANT-4817): per kind of event, role and wording, how many
// accepted, answered, had a call and led to work. Too few is said, not scored.
import { getEvent, listRequests, type TwoRequest } from "../store/two-today.js";
import { KIND_WORDS } from "./rank.js";
import type { TwoContext } from "./room.js";

export interface ResultRow {
  name: string; sent: number; accepted: number; answered: number; saidNo: number; calls: number; work: number;
  /** Set when there are too few sent messages to say anything. */
  tooFew: string | null;
}
export interface Results { total: ResultRow; byEvent: ResultRow[]; byRole: ResultRow[]; byWording: ResultRow[] }

export function results(ctx: TwoContext): Results {
  const sent = listRequests({}, ctx).filter((request) => request.sentAt !== null);
  const minimum = ctx.settings.minimumResults;
  const row = (name: string, items: TwoRequest[]): ResultRow => {
    const count = (test: (item: TwoRequest) => unknown) => items.filter(test).length;
    return {
      name, sent: items.length, accepted: count((item) => item.acceptedAt), answered: count((item) => item.repliedAt), saidNo: count((item) => item.status === "declined"),
      calls: count((item) => item.callAt), work: count((item) => item.workAt), tooFew: items.length < minimum ? `Too few to say (${items.length} of ${minimum}).` : null,
    };
  };
  const group = (nameOf: (item: TwoRequest) => string) => {
    const groups = new Map<string, TwoRequest[]>();
    for (const item of sent) groups.set(nameOf(item), [...(groups.get(nameOf(item)) ?? []), item]);
    return [...groups].map(([name, items]) => row(name, items)).sort((a, b) => b.sent - a.sent || a.name.localeCompare(b.name));
  };
  const eventName = (item: TwoRequest) => {
    const event = item.eventId === null ? undefined : getEvent(item.eventId, ctx);
    return event ? KIND_WORDS[event.kind] : item.gigKey ? "Your application" : "No event";
  };
  return { total: row("All", sent), byEvent: group(eventName), byRole: group((item) => item.roleGroup ?? "No role known"), byWording: group((item) => item.variant) };
}
