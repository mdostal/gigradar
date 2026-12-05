import { describe, expect, it } from "vitest";
import { findMeetingLink, guessRoundType, inviteFromMail, parseCalendarInvite } from "../interview-invite.js";

function ics(event: string[], calendar: string[] = []): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", ...calendar, "BEGIN:VEVENT", ...event, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
}

describe("parseCalendarInvite", () => {
  it("reads the round from an invite: time with its zone, people, link, type", () => {
    const invite = parseCalendarInvite(ics([
      "UID:evt-7781@calendar.example",
      "DTSTART;TZID=America/Chicago:20261210T093000",
      "DTEND;TZID=America/Chicago:20261210T103000",
      "SUMMARY:Technical interview: Platform Lead at Northwind Robotics",
      "DESCRIPTION:Live coding with the platform team.\\nJoin: https://meet.google.com/abc-defg-hij\\, see you then",
      "ORGANIZER;CN=Priya Raman:mailto:priya.raman@northwind.example",
      "ATTENDEE;CN=Dana Whitfield;ROLE=REQ-PARTICIPANT:mailto:Dana.Whitfield@northwind.example",
      "ATTENDEE;CN=applicant@mail.example:mailto:applicant@mail.example",
      "ATTENDEE;CUTYPE=ROOM;CN=Room 4:mailto:room4@northwind.example",
    ]), { exclude: ["Applicant@mail.example"] });
    expect(invite).toEqual({
      uid: "evt-7781@calendar.example",
      summary: "Technical interview: Platform Lead at Northwind Robotics",
      startsAt: "2026-12-10T15:30:00.000Z",
      endsAt: "2026-12-10T16:30:00.000Z",
      timeZone: "America/Chicago",
      people: [
        { name: "Priya Raman", email: "priya.raman@northwind.example" },
        { name: "Dana Whitfield", email: "dana.whitfield@northwind.example" },
      ],
      link: "https://meet.google.com/abc-defg-hij",
      cancelled: false,
      type: "technical",
    });
  });

  it("reads a UTC time, keeping the calendar's own zone when it names one", () => {
    const event = ["UID:u1", "DTSTART:20261210T153000Z", "DTEND:20261210T160000Z", "SUMMARY:Intro call"];
    expect(parseCalendarInvite(ics(event))).toMatchObject({ startsAt: "2026-12-10T15:30:00.000Z", timeZone: "UTC", type: "recruiter" });
    expect(parseCalendarInvite(ics(event, ["X-WR-TIMEZONE:Europe/Berlin"]))).toMatchObject({ startsAt: "2026-12-10T15:30:00.000Z", timeZone: "Europe/Berlin" });
  });

  it("maps an Outlook zone name and unfolds long lines", () => {
    const text = ics([
      "UID:u2",
      'DTSTART;TZID="Pacific Standard Time":20260715T140000',
      "SUMMARY:Panel interview with the platform",
      "  team",
      "LOCATION:https://teams.microsoft.com/l/meetup-join/19%3ameeting",
    ]);
    expect(parseCalendarInvite(text)).toMatchObject({
      startsAt: "2026-07-15T21:00:00.000Z", timeZone: "America/Los_Angeles", endsAt: null,
      summary: "Panel interview with the platform team", type: "panel", link: "https://teams.microsoft.com/l/meetup-join/19%3ameeting",
    });
  });

  it("leaves the round unscheduled when the time cannot be placed in a zone", () => {
    expect(parseCalendarInvite(ics(["UID:u3", "DTSTART:20261210T093000", "SUMMARY:Chat"]))).toMatchObject({ startsAt: null, timeZone: null, type: "other" });
    expect(parseCalendarInvite(ics(["UID:u4", "DTSTART;VALUE=DATE:20261210", "SUMMARY:Chat"]))).toMatchObject({ startsAt: null, timeZone: null });
    expect(parseCalendarInvite(ics(["UID:u5", "DTSTART;TZID=Nowhere/Land:20261210T093000", "SUMMARY:Chat"]))).toMatchObject({ startsAt: null, timeZone: null });
    // A floating time is placed in the calendar's zone when the calendar names one.
    expect(parseCalendarInvite(ics(["UID:u6", "DTSTART:20261210T093000"], ["X-WR-TIMEZONE:America/Chicago"]))).toMatchObject({ startsAt: "2026-12-10T15:30:00.000Z", timeZone: "America/Chicago" });
  });

  it("reads a cancellation", () => {
    expect(parseCalendarInvite(ics(["UID:u7", "DTSTART:20261210T153000Z"], ["METHOD:CANCEL"]))?.cancelled).toBe(true);
    expect(parseCalendarInvite(ics(["UID:u7", "DTSTART:20261210T153000Z", "STATUS:CANCELLED"]))?.cancelled).toBe(true);
  });

  it("reads only the first event, ignores alarms and the zone definitions, and returns nothing for no event", () => {
    const text = [
      "BEGIN:VCALENDAR", "BEGIN:VTIMEZONE", "TZID:America/Chicago", "BEGIN:STANDARD", "DTSTART:16011104T020000", "END:STANDARD", "END:VTIMEZONE",
      "BEGIN:VEVENT", "UID:first", "DTSTART:20261210T153000Z", "BEGIN:VALARM", "DESCRIPTION:Reminder", "END:VALARM", "END:VEVENT",
      "BEGIN:VEVENT", "UID:second", "DTSTART:20261211T153000Z", "END:VEVENT", "END:VCALENDAR",
    ].join("\n");
    expect(parseCalendarInvite(text)).toMatchObject({ uid: "first", startsAt: "2026-12-10T15:30:00.000Z", summary: null });
    expect(parseCalendarInvite("BEGIN:VCALENDAR\nEND:VCALENDAR")).toBeUndefined();
    expect(parseCalendarInvite("not a calendar")).toBeUndefined();
  });
});

describe("guessRoundType / findMeetingLink / inviteFromMail", () => {
  it("names a type only when the words state one", () => {
    expect(guessRoundType("One-way video interview via HireVue")).toBe("ai-recorded");
    expect(guessRoundType("Conversation with the hiring manager")).toBe("hiring-manager");
    expect(guessRoundType("Phone screen")).toBe("recruiter");
    expect(guessRoundType("Interview")).toBe("other");
  });

  it("finds a meeting link and nothing else", () => {
    expect(findMeetingLink("Join at https://acme.zoom.us/j/123456789?pwd=abc.")).toBe("https://acme.zoom.us/j/123456789?pwd=abc");
    expect(findMeetingLink("Unsubscribe: https://mail.example/unsubscribe")).toBeNull();
  });

  it("reads an unscheduled round from a plain interview mail", () => {
    expect(inviteFromMail({
      id: "m1", threadId: "t1", receivedAt: 1, sender: "Priya Raman <Priya.Raman@northwind.example>",
      subject: "Interview invitation: Platform Lead at Northwind Robotics",
      body: "We would like to schedule a technical interview on Thursday at 10.\nhttps://meet.google.com/abc-defg-hij\n\nOn Mon, someone wrote:\n> https://zoom.us/j/999",
    })).toEqual({
      uid: "mail-thread:t1", summary: "Interview invitation: Platform Lead at Northwind Robotics",
      startsAt: null, endsAt: null, timeZone: null,
      people: [{ name: "Priya Raman", email: "priya.raman@northwind.example" }],
      link: "https://meet.google.com/abc-defg-hij", cancelled: false, type: "technical",
    });
  });
});
