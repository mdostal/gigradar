import { NextResponse } from "next/server";
import { renderedProfile } from "@/app/profile-binding";
import { enterProfile } from "@/lib/store/profile-context";
import {
  buildLivingList,
  completeLivingListRow,
  markLivingListLooked,
  reopenLivingListRow,
  snoozeLivingListRow,
} from "@/lib/living-list";

export const dynamic = "force-dynamic";

export async function GET() {
  enterProfile(await renderedProfile());
  const snapshot = buildLivingList();
  return NextResponse.json(snapshot);
}

interface LivingListMutationBody {
  action?: "snooze" | "done" | "reopen" | "mark_looked";
  id?: string;
  /** Snooze duration in minutes (default 60). */
  minutes?: number;
  /** Explicit ISO timestamp to snooze until (overrides minutes). */
  until?: string;
}

export async function POST(request: Request) {
  enterProfile(await renderedProfile());
  let body: LivingListMutationBody;
  try {
    body = (await request.json()) as LivingListMutationBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const now = new Date();
  const nowIso = now.toISOString();

  switch (body.action) {
    case "snooze": {
      if (!body.id) {
        return NextResponse.json({ error: "Missing row id" }, { status: 400 });
      }
      const minutes = typeof body.minutes === "number" && body.minutes > 0 ? body.minutes : 60;
      const untilIso =
        typeof body.until === "string" && !Number.isNaN(Date.parse(body.until))
          ? body.until
          : new Date(now.getTime() + minutes * 60_000).toISOString();
      snoozeLivingListRow(body.id, untilIso, { now: nowIso });
      break;
    }
    case "done": {
      if (!body.id) {
        return NextResponse.json({ error: "Missing row id" }, { status: 400 });
      }
      completeLivingListRow(body.id, { now: nowIso });
      break;
    }
    case "reopen": {
      if (!body.id) {
        return NextResponse.json({ error: "Missing row id" }, { status: 400 });
      }
      reopenLivingListRow(body.id, { now: nowIso });
      break;
    }
    case "mark_looked": {
      markLivingListLooked({ now: nowIso });
      break;
    }
    default:
      return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  }

  const snapshot = buildLivingList({ now: nowIso });
  return NextResponse.json(snapshot);
}
