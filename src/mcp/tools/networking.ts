import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  listNetworkingOpportunities, IN_PERSON_KINDS, NETWORKING_KINDS, NETWORKING_OUTCOMES, NETWORKING_STATUSES,
  recordNetworkingOpportunity, updateNetworkingOpportunity, weeklyNetworkingSuggestions,
} from "../../lib/store/networking.js";
import { readInPersonSettings } from "../../lib/in-person/settings.js";
import { importEvents, parseCalendarFeed, parseEventPage } from "../../lib/in-person/sources.js";
import { inPersonView } from "../../lib/in-person/view.js";
import {
  addInPersonEvent, deleteNetworkingGroup, getInPersonEvent, IN_PERSON_STAGES, inPersonResults, listNetworkingGroups,
  recordPeopleMet, removePersonFromEvent, saveNetworkingGroup, setInPersonStage, updateInPersonEvent,
} from "../../lib/store/in-person.js";
import { DEFAULT_LIST_LIMIT, gigKeySchema, listCursorSchema, listLimitSchema, paginateList, READ_ONLY, runTool, WRITE_IDEMPOTENT } from "../tool-kit.js";

const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const text = z.string().trim().min(1);

export function registerNetworkingTools(server: McpServer): void {
  server.registerTool("list_networking_opportunities", {
    title: "List networking opportunities",
    description: `List local networking opportunities, linked people, follow-up dates and recorded outcomes. Intro reconciliation includes the platform label, timestamped evidence, remaining action and manual correction guidance. Returns { opportunities, total, nextCursor } (up to ${DEFAULT_LIST_LIMIT} per page by default; pass cursor from nextCursor to page).`,
    inputSchema: {
      limit: listLimitSchema,
      cursor: listCursorSchema,
    },
    annotations: READ_ONLY,
  }, ({ limit, cursor }) =>
    runTool(() => {
      const page = paginateList(listNetworkingOpportunities(), { limit, cursor });
      return { opportunities: page.items, total: page.total, nextCursor: page.nextCursor };
    }));

  server.registerTool("record_networking_opportunity", {
    title: "Record a networking opportunity",
    description: "Record a cited intro, event, community post, panel or podcast call locally. Use the same source_ref when retrying the same opportunity. Intros are due on their date by default, and events with named people are due the day after. Use follow_up_at to override or disable that reminder. This tool only records information.",
    inputSchema: {
      source_ref: text.describe("Stable source identifier, such as the original platform post URL."),
      kind: z.enum(NETWORKING_KINDS),
      platform: text.describe("Platform id from list_accounts, or email for a direct introduction."),
      title: text,
      platform_label: text.optional().describe("Observed intro status on the community. Supply one counterpart with their email handle for local reconciliation."),
      date,
      url: z.url().optional(),
      follow_up_at: date.nullable().optional(),
      people: z.array(z.object({
        id: z.number().int().positive().optional(),
        name: text.optional(),
        handles: z.array(z.object({ channel: text, handle: text })).optional(),
      })).optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ source_ref, platform_label, follow_up_at, ...input }) => runTool(() =>
    recordNetworkingOpportunity({ ...input, sourceRef: source_ref, platformLabel: platform_label, followUpAt: follow_up_at })));

  server.registerTool("update_networking_opportunity", {
    title: "Update a networking opportunity",
    description: "Set local status, outcome, or the next follow-up date. Link an existing application by gig_key when the opportunity led to it. Recording an outcome closes the follow-up unless status is explicitly set to open.",
    inputSchema: {
      id: z.number().int().positive(),
      status: z.enum(NETWORKING_STATUSES).optional(),
      outcome: z.enum(NETWORKING_OUTCOMES).optional(),
      gig_key: gigKeySchema.nullable().optional(),
      follow_up_at: date.nullable().optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id, gig_key, follow_up_at, ...input }) => runTool(() =>
    updateNetworkingOpportunity(id, { ...input, gigKey: gig_key, followUpAt: follow_up_at })));

  server.registerTool("reserve_networking_suggestions", {
    title: "Reserve weekly networking suggestions",
    description: "Reserve and return up to three concrete actions with source links per UTC calendar week. Dismissed and completed items are excluded and still count toward that week's cap. Follow links yourself to take action.",
    inputSchema: {},
    annotations: WRITE_IDEMPOTENT,
  }, () => runTool(() => weeklyNetworkingSuggestions()));

  registerInPersonTools(server);
}

const instant = z.iso.datetime({ offset: true });
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const eventFields = {
  ends_at: instant.nullable().optional(),
  time_zone: optionalText(64).describe("IANA zone the event is in, e.g. Europe/Lisbon."),
  url: z.url().nullable().optional().describe("The event's sign-up page."),
  venue: optionalText(500),
  address: optionalText(500).describe("Street address or city."),
  organizer: optionalText(500),
  cost: optionalText(500).describe("As the page states it, e.g. Free or 15 EUR."),
  paid: z.boolean().nullable().optional().describe("True for a paid event. It is marked, never booked."),
  group_name: optionalText(500).describe("The group that runs it; the same name as a saved group counts toward its last attended."),
  notes: optionalText(4000),
  kind: z.enum(IN_PERSON_KINDS).optional().describe("career-fair for a career fair or employer hiring event; a title naming a fair is stored as one anyway. A merge never turns a fair back into an event."),
  employers: z.array(z.string().trim().min(1).max(200)).max(200).nullable().optional()
    .describe("Employers attending a career fair. On add, merged with names already known; on update, replaces the list."),
  lat: z.number().min(-90).max(90).nullable().optional().describe("Latitude of the place, for the radius check. Give lng too."),
  lng: z.number().min(-180).max(180).nullable().optional().describe("Longitude of the place, for the radius check. Give lat too."),
};
type EventFieldInput = { [K in keyof typeof eventFields]?: z.infer<(typeof eventFields)[K]> };
const eventDetails = (input: EventFieldInput) => ({
  ...(input.ends_at !== undefined ? { endsAt: input.ends_at } : {}),
  ...(input.time_zone !== undefined ? { timeZone: input.time_zone } : {}),
  ...(input.url !== undefined ? { url: input.url } : {}),
  ...(input.venue !== undefined ? { venue: input.venue } : {}),
  ...(input.address !== undefined ? { address: input.address } : {}),
  ...(input.organizer !== undefined ? { organizer: input.organizer } : {}),
  ...(input.cost !== undefined ? { cost: input.cost } : {}),
  ...(input.paid !== undefined ? { paid: input.paid } : {}),
  ...(input.group_name !== undefined ? { groupName: input.group_name } : {}),
  ...(input.notes !== undefined ? { notes: input.notes } : {}),
  ...(input.kind !== undefined ? { kind: input.kind } : {}),
  ...(input.employers !== undefined ? { employers: input.employers } : {}),
  ...(input.lat !== undefined ? { lat: input.lat } : {}),
  ...(input.lng !== undefined ? { lng: input.lng } : {}),
});

/** The In person tab's tools (#727): everything the tab does. None signs up, pays or sends. */
function registerInPersonTools(server: McpServer): void {
  server.registerTool("list_in_person_events", {
    title: "List In person events",
    description: "The In person tab as data: nextUp (with what to do now), comingUp (date and place known, with clashes against Going events, interview rounds and calendar holds), after (went, waiting for who was met or a follow-up), check (no date or no place: may be a newsletter), elsewhere (measured beyond the owner's radius from profile.homeBase, or with no coordinates and outside the area and travel cities), past, and this month's count against the goal. Pass id for one event with its people, history and aliases.",
    inputSchema: { id: z.number().int().positive().optional() },
    annotations: READ_ONLY,
  }, ({ id }) => runTool(() => {
    if (id === undefined) return inPersonView({ settings: readInPersonSettings() });
    const event = getInPersonEvent(id);
    if (!event) throw new Error(`No In person event with id ${id}.`);
    return event;
  }));

  server.registerTool("add_in_person_event", {
    title: "Add an In person event",
    description: "Record a local event or career fair (kind career-fair, with the employers attending) from a pasted link or by hand, at stage Found. The same event already known (a source ref on record, or the same title words with the same link or a start within two hours and no conflicting place) stays one row: empty fields are filled, nothing the owner typed is overwritten, and merged is true. This only records; it never signs up or pays.",
    inputSchema: {
      title: text.max(250),
      starts_at: instant.describe("Start as an ISO instant with offset."),
      source_ref: text.optional().describe("Stable id of where it came from; default the canonical link or a new manual id."),
      platform: text.optional().describe("Platform id from list_accounts or a site name; default the link's host."),
      ...eventFields,
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ title, starts_at, source_ref, platform, ...rest }) => runTool(() => addInPersonEvent({
    title, startsAt: starts_at, ...(source_ref ? { sourceRef: source_ref } : {}), ...(platform ? { platform } : {}),
    ...eventDetails(rest),
  }, { by: "agent" })));

  server.registerTool("update_in_person_event", {
    title: "Update an In person event",
    description: "Edit an event's details (title, start, place, cost, link, group, notes). Unlike a source match, this overwrites. Pass null to clear a field.",
    inputSchema: {
      id: z.number().int().positive(),
      title: text.max(250).optional(),
      starts_at: instant.optional(),
      ...eventFields,
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id, title, starts_at, ...rest }) => runTool(() => updateInPersonEvent(id, {
    ...(title ? { title } : {}), ...(starts_at ? { startsAt: starts_at } : {}), ...eventDetails(rest),
  })));

  server.registerTool("set_in_person_stage", {
    title: "Set an In person event's stage",
    description: "Move an event: found, going, went, followed-up, or passed (reason required). Each change is recorded in its history. went sets a follow-up date (default two days after the event) that shows in the daily brief; followed-up and passed clear it. Setting the stage it already has records nothing. Marking going does not sign up: the owner does that on the site.",
    inputSchema: {
      id: z.number().int().positive(),
      stage: z.enum(IN_PERSON_STAGES),
      reason: text.max(500).optional().describe("Why the owner is passing. Required for passed."),
      follow_up_at: instant.nullable().optional().describe("For went: when to follow up; null for none."),
      outcome: z.enum(NETWORKING_OUTCOMES).optional().describe("For followed-up: lead for a call or client, application for an application."),
      gig_key: gigKeySchema.nullable().optional(),
      note: text.max(500).optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id, stage, follow_up_at, gig_key, ...input }) => runTool(() => setInPersonStage(id, stage, {
    ...input, ...(follow_up_at !== undefined ? { followUpAt: follow_up_at } : {}),
    ...(gig_key !== undefined ? { gigKey: gig_key } : {}), by: "agent",
  })));

  server.registerTool("record_people_met", {
    title: "Record who was met at an In person event",
    description: "Save the people met at an event as people records (matched by email or name to existing ones) with a note on each and what was promised. Marks the event went if it was not yet, and sets the follow-up date. Sends nothing.",
    inputSchema: {
      id: z.number().int().positive(),
      people: z.array(z.object({
        person_id: z.number().int().positive().optional(),
        name: text.max(200).optional(),
        email: z.email().optional(),
        note: text.max(500).optional(),
        promised: text.max(500).optional(),
      })).max(50).default([]),
      follow_up_at: instant.nullable().optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id, people, follow_up_at }) => runTool(() =>
    recordPeopleMet(id, people.map(({ person_id, ...person }) => ({ ...person, ...(person_id ? { personId: person_id } : {}) })),
      { ...(follow_up_at !== undefined ? { followUpAt: follow_up_at } : {}), by: "agent" })));

  server.registerTool("remove_person_from_event", {
    title: "Remove a person from an In person event",
    description: "Take one person off an event, with their note and promise for it. The people record itself stays.",
    inputSchema: { id: z.number().int().positive(), person_id: z.number().int().positive() },
    annotations: { ...WRITE_IDEMPOTENT, destructiveHint: true },
  }, ({ id, person_id }) => runTool(() => removePersonFromEvent(id, person_id)));

  server.registerTool("list_networking_groups", {
    title: "List networking groups",
    description: "Groups the owner belongs to, with their usual schedule, the last event attended and the next one known.",
    inputSchema: {},
    annotations: READ_ONLY,
  }, () => runTool(() => ({ groups: listNetworkingGroups() })));

  server.registerTool("save_networking_group", {
    title: "Save a networking group",
    description: "Add a group the owner belongs to, or edit one by id. The same name again updates that group.",
    inputSchema: {
      id: z.number().int().positive().optional(),
      name: text.max(200),
      url: z.url().nullable().optional(),
      schedule: optionalText(300).describe("Usual schedule, e.g. First Tuesday, 18:30."),
      notes: optionalText(2000),
    },
    annotations: WRITE_IDEMPOTENT,
  }, (input) => runTool(() => saveNetworkingGroup(input)));

  server.registerTool("delete_networking_group", {
    title: "Delete a networking group",
    description: "Remove a saved group. Its events stay.",
    inputSchema: { id: z.number().int().positive() },
    annotations: { ...WRITE_IDEMPOTENT, destructiveHint: true },
  }, ({ id }) => runTool(() => ({ deleted: deleteNetworkingGroup(id) })));

  server.registerTool("get_in_person_results", {
    title: "In person results",
    description: "Events attended, people met, follow-ups done and due, events passed, and the events that led to a call, client or application. since limits it to events from that instant on.",
    inputSchema: { since: instant.optional() },
    annotations: READ_ONLY,
  }, ({ since }) => runTool(() => inPersonResults(since ? { since: new Date(since).toISOString() } : {})));

  server.registerTool("import_events", {
    title: "Import events from a calendar feed or event page",
    description: "Add events from a community calendar feed (format ics: the .ics text) or from an event page the owner's own signed-in tab already shows (format page: its HTML, read for schema.org Event data). gigradar fetches nothing. Past events are skipped; one already known stays one row. Signs up for nothing. See docs/in-person-sources.md for each site's terms.",
    inputSchema: {
      format: z.enum(["ics", "page"]),
      text: z.string().min(1).max(2_000_000),
      source_url: z.string().trim().min(1).max(2000).describe("The feed's URL or label (ics), or the page's URL (page)."),
      time_zone: z.string().optional().describe("Zone for page times written without an offset. Default: the owner's zone."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ format, text: body, source_url, time_zone }) => runTool(() => {
    const events = format === "ics" ? parseCalendarFeed(body, source_url) : parseEventPage(body, source_url, { ...(time_zone ? { timeZone: time_zone } : {}) });
    return { found: events.length, ...importEvents(events) };
  }));
}
