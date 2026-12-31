// POST /api/cardea/events: one event Cardea reports (PANT-4785, docs/cardea-events.md).
import { handleCardeaEvent } from "@/lib/cardea/http";
import { deliverOwnerUrgentAlertsQuietly } from "@/lib/urgent/run";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const response = await handleCardeaEvent(request);
  // PANT-4904: an event that deserves a text goes to Cardea at once; never holds up the answer.
  if (response.ok) void deliverOwnerUrgentAlertsQuietly();
  return response;
}
