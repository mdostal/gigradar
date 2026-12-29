// "Add to calendar" (#727): one event as an .ics download. GET, no side effect.
import { eventIcs } from "@/lib/in-person/view";
import { getInPersonEvent } from "@/lib/store/in-person";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  const event = /^\d+$/.test(id) ? getInPersonEvent(Number(id)) : undefined;
  if (!event || !event.dateKnown) return new Response("No such event with a date.", { status: 404 });
  return new Response(eventIcs(event), {
    headers: {
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": `attachment; filename="event-${event.id}.ics"`,
      "cache-control": "no-store",
    },
  });
}
