// Two for today over MCP (PANT-4817): record events, see the day, note what
// happened, and the door for the owner's other agents. No tool here approves
// a text or sends: the owner approves on the dashboard, and a sender asks
// check_two_today_send first.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { wrapUntrustedBoardData } from "../../lib/board-mcp/untrusted.js";
import { redactContactDetails } from "../../lib/people/index.js";
import { withTransaction } from "../../lib/store/db.js";
import { findPersonByHandle, getPerson } from "../../lib/store/people.js";
import { activeHolds, addHold, EVENT_KINDS, eventsWithoutSource, getEvent, heldBy, isRealDay, listRequests, listRunnersUp, nowOf, openTwoToday, recordEvents, setOutsideRequests, type TwoRequest } from "../../lib/store/two-today.js";
import { peopleByProfile } from "../../lib/two-today/check.js";
import { runDay } from "../../lib/two-today/collect.js";
import { companyChart, recordCompanyMap, shortChart, type Chart, type ChartNode } from "../../lib/two-today/company-map.js";
import { signalProviders, twoTodayContext } from "../../lib/two-today/context.js";
import { agentOf, askDoor, GIVE, giveContacts, givenContacts, MAX_GIVEN_A_DAY, MAX_RESERVE_DAYS, release, report, reserve, RESERVE_DAYS } from "../../lib/two-today/door.js";
import { addForApplication, readyToSend, recordAccepted, recordLater, recordNo, recordReplied, recordResult, recordSent } from "../../lib/two-today/flow.js";
import { keepPerson } from "../../lib/two-today/keep-person.js";
import { results } from "../../lib/two-today/results.js";
import { weeklyRoom, type TwoContext } from "../../lib/two-today/room.js";
import { addDays, localDay, morningOf, weekOf } from "../../lib/two-today/working-days.js";
import { gigKeySchema, READ_ONLY, runTool, WRITE, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD } from "../tool-kit.js";

const link = z.url({ protocol: /^https?$/ }).max(4000);
const line = (max: number) => z.string().trim().min(1).max(max);
const day = z.iso.date();
const time = z.iso.datetime({ offset: true });
const requestId = z.number().int().positive().describe("The request's `id` from get_two_today.");
const personId = z.number().int().positive().describe("The person's id in GigRadar.");
const agent = line(63).describe("Your agent id, as the owner set it up on the Two for today page.");
const OPEN = ["suggested", "approved", "sent", "accepted", "welcome-ready", "welcome-approved", "welcomed", "replied", "later"] as const;

/** GigRadar's own facts stay outside; everything a person or a website wrote goes under `outside`. */
function present(request: TwoRequest, ctx: TwoContext) {
  const person = getPerson(request.personId, ctx);
  const second = request.secondPersonId ? getPerson(request.secondPersonId, ctx) : undefined;
  const event = request.eventId ? getEvent(request.eventId, ctx) : null;
  const clean = (text: string | null | undefined) => (text ? redactContactDetails(text) : null);
  return {
    id: request.id, day: request.day, purpose: request.purpose, status: request.status, channel: request.channel, score: request.score, personId: request.personId,
    sentAt: request.sentAt, acceptedAt: request.acceptedAt, welcomeDueAt: request.welcomeDueAt, laterUntil: request.laterUntil,
    outside: wrapUntrustedBoardData(event?.provider ?? "gigradar", {
      name: clean(person?.name), role: clean(person?.role), company: clean(person?.company?.name),
      why: request.reasons.map(clean), personWhy: clean(request.personWhy), sharedConnection: clean(request.sharedConnection),
      secondOption: second ? { personId: second.id, name: clean(second.name), role: clean(second.role), why: clean(request.secondWhy) } : null,
      event: event ? { kind: event.kind, headline: clean(event.headline), quote: clean(event.quote), sourceUrl: event.sourceUrl, date: event.occurredOn } : null,
      note: request.note, welcome: request.welcome,
    }),
  };
}

/** The chart the owner sees on the card, as one list. */
function presentChart(request: TwoRequest, ctx: TwoContext) {
  const company = (request.eventId === null ? null : getEvent(request.eventId, ctx)?.company) ?? getPerson(request.personId, ctx)?.company?.name;
  if (!company) return null;
  const full = companyChart(company, ctx, { first: request.personId, second: request.secondPersonId, offer: ctx.settings.offers.find((offer) => offer.id === request.offerId) });
  const chart: Chart = shortChart(full) ?? full;
  const clean = (text: string) => redactContactDetails(text);
  const people: unknown[] = [];
  const add = (nodes: ChartNode[], boss: string | null) => {
    for (const node of nodes) {
      people.push({
        personId: node.person.id, name: clean(node.person.name), role: node.person.role ? clean(node.person.role) : null, contact: node.place,
        reportsTo: boss, ...(boss && node.guessed ? { reportsToGuessed: true } : {}), marks: node.marks.map((mark) => `${clean(mark.label)}${mark.guessed ? " (guessed)" : ""}`),
      });
      add(node.reports, clean(node.person.name));
    }
  };
  add([...chart.roots, ...chart.loose], null);
  return wrapUntrustedBoardData(full.source ?? "gigradar", { company: full.company, source: full.source, asOf: full.asOf, mapLink: full.mapUrl, total: full.total + full.leftOut, people });
}

export function registerTwoTodayTools(server: McpServer): void {
  server.registerTool("get_two_today", {
    title: "Two for today",
    description:
      "Today's one or two people with the event behind each, the chart of who is who at the company, why them, the second option and the draft; the runners-up and why not; open requests from earlier days; how much room is left this week; and results by event type, role and wording (too few is said as such). Approving a text happens on the dashboard, by the owner.",
    inputSchema: { day: day.optional().describe("Another day than today.") },
    annotations: READ_ONLY,
  }, (args) => runTool(() => {
    const ctx = twoTodayContext();
    const today = localDay(nowOf(ctx), ctx.zone);
    const shown = args.day ?? today;
    const requests = listRequests({ day: shown }, ctx);
    return {
      day: shown, today: requests.map((request) => ({ ...present(request, ctx), chart: presentChart(request, ctx) })),
      open: listRequests({ statuses: [...OPEN] }, ctx).filter((request) => request.day !== shown).map((request) => present(request, ctx)),
      runnersUp: listRunnersUp(shown, ctx).slice(0, 25).map((row) => {
        const event = getEvent(row.eventId, ctx);
        return { score: row.score, event: wrapUntrustedBoardData(event?.provider ?? "gigradar", { whyNot: row.whyNot, company: event?.company ?? null, headline: redactContactDetails(event?.headline ?? ""), sourceUrl: event?.sourceUrl ?? null, date: event?.occurredOn ?? null }) };
      }),
      eventsWithoutLinkOrDate: eventsWithoutSource(addDays(today, -ctx.settings.maxAgeDays), ctx),
      room: weeklyRoom(ctx), results: wrapUntrustedBoardData("gigradar", results(ctx)),
    };
  }));

  server.registerTool("record_events", {
    title: "Record events at companies",
    description:
      "Keeps 1 to 50 things that just happened at companies (funding, a launch, a new leader, a big change, a hiring push, a post somebody wrote), read in the news, on a company page or in the visible browser tab. Copy the words exactly and give the link and the date the source shows: an event without both is kept but never used to write to anybody. Add people you saw named, with their role. The same event again changes nothing, except that a missing link or date is filled in. Writes to nobody.",
    inputSchema: { events: z.array(z.object({
      company: line(200), kind: z.enum(EVENT_KINDS), headline: line(300),
      quote: line(4000).describe("The exact words of the source."),
      sourceUrl: link.nullable().optional(), sourceName: line(200),
      date: day.nullable().optional().describe("The day the source shows for the event. Null when it shows none; never guess."),
      people: z.array(z.object({
        name: line(200), role: line(200).nullable().optional(), profileLink: link.nullable().optional(),
        why: line(300).optional().describe("Why this person, if the source says so."),
        author: z.boolean().optional().describe("They wrote the post themselves."),
        sharedConnection: line(200).nullable().optional().describe("Full name of somebody the owner and they both know."),
      }).strict()).max(20).optional(),
    }).strict()).min(1).max(50) },
    annotations: WRITE_IDEMPOTENT,
  }, ({ events }) => runTool(() => {
    const ctx = twoTodayContext();
    return withTransaction(openTwoToday(ctx), () => ({ events: recordEvents(events.map(({ date, people, ...event }) => ({
      ...event, occurredOn: date ?? null, provider: "agent",
      people: (people ?? []).flatMap(({ profileLink, ...person }) => {
        const id = keepPerson({ ...person, profileUrl: profileLink ?? null }, event.company, ctx);
        return id === null ? [] : [{ personId: id, why: person.why ?? "", author: person.author ?? false, sharedConnection: person.sharedConnection ?? null }];
      }),
    })), ctx) }));
  }));

  const claimed = z.union([z.boolean(), z.literal("guessed")]).optional();
  server.registerTool("record_company_map", {
    title: "Record who is who at a company",
    description:
      "Keeps the chart of a company that the owner sees on the Two for today card: who leads, who reports to whom, who owns the problem, who decides and who can introduce the owner. Say `true` only for what the source says and `\"guessed\"` for what you worked out; leave out what you don't know. Replaces the earlier chart of that company, and DealFrame won't replace it. Record it before pick_two_today, so that the right person is picked. Writes to nobody.",
    inputSchema: {
      company: line(200), source: line(200).describe("Where this comes from, for example DealFrame."),
      asOf: day.optional().describe("The day the source shows."),
      mapLink: z.url({ protocol: /^https$/ }).max(4000).optional().describe("The company's map in DealFrame."),
      people: z.array(z.object({
        name: line(200), role: line(200).nullable().optional(), profileLink: link.nullable().optional(),
        reportsTo: line(4000).nullable().optional().describe("The name or profile link of the person they report to."),
        reportsToGuessed: z.boolean().optional(), leads: claimed.describe("Leads the company."), ownsProblem: claimed.describe("Owns the problem the owner can help with."), decides: claimed,
        canIntroduce: z.boolean().optional().describe("Knows the owner well enough to introduce them. Only when a source or the owner says so, never a guess."),
        knownThrough: line(200).nullable().optional().describe("Full name of somebody the owner and they both know. Only when a source or the owner says so."),
      }).strict()).min(1).max(200),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ company, source, asOf, mapLink, people }) => runTool(() => {
    const kept = recordCompanyMap({
      company, source, byHand: true, asOf: asOf ?? null, mapUrl: mapLink ?? null, leftOut: 0,
      people: people.map(({ profileLink, ...person }) => ({ ...person, profileUrl: profileLink ?? null })),
    }, twoTodayContext());
    return { people: kept.people.map((person) => person.id), notSaved: wrapUntrustedBoardData("agent", kept.notSaved) };
  }));

  server.registerTool("pick_two_today", {
    title: "Collect and pick two for today",
    description:
      "Collects fresh events (hiring posts, jobs GigRadar found, and DealFrame when the owner connected it) and picks at most two people for today, each still waiting for the owner's approval. Never fills up: fewer than two good ones means fewer than two. Calling it again keeps today's people. Writes to nobody.",
    inputSchema: {}, annotations: WRITE_OPEN_WORLD,
  }, () => runTool(async () => {
    const ctx = twoTodayContext();
    const { picked, ...result } = await runDay(ctx, signalProviders(ctx));
    return { ...result, picked: picked.map((request) => present(request, ctx)) };
  }));

  server.registerTool("check_two_today_send", {
    title: "May this message go out now?",
    description:
      "Ask this right before sending a request or a welcome. `maySend` is true only when the owner approved exactly `text` and nobody else writes to this person, they did not answer, and there is room this week. Send `text` and nothing else, then call record_two_today_step with `sent`.",
    inputSchema: { id: requestId }, annotations: READ_ONLY,
  }, ({ id }) => runTool(() => readyToSend(id, twoTodayContext())));

  server.registerTool("record_two_today_step", {
    title: "Record what happened with a request",
    description:
      "Notes one step of a request: `sent` with the exact text that went out (refused when it is not the approved one), `accepted` (starts the timer for the welcome draft), `replied` (stops it), `later` with the date they named, `no`, or that a `call` or `work` came of it. Record only what you saw or the owner told you.",
    inputSchema: {
      id: requestId, step: z.enum(["sent", "accepted", "replied", "later", "no", "call", "work"]),
      text: z.string().max(4000).optional().describe("For `sent`: exactly what was sent; empty for a request without a note."),
      at: time.optional().describe("When it happened, if not now."),
      until: day.optional().describe("For `later`: the date they named."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id, step, text, at, until }) => runTool(() => {
    const ctx = twoTodayContext();
    const when = at ? { at } : {};
    const done = () => {
      switch (step) {
        case "sent": if (text === undefined) throw new Error("`sent` needs `text`, exactly as it went out."); return recordSent(id, { text, ...when }, ctx);
        case "accepted": return recordAccepted(id, when, ctx);
        case "replied": return recordReplied(id, when, ctx);
        case "later": if (!until) throw new Error("`later` needs `until`, the date they named."); return recordLater(id, { until }, ctx);
        case "no": return recordNo(id, ctx);
        default: return recordResult(id, step, when, ctx);
      }
    };
    return present(done(), ctx);
  }));

  server.registerTool("request_connection_for_application", {
    title: "Connect with somebody for an application",
    description:
      "Puts a connection request to a person at a company the owner applied to on the Two for today page, using the applications' own share of the weekly room (or the held-back one). The owner still approves the text there. Refused when the person may not be written to or the share is used.",
    inputSchema: { personId, gigKey: gigKeySchema, share: z.enum(["application", "held"]).optional() },
    annotations: WRITE,
  }, ({ personId: id, gigKey, share }) => runTool(() => {
    const ctx = twoTodayContext();
    return present(addForApplication({ personId: id, gigKey, ...(share ? { purpose: share } : {}) }, ctx), ctx);
  }));

  server.registerTool("record_other_requests", {
    title: "Count requests sent by another tool",
    description: "Tells GigRadar how many connection requests another tool sent from the same LinkedIn account in a week, so the weekly room is right. The number replaces the earlier one for that tool and week.",
    inputSchema: { sender: line(63).describe("The tool that sent them."), count: z.number().int().min(0).max(500), week: day.optional().describe("Any day in that week. Default this week.") },
    annotations: WRITE_IDEMPOTENT,
  }, ({ sender, count, week }) => runTool(() => {
    const ctx = twoTodayContext();
    setOutsideRequests(weekOf(week ?? localDay(nowOf(ctx), ctx.zone)), sender, count, ctx);
    return weeklyRoom(ctx);
  }));

  server.registerTool("give_contacts", {
    title: "Get people for another agent",
    description:
      `For an agent of the same owner that writes in its own name: gives people who suit its product, with name, email address, role, company, profile link, how the owner knows them and why they fit. Everybody given is marked as taken at once: no other agent gets them and the owner's own picks pass them by, so ask only for as many as you will write to (default ${GIVE}, at most ${MAX_GIVEN_A_DAY} a day). \`again\` true shows the people you were given before, all of them unless you give a limit, and takes nobody new; an address is left out once nobody may write to them. Leaves out anybody without a saved email address, in an open conversation, waiting for a date, or who said no. Never phone numbers, notes, ratings or messages. Tell hold_contact how it went.`,
    inputSchema: { agent, limit: z.number().int().min(1).max(MAX_GIVEN_A_DAY).optional(), again: z.boolean().optional() }, annotations: WRITE,
  }, ({ agent: id, limit, again }) => runTool(() => {
    const ctx = twoTodayContext();
    agentOf(id, ctx);
    if (again) return { total: heldBy("taken", id, ctx).length, contacts: wrapUntrustedBoardData("gigradar", { people: givenContacts(id, ctx, limit) }) };
    const { people, leftToday } = giveContacts(id, ctx, limit);
    return { leftToday, contacts: wrapUntrustedBoardData("gigradar", { people }) };
  }));

  server.registerTool("check_contact", {
    title: "May anybody write to this person?",
    description:
      "The one answer every sender uses before a first message: `free`, `hold` (wait, with a date when there is one) or `taken` (do not write). Ask by person id, profile link or email address. `known` false means GigRadar has no record of them. Give your `agent` id so your own reservation doesn't count against you. The reason is not given.",
    inputSchema: { personId: personId.optional(), profileLink: link.optional(), email: z.email().max(320).optional(), agent: agent.optional() },
    annotations: READ_ONLY,
  }, (args) => runTool(() => {
    if ([args.personId, args.profileLink, args.email].filter((item) => item !== undefined).length !== 1) throw new Error("Give one of `personId`, `profileLink` or `email`.");
    const ctx = twoTodayContext();
    if (args.profileLink && !/linkedin\.com\/(?:in|pub)\/[^/?#\s]/i.test(args.profileLink)) throw new Error("That is not a LinkedIn profile link.");
    const id = args.personId ?? (args.profileLink ? peopleByProfile(args.profileLink, openTwoToday(ctx))[0] : findPersonByHandle({ channel: "email", handle: args.email! }, ctx)?.id);
    const person = id === undefined ? undefined : getPerson(id, ctx);
    if (!person) {
      if (args.personId) throw new Error(`No person ${args.personId}.`);
      return { known: false, state: "free", until: null };
    }
    return { known: true, personId: person.id, ...askDoor(person.id, args.agent ?? null, ctx) };
  }));

  server.registerTool("hold_contact", {
    title: "Reserve a person, or say they are taken",
    description:
      `Tells every sender about one person. \`reserve\` keeps a free person for your agent (${RESERVE_DAYS} days, or \`until\`, at most ${MAX_RESERVE_DAYS} days) and \`release\` gives them back; it is no permission to write. After writing to somebody you were given: \`wait\` with the date they named, or \`no\`; \`taken\` when you wrote to somebody you had reserved. Without \`agent\`, \`wait\` and \`no\` record what the person told the owner.`,
    inputSchema: { personId, what: z.enum(["reserve", "release", "taken", "wait", "no"]), agent: agent.optional(), until: day.optional() },
    annotations: WRITE_IDEMPOTENT,
  }, ({ personId: id, what, agent: by, until }) => runTool(() => {
    const ctx = twoTodayContext();
    if (!getPerson(id, ctx)) throw new Error(`No person ${id}.`);
    if (what === "wait" && !until) throw new Error("`wait` needs `until`, the date they named.");
    if (!by) {
      if (what === "no") addHold({ personId: id, kind: "no", holder: "owner" }, ctx);
      else if (what === "wait") {
        if (!isRealDay(until!) || until! <= localDay(nowOf(ctx), ctx.zone)) throw new Error("The date must be still to come.");
        const at = morningOf(until!, ctx.zone);
        // An agent may lengthen a wait. Only the owner shortens one, on the page.
        if (activeHolds([id], ctx).some((hold) => hold.kind === "wait" && hold.holder === "owner" && hold.until !== null && hold.until > at)) throw new Error("They already asked to wait longer than that.");
        addHold({ personId: id, kind: "wait", holder: "owner", until: at }, ctx);
      } else throw new Error(`\`${what}\` needs \`agent\`.`);
    } else if (what === "reserve") reserve(by, id, until, ctx);
    else if (what === "release") release(by, id, ctx);
    else report(by, id, what === "wait" ? { what, until: until! } : { what }, ctx);
    return { personId: id, ...askDoor(id, by ?? null, ctx) };
  }));
}
