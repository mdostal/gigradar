// People and company memory tools (#301): who the owner dealt with, what
// was said, and what happened to applications at their company.
//
// Thin clients of src/lib/people/. No config is read here; the memory
// adapter reads the raw `memory` section itself. The records are about
// other people: results leave contact details out unless the caller asks,
// and nothing is sent anywhere except to the memory backend the owner
// configured.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { applicationLabel, getPersonView, loadRelationshipHistory, rememberPerson, searchPeople } from "../../lib/people/index.js";
import { COMPANY_KINDS, INTERACTION_KINDS, INTERACTION_OUTCOMES } from "../../lib/store/people.js";
import { READ_ONLY, WRITE_IDEMPOTENT, gigKeySchema, runTool } from "../tool-kit.js";

const INCLUDE_CONTACT = z
  .boolean()
  .optional()
  .describe("Include contact handles (email, phone, profile links) and leave addresses in text as written. Default false: ask only when you need to contact the person.");

const isoDate = z.string().min(4).describe('An ISO date or timestamp, e.g. "2026-01-05". Omit for now.');

export function registerPeopleTools(server: McpServer): void {
  server.registerTool(
    "remember_person",
    {
      title: "Save what you know about a person",
      description:
        "Saves a person you dealt with (a recruiter, a hiring manager, an interviewer) and what you learned: their role and company, how they connect to an application, facts about them, and dated interactions (a message, a board thread, an interview round, a call note, an application they viewed). Every fact and interaction needs its source. The person is matched by `id`, then by a contact handle, then by name and company; otherwise a new person is created. Calling it again with the same input changes nothing. Save only what the owner stated or a cited source shows.",
      inputSchema: {
        id: z.number().int().positive().optional().describe("An existing person's `id` from get_person or search_people, to update that person."),
        name: z.string().min(1).optional().describe("The person's name. Required for a new person."),
        role: z.string().min(1).optional().describe('Their role, e.g. "Recruiter" or "VP Engineering".'),
        company: z
          .object({
            name: z.string().min(1),
            kind: z.enum(COMPANY_KINDS).optional().describe('"agency" for a recruiting or staffing agency, else "company".'),
          })
          .optional()
          .describe("Where they work."),
        handles: z
          .array(z.object({ channel: z.string().min(1).describe('e.g. "email", "linkedin", "phone", or a board id.'), handle: z.string().min(1) }))
          .optional()
          .describe("Ways to reach them. A handle identifies one person."),
        applications: z
          .array(z.object({ gigKey: gigKeySchema, relation: z.string().min(1).describe('e.g. "recruiter", "hiring-manager", "interviewer", "referrer".') }))
          .optional()
          .describe("Which applications they are connected to, and how."),
        facts: z
          .array(z.object({ text: z.string().min(1), source: z.string().min(1).describe('Where the fact came from, e.g. "owner", "call on 2026-01-05".'), date: isoDate.optional() }))
          .optional()
          .describe("Things known about the person, each with its source and date. An explicit fact with text scam blocks this person and their company from applications and replies."),
        interactions: z
          .array(
            z.object({
              kind: z.enum(INTERACTION_KINDS.filter((k) => k !== "fact") as [string, ...string[]]),
              summary: z.string().min(1).describe("What was said or what happened, in a sentence or two."),
              source: z.string().min(1).describe('Where this came from, e.g. "mail", "owner", a board id.'),
              date: isoDate.optional(),
              gigKey: gigKeySchema.optional(),
              outcome: z.enum(INTERACTION_OUTCOMES).optional().describe("What it meant for the application, if anything."),
            }),
          )
          .optional()
          .describe("Dated contacts with the person."),
        include_contact_details: INCLUDE_CONTACT,
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (args) =>
      runTool(() =>
        rememberPerson(
          {
            id: args.id,
            name: args.name,
            role: args.role,
            company: args.company,
            handles: args.handles,
            applications: args.applications,
            facts: args.facts,
            interactions: args.interactions as Parameters<typeof rememberPerson>[0]["interactions"],
          },
          { includeContactDetails: args.include_contact_details },
        ),
      ),
  );

  server.registerTool(
    "get_person",
    {
      title: "Get a person or an application's history",
      description:
        "Pass `id` for one person: their role and company, the applications they are connected to, the facts on record (with source and date), every dated interaction, and what happened to applications at their company (sent, viewed, replied, rejected, last outcome). Pass `gig_key` instead for everything on record about the people and company behind one application, each entry with an id to cite. Load this before drafting a reply, a follow-up or interview prep, and cite the entries you rely on. Nothing on record means nothing is known: do not guess.",
      inputSchema: {
        id: z.number().int().positive().optional().describe("The person's `id` from search_people."),
        gig_key: gigKeySchema.optional(),
        include_contact_details: INCLUDE_CONTACT,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      runTool(async () => {
        if ((args.id === undefined) === (args.gig_key === undefined)) throw new Error("get_person: pass exactly one of `id` or `gig_key`");
        if (args.id !== undefined) {
          const view = getPersonView(args.id, { includeContactDetails: args.include_contact_details });
          if (!view) throw new Error(`get_person: no person with id ${args.id}`);
          return view;
        }
        const history = await loadRelationshipHistory(args.gig_key!);
        return { application: applicationLabel(args.gig_key!) ?? null, ...history };
      }),
  );

  server.registerTool(
    "search_people",
    {
      title: "Search people and companies you dealt with",
      description:
        "Finds people by name, role, company, a contact handle, or anything said by or about them, best match first. When a memory service is configured it is searched too; text it returns that is not tied to a person on record is listed under `notes` with the service it came from. No match means nobody is on record.",
      inputSchema: {
        query: z.string().min(1).describe("A name, a company, a handle, or a few keywords."),
        limit: z.number().int().min(1).max(50).optional().describe("At most this many people. Default 10."),
        include_contact_details: INCLUDE_CONTACT,
      },
      annotations: READ_ONLY,
    },
    (args) => runTool(() => searchPeople(args.query, { limit: args.limit, includeContactDetails: args.include_contact_details })),
  );
}
