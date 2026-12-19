import { afterEach, describe, expect, it, vi } from "vitest";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { recordInboxMessages } from "../../store/inbox-followups.js";
import {
  CARDEA_HANDOFF_SCHEMA_VERSION,
  GIGRADAR_HOLD_PREFIX,
  confirmCalendarPlaceholder,
  countStaleCalendarPlaceholders,
  createOrUpdateCalendarPlaceholder,
  detectUnscheduledCallSignal,
  dismissStaleCalendarPlaceholders,
  handPlaceholderToCardea,
  listCalendarPlaceholderAuditLog,
  listCalendarPlaceholders,
  listCardeaHandoffEvents,
  reconcileCalendarInvite,
  removeCalendarPlaceholder,
  type CalendarWriteAdapter,
  type GigRadarCalendarEventPayload,
} from "../calendar-placeholders.js";

const temp = useTempDb("calendar-placeholders");
const REF_TIME = "2026-12-15T10:00:00.000Z";

function createFakeCalendarAdapter() {
  const events = new Map<
    string,
    { eventId: string; calendarId: string; summary: string; extendedProperties: Record<string, string>; payload?: GigRadarCalendarEventPayload }
  >();
  let seq = 1;
  const adapter: CalendarWriteAdapter = {
    async createEvent(payload) {
      const eventId = `gcal-evt-${seq++}`;
      events.set(eventId, {
        eventId,
        calendarId: payload.calendarId,
        summary: payload.summary,
        extendedProperties: { ...payload.extendedProperties },
        payload,
      });
      return { eventId, htmlLink: `https://calendar.google.com/event?eid=${eventId}` };
    },
    async getEvent(_calendarId, eventId) {
      const ev = events.get(eventId);
      if (!ev) return null;
      return { eventId: ev.eventId, summary: ev.summary, extendedProperties: ev.extendedProperties };
    },
    async deleteEvent(_calendarId, eventId) {
      events.delete(eventId);
    },
  };
  return { adapter, events };
}

afterEach(() => vi.useRealTimers());

describe("calendar-placeholders", () => {
  it("detects vague windows like 'Boardy will call this afternoon' and explicit times without invites", () => {
    const vague = detectUnscheduledCallSignal({
      channel: "mail",
      text: "Heads up — expect a call from Boardy this afternoon to discuss the fractional CTO intro.",
      receivedAt: REF_TIME,
    });
    expect(vague).not.toBeNull();
    expect(vague!.contactName).toBe("Boardy");
    expect(vague!.signalKind).toBe("call");
    expect(vague!.windowKind).toBe("vague");
    expect(vague!.windowLabel.toLowerCase()).toBe("this afternoon");
    expect(vague!.startsAt).toBe("2026-12-15T13:00:00.000Z");
    expect(vague!.endsAt).toBe("2026-12-15T16:00:00.000Z");

    const explicit = detectUnscheduledCallSignal({
      channel: "dm",
      contactName: "Priya Raman",
      text: "I'll call you at 3:30pm to walk through the role.",
      receivedAt: REF_TIME,
    });
    expect(explicit).not.toBeNull();
    expect(explicit!.contactName).toBe("Priya Raman");
    expect(explicit!.windowKind).toBe("explicit");
    expect(explicit!.startsAt).toBe("2026-12-15T15:30:00.000Z");
    expect(explicit!.endsAt).toBe("2026-12-15T16:00:00.000Z");

    // Ignores messages that already have a calendar invite
    expect(
      detectUnscheduledCallSignal({
        channel: "mail",
        text: "I'll call you at 3:30pm",
        receivedAt: REF_TIME,
        hasCalendarInvite: true,
      }),
    ).toBeNull();
  });

  it("dedupes repeated signals and skips when a matching calendar event already exists", async () => {
    const db = temp.db();

    const first = await createOrUpdateCalendarPlaceholder(
      {
        channel: "mail",
        threadId: "thread-boardy-1",
        text: "Boardy will call you this afternoon about the advisory intro.",
        gigKey: "gig-boardy-1",
        prepContext: "Fractional CTO intro",
        opener: "Thanks for connecting, Boardy!",
        receivedAt: REF_TIME,
      },
      { db, now: REF_TIME },
    );
    expect(first.action).toBe("created");
    if (first.action !== "created") throw new Error("expected created");
    expect(first.placeholder.contactName).toBe("Boardy");
    expect(first.placeholder.gigKey).toBe("gig-boardy-1");
    expect(first.placeholder.busyHold).toBe(true);

    // Repeating the same thread updates idempotently instead of creating a duplicate
    const second = await createOrUpdateCalendarPlaceholder(
      {
        channel: "mail",
        threadId: "thread-boardy-1",
        text: "Boardy will call you at 2:30pm about the advisory intro.",
        receivedAt: REF_TIME,
      },
      { db, now: REF_TIME },
    );
    expect(second.action).toBe("updated");
    expect(listCalendarPlaceholders({ db })).toHaveLength(1);

    // Skips if a matching real calendar event already exists
    const skipped = await createOrUpdateCalendarPlaceholder(
      {
        channel: "dm",
        contactName: "Dana Whitfield",
        text: "I'll call you at 2pm today.",
        receivedAt: REF_TIME,
      },
      {
        db,
        now: REF_TIME,
        existingCalendarEvents: [
          {
            uid: "real-evt-1",
            summary: "Intro call with Dana Whitfield",
            startsAt: "2026-12-15T14:00:00.000Z",
            endsAt: "2026-12-15T14:30:00.000Z",
          },
        ],
      },
    );
    expect(skipped.action).toBe("skipped_existing_event");
  });

  it("respects dry-run, auto-sync tagging, kill switch, and safe reconciliation", async () => {
    const db = temp.db();
    const { adapter, events } = createFakeCalendarAdapter();

    // Dry-run logs to audit table without persisting a placeholder or writing to calendar
    const dry = await createOrUpdateCalendarPlaceholder(
      {
        channel: "mail",
        text: "Expect a call from Boardy this afternoon.",
        receivedAt: REF_TIME,
      },
      { db, dryRun: true, calendarAdapter: adapter, now: REF_TIME },
    );
    expect(dry.action).toBe("dry_run");
    expect(listCalendarPlaceholders({ db })).toHaveLength(0);
    expect(events.size).toBe(0);
    expect(listCalendarPlaceholderAuditLog(undefined, { db })).toHaveLength(1);
    expect(listCalendarPlaceholderAuditLog(undefined, { db })[0]!.dryRun).toBe(true);

    // Kill switch blocks external calendar writes even in auto mode
    const blocked = await createOrUpdateCalendarPlaceholder(
      {
        channel: "mail",
        threadId: "t-ks",
        text: "I'll call you at 3pm today.",
        contactName: "Alex Rivera",
        receivedAt: REF_TIME,
      },
      {
        db,
        config: { calendarWritePolicy: { mode: "auto" }, autoFire: { killSwitch: true, rules: [] } },
        calendarAdapter: adapter,
        now: REF_TIME,
      },
    );
    expect(blocked.action).toBe("created");
    if (blocked.action !== "created") throw new Error("expected created");
    expect(blocked.calendarSynced).toBe(false);
    expect(events.size).toBe(0);

    // Auto mode creates a tagged [GigRadar Hold] opaque busy blocker
    const synced = await createOrUpdateCalendarPlaceholder(
      {
        channel: "mail",
        threadId: "t-auto",
        text: "Boardy will call you at 4pm today.",
        gigKey: "gig-1",
        prepContext: "Boardy warm intro",
        receivedAt: REF_TIME,
      },
      {
        db,
        config: { calendarWritePolicy: { mode: "auto", calendarId: "primary" } },
        calendarAdapter: adapter,
        now: REF_TIME,
      },
    );
    expect(synced.action).toBe("created");
    if (synced.action !== "created") throw new Error("expected created");
    expect(synced.calendarSynced).toBe(true);
    expect(synced.placeholder.status).toBe("active");
    expect(synced.placeholder.calendarEventId).toBeTruthy();

    const calEvent = events.get(synced.placeholder.calendarEventId!)!;
    expect(calEvent.summary).toContain(GIGRADAR_HOLD_PREFIX);
    expect(calEvent.payload?.transparency).toBe("opaque");
    expect(calEvent.extendedProperties.gigradar_managed).toBe("true");
    expect(calEvent.extendedProperties.gigradar_placeholder_id).toBe(synced.placeholder.id);

    // Formal calendar invite reconciles and deletes the GigRadar placeholder event
    const reconciled = await reconcileCalendarInvite(
      {
        uid: "formal-invite-42@calendar.example",
        startsAt: "2026-12-15T16:00:00.000Z",
        summary: "Call with Boardy",
        organizer: "boardy@network.example",
      },
      { db, calendarAdapter: adapter, now: REF_TIME },
    );
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]!.status).toBe("reconciled");
    expect(reconciled[0]!.reconciledEventUid).toBe("formal-invite-42@calendar.example");
    expect(events.size).toBe(0);
  });

  it("refuses to delete non-GigRadar calendar events on undo", async () => {
    const db = temp.db();
    const { adapter, events } = createFakeCalendarAdapter();

    const created = await createOrUpdateCalendarPlaceholder(
      {
        channel: "manual",
        contactName: "Sam Lee",
        text: "I'll call you at 2pm today.",
        receivedAt: REF_TIME,
      },
      { db, config: { calendarWritePolicy: { mode: "auto" } }, calendarAdapter: adapter, now: REF_TIME },
    );
    if (created.action !== "created") throw new Error("expected created");
    const eventId = created.placeholder.calendarEventId!;

    // Tamper with remote event metadata so it looks like a non-GigRadar event
    events.get(eventId)!.extendedProperties = {};

    await expect(
      removeCalendarPlaceholder(created.placeholder.id, { db, calendarAdapter: adapter, now: REF_TIME }),
    ).rejects.toThrow(/not tagged as GigRadar-managed/i);
    // Remote event must still be intact
    expect(events.has(eventId)).toBe(true);

    // Restore GigRadar tag -> undo succeeds cleanly
    events.get(eventId)!.extendedProperties = {
      gigradar_managed: "true",
      gigradar_placeholder_id: created.placeholder.id,
    };
    const dismissed = await removeCalendarPlaceholder(created.placeholder.id, {
      db,
      calendarAdapter: adapter,
      now: REF_TIME,
    });
    expect(dismissed.status).toBe("dismissed");
    expect(events.has(eventId)).toBe(false);
  });

  it("emits structured Cardea handoff events and delivers when CARDEA_API_URL is configured", async () => {
    const db = temp.db();
    const created = await createOrUpdateCalendarPlaceholder(
      {
        channel: "mail",
        contactName: "Boardy",
        text: "Boardy will call you this afternoon.",
        prepContext: "Warm investor intro",
        opener: "Great to connect!",
        receivedAt: REF_TIME,
      },
      { db, now: REF_TIME },
    );
    if (created.action !== "created") throw new Error("expected created");

    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const { placeholder, event } = await handPlaceholderToCardea(created.placeholder.id, {
      db,
      cardeaApiUrl: "https://cardea.example",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: REF_TIME,
    });

    expect(placeholder.status).toBe("handed_to_cardea");
    expect(event.deliveryState).toBe("delivered");
    expect(event.payload.schemaVersion).toBe(CARDEA_HANDOFF_SCHEMA_VERSION);
    expect(event.payload.eventType).toBe("gigradar.calendar_placeholder.handoff");
    expect(event.payload.requestedCapabilities).toEqual(["cross_calendar_block", "receptionist_answer"]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(listCardeaHandoffEvents(placeholder.id, { db })).toHaveLength(1);

    // Confirming a separate placeholder works cleanly
    const confirmed = await confirmCalendarPlaceholder(placeholder.id, { db, now: REF_TIME });
    expect(confirmed.status).toBe("confirmed");
  });

  it("integrates with recordInboxMessages to detect unscheduled calls and reconcile formal .ics invites", () => {
    const db = temp.db();
    const t0 = Date.parse(REF_TIME);
    vi.useFakeTimers({ now: t0, toFake: ["Date"] });

    recordInboxMessages(
      "me@example.com",
      [
        {
          id: "msg-1",
          threadId: "thr-boardy",
          receivedAt: t0,
          sender: "Boardy <hi@boardy.example>",
          subject: "Quick intro call",
          body: "Boardy will call you this afternoon to introduce you to a founder.",
        },
      ],
      { db },
    );

    const active = listCalendarPlaceholders({ db, activeOnly: true });
    expect(active).toHaveLength(1);
    expect(active[0]!.contactName).toBe("Boardy");
    expect(active[0]!.status).toBe("proposed");

    // Formal .ics invite arrives on the same thread -> reconciles automatically
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:boardy-real-1@calendar.example",
      "DTSTART:20261215T140000Z",
      "DTEND:20261215T143000Z",
      "SUMMARY:Boardy Intro Call",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    recordInboxMessages(
      "me@example.com",
      [
        {
          id: "msg-2",
          threadId: "thr-boardy",
          receivedAt: t0 + 60_000,
          sender: "Boardy <hi@boardy.example>",
          subject: "Invitation: Boardy Intro Call",
          body: "See attached invite.",
          calendar: ics,
        },
      ],
      { db },
    );

    expect(listCalendarPlaceholders({ db, activeOnly: true })).toHaveLength(0);
    const all = listCalendarPlaceholders({ db, activeOnly: false });
    expect(all[0]!.status).toBe("reconciled");
    expect(all[0]!.reconciledEventUid).toBe("boardy-real-1@calendar.example");
  });
});

const PROMISE = "We'll call you tomorrow at 3pm about your plan.";

describe("mail no person wrote (#464)", () => {
  it.each([
    "Lydia from Claude Code <no-reply-abc123@email.claude.com>",
    "noreply@company.example",
    "Jobs <jobs-noreply@company.example>",
    "do-not-reply@company.example",
    "donotreply@company.example",
    "Product News <hello@updates.company.example>",
    "Team <team@email.claude.com>",
    "agent-7@agentmail.to",
    "newsletter@company.example",
  ])("ignores %s", (contactHandle) => {
    expect(detectUnscheduledCallSignal({ channel: "mail", contactHandle, text: PROMISE, receivedAt: REF_TIME })).toBeNull();
  });

  it("ignores list mail and newsletter bodies from an ordinary address", () => {
    const mail = { channel: "mail" as const, contactHandle: "Dana <dana@company.example>", receivedAt: REF_TIME };
    expect(detectUnscheduledCallSignal({ ...mail, text: PROMISE, mailingList: true })).toBeNull();
    expect(detectUnscheduledCallSignal({ ...mail, text: `${PROMISE} View this email in your browser.` })).toBeNull();
    expect(detectUnscheduledCallSignal({ ...mail, text: `${PROMISE} Unsubscribe` })).toBeNull();
  });

  it("still detects a person, and names them from the display name", () => {
    for (const contactHandle of ["Dana Whitfield <dana@company.example>", '"Dana Whitfield" <dana@company.example>']) {
      expect(detectUnscheduledCallSignal({ channel: "mail", contactHandle, text: PROMISE, receivedAt: REF_TIME })?.contactName).toBe("Dana Whitfield");
    }
    expect(detectUnscheduledCallSignal({ channel: "mail", contactHandle: "dana@company.example", text: PROMISE, receivedAt: REF_TIME })?.contactName).toBe("dana");
  });

  it("records no hold from a swept newsletter", () => {
    const db = temp.db();
    vi.useFakeTimers({ now: Date.parse(REF_TIME), toFake: ["Date"] });
    const message = { threadId: "t", receivedAt: Date.parse(REF_TIME), subject: "This week", body: PROMISE };
    recordInboxMessages("me@example.com", [
      { ...message, id: "1", threadId: "t1", sender: "Weekly <hi@company.example>", mailingList: true },
      { ...message, id: "2", threadId: "t2", sender: "Claude <no-reply@email.claude.com>" },
    ], { db });
    expect(listCalendarPlaceholders({ db })).toEqual([]);
  });
});

describe("holds whose time has passed (#464)", () => {
  const LATER = "2026-12-17T10:00:00.000Z";
  async function hold(threadId: string, receivedAt = REF_TIME) {
    const created = await createOrUpdateCalendarPlaceholder(
      { channel: "mail", threadId, contactHandle: "Dana <dana@company.example>", text: "I'll call you at 3pm today.", receivedAt },
      { db: temp.db(), now: receivedAt },
    );
    if (created.action !== "created") throw new Error(`expected created, got ${created.action}`);
    return created.placeholder;
  }

  it("leaves the active list once the window is over, and stays in the full list", async () => {
    const db = temp.db();
    await hold("old");
    const today = await hold("today", LATER);
    expect(listCalendarPlaceholders({ db, activeOnly: true, now: LATER }).map((p) => p.id)).toEqual([today.id]);
    expect(listCalendarPlaceholders({ db, activeOnly: true, limit: 1, now: LATER }).map((p) => p.id)).toEqual([today.id]);
    expect(listCalendarPlaceholders({ db })).toHaveLength(2);
  });

  it("is never created from mail read after the window ended", async () => {
    const db = temp.db();
    const result = await createOrUpdateCalendarPlaceholder(
      { channel: "mail", threadId: "late", contactName: "Dana", text: "I'll call you at 3pm today.", receivedAt: REF_TIME },
      { db, now: LATER },
    );
    expect(result).toEqual({ action: "ignored_past_window", endsAt: "2026-12-15T15:30:00.000Z" });
    vi.useFakeTimers({ now: Date.parse(LATER), toFake: ["Date"] });
    recordInboxMessages("me@example.com", [
      { id: "1", threadId: "t1", receivedAt: Date.parse(REF_TIME), sender: "Dana <dana@company.example>", subject: "Call", body: "I'll call you at 3pm today." },
    ], { db });
    expect(listCalendarPlaceholders({ db })).toEqual([]);
  });

  it("is still matched by a calendar invite that arrives late", async () => {
    const db = temp.db();
    await hold("thread-late");
    const reconciled = await reconcileCalendarInvite(
      { uid: "late@calendar.example", startsAt: "2026-12-15T15:00:00.000Z", threadId: "thread-late" },
      { db, now: LATER },
    );
    expect(reconciled).toMatchObject([{ status: "reconciled" }]);
  });

  it("dismisses every stale or automated proposal at once, and nothing the owner acted on", async () => {
    const db = temp.db();
    const old = await hold("old");
    const confirmed = await hold("confirmed");
    await confirmCalendarPlaceholder(confirmed.id, { db, now: REF_TIME });
    const live = await hold("live", LATER);
    // A newsletter hold stored before senders were checked.
    const newsletter = await hold("newsletter", LATER);
    db.prepare("UPDATE calendar_placeholders SET contact_handle = 'News <no-reply@email.claude.com>' WHERE id = ?").run(newsletter.id);

    expect(listCalendarPlaceholders({ db, activeOnly: true, now: LATER }).map((p) => p.id)).toEqual([live.id]);
    expect(countStaleCalendarPlaceholders({ db, now: LATER })).toEqual({ expired: 1, automated: 1 });
    expect(dismissStaleCalendarPlaceholders({ db, now: LATER, actor: "test" })).toEqual({ expired: 1, automated: 1 });

    const status = Object.fromEntries(listCalendarPlaceholders({ db }).map((p) => [p.id, p.status]));
    expect(status).toEqual({ [old.id]: "dismissed", [newsletter.id]: "dismissed", [confirmed.id]: "confirmed", [live.id]: "proposed" });
    expect(listCalendarPlaceholderAuditLog(old.id, { db })[0]).toMatchObject({ action: "dismissed", actor: "test" });
    expect(dismissStaleCalendarPlaceholders({ db, now: LATER })).toEqual({ expired: 0, automated: 0 });
  });
});
