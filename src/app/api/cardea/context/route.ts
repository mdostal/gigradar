// POST /api/cardea/context: what Cardea asks before it answers someone (PANT-4785, docs/cardea-events.md).
import { handleCardeaContext } from "@/lib/cardea/http";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleCardeaContext(request);
}
