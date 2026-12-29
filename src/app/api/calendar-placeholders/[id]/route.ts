import { NextResponse } from "next/server";
import { renderedProfile } from "@/app/profile-binding";
import { enterProfile } from "@/lib/store/profile-context";
import {
  confirmCalendarPlaceholder,
  handPlaceholderToCardea,
  removeCalendarPlaceholder,
} from "@/lib/scheduling/calendar-placeholders";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  enterProfile(await renderedProfile());
  const { id } = await context.params;
  if (!id) {
    return NextResponse.json({ error: "Missing placeholder id" }, { status: 400 });
  }

  let body: { action?: string };
  try {
    body = (await request.json()) as { action?: string };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  try {
    if (body.action === "confirm") {
      const placeholder = await confirmCalendarPlaceholder(id, { actor: "now-strip" });
      return NextResponse.json({ ok: true, placeholder });
    }
    if (body.action === "clear") {
      const placeholder = await removeCalendarPlaceholder(id, { actor: "now-strip" });
      return NextResponse.json({ ok: true, placeholder });
    }
    if (body.action === "hand_to_cardea") {
      const result = await handPlaceholderToCardea(id, { actor: "now-strip" });
      return NextResponse.json({ ok: true, placeholder: result.placeholder, event: result.event });
    }
    return NextResponse.json(
      { error: "Unsupported action; expected confirm, clear, or hand_to_cardea" },
      { status: 400 },
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const status = message.includes("not found") ? 404 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
