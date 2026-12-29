import { NextResponse } from "next/server";
import { renderedProfile } from "@/app/profile-binding";
import { enterProfile } from "@/lib/store/profile-context";
import { dismissStaleCalendarPlaceholders } from "@/lib/scheduling/calendar-placeholders";

/** Acts on every placeholder at once. The only action is `dismiss_stale`; one placeholder is `[id]/route.ts`. */
export async function POST(request: Request): Promise<NextResponse> {
  enterProfile(await renderedProfile());
  let body: { action?: string } | null;
  try {
    body = (await request.json()) as { action?: string } | null;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (body?.action !== "dismiss_stale") {
    return NextResponse.json({ error: "Unsupported action; expected dismiss_stale" }, { status: 400 });
  }
  return NextResponse.json({ ok: true, dismissed: dismissStaleCalendarPlaceholders({ actor: "now-strip" }) });
}
