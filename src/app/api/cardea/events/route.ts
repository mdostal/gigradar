// POST /api/cardea/events: one event Cardea reports (PANT-4785, docs/cardea-events.md).
import { handleCardeaEvent } from "@/lib/cardea/http";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleCardeaEvent(request);
}
