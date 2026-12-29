// MCP tools over tailored resumes (PANT-2013): generate a resume for one
// gig from the career knowledge graph, read and re-check what was
// generated, and record which one was sent. The header comes from the raw
// config (readRawConfig()); nothing here resolves a secret.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { Config } from "../../lib/types.js";
import { chooseResume } from "../../lib/apply/resume-choice.js";
import { readResumeProfile } from "../../lib/config/resume-rules.js";
import { readRawConfig } from "../../lib/config/save.js";
import { loadBaseResume } from "../../lib/documents/base-resume.js";
import { RESUME_TEMPLATES } from "../../lib/documents/resume-render.js";
import { resumeHeaderFromConfig, tailoredResumeFile, tailorResume, tailoringFallbackReason, verifyTailoredResume } from "../../lib/documents/tailored-resume.js";
import { resumeCareerFacts } from "../../lib/sosia/resume.js";
import { getGig, resolveGigKey } from "../../lib/store/gigs.js";
import { getResumeOverride } from "../../lib/store/resume-overrides.js";
import { attachTailoredResume, getTailoredResume, listTailoredResumes, type TailoredResumeRecord } from "../../lib/store/tailored-resumes.js";
import { GIG_KEY_DESCRIPTION, READ_ONLY, WRITE, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";

const id = z.number().int().positive().describe("A tailored resume id (from tailor_resume or get_tailored_resume).");

/** The record with the file to upload when it passed the gate. */
function view(record: TailoredResumeRecord) {
  return record.status === "ready" ? { ...record, file: tailoredResumeFile(record.id) } : { ...record, file: null };
}

export function registerTailoredResumeTools(server: McpServer) {
  server.registerTool(
    "tailor_resume",
    {
      title: "Tailor a resume to a gig",
      description:
        "Writes a resume for one gig from the career knowledge graph: the projects, roles, stack versions, outcomes, live deployments and owner-confirmed transferable experience that back the listing's requirements, every line cited to the graph facts it is built from. Each employer's bullets come first from the stored resume the resume rules (or this gig's pick) choose, quoted as written, then from the graph. No model call; the same graph and listing give the same bytes. Every line goes through the grounding review: an unsourced sentence, a volunteered lack or a placeholder stores it as `blocked` (with the warnings) and it can never be sent. One that passes but shows too little work (fewer than two recent employers with two accomplishment bullets) is stored as `sparse` (reason in `grounding.sparse`) and is not sent either: send the stored resume instead. A `ready` one comes back with `file`: upload `file.fileRef` and record the application with `resumeUsed` set to `file.id` (`tailored:<id>`). Requirements the graph knows nothing about are listed under `requirements.unknown` and left out of the resume. A listing with no description, or whose description names nothing the graph backs, is not tailored: it comes back as `status: \"fallback\"` with the `reason` and the stored resume the resume rules choose for the role (`resume`); send that one and record it as `resumeUsed`. Once Sosia owns the career records, the graph is Sosia's answer for this listing and every line is cited `sosia:fact/<id>`; if Sosia does not answer, no resume is made (an error, never GigRadar's old tables). Stores a new resume each call it tailors.",
      inputSchema: {
        key: z.string().min(1).describe(GIG_KEY_DESCRIPTION),
        template: z.enum(RESUME_TEMPLATES).optional().describe('PDF layout: "classic" (default) or "compact".'),
      },
      annotations: WRITE,
    },
    ({ key, template }) =>
      runTool(async () => {
        const raw = readRawConfig();
        const gigKey = resolveGigKey(key);
        const gig = getGig(gigKey);
        const profile = readResumeProfile(raw);
        // PANT-4258: once Sosia owns the career records the resume is built from Sosia's answer, or not at all.
        // The `sosia` section holds a command and environment names, never a secret.
        const facts = gig ? await resumeCareerFacts(gig, raw as Pick<Config, "sosia">) : undefined;
        try {
          const thin = gig ? tailoringFallbackReason(gig, { facts }) : null;
          if (gig && thin) return { status: "fallback" as const, reason: thin, resume: chooseResume(gig, profile, getResumeOverride(gigKey)), file: null };
          const baseResume = gig ? await loadBaseResume(gig, profile, getResumeOverride(gigKey)) : null;
          return view(tailorResume(gigKey, { header: resumeHeaderFromConfig(raw), template, baseResume, facts }).record);
        } finally {
          facts?.db.close();
        }
      }),
  );
  server.registerTool(
    "get_tailored_resume",
    {
      title: "Get tailored resumes",
      description:
        "With `id`: that tailored resume (Markdown, status, each line's graph citations, the grounding review and the listing's requirements by status). With `key`: every resume generated for that gig, newest first.",
      inputSchema: { id: id.optional(), key: z.string().min(1).optional().describe(GIG_KEY_DESCRIPTION) },
      annotations: READ_ONLY,
    },
    ({ id: resumeId, key }) =>
      runTool(() => {
        if (resumeId !== undefined) {
          const record = getTailoredResume(resumeId);
          if (!record) throw new Error(`No tailored resume ${resumeId}`);
          return record;
        }
        if (!key) throw new Error("Give an id or a gig key");
        return { resumes: listTailoredResumes(resolveGigKey(key)) };
      }),
  );
  server.registerTool(
    "get_tailored_resume_check",
    {
      title: "Re-check a tailored resume against the graph",
      description:
        "Checks a stored tailored resume against the career graph as it is now: `stale` lists the lines whose cited facts were edited or removed since it was generated (regenerate before sending it). Profile and stored-resume lines, and lines cited to Sosia (`sosia:`), are listed under `unchecked`. Writes nothing.",
      inputSchema: { id },
      annotations: READ_ONLY,
    },
    ({ id: resumeId }) => runTool(() => verifyTailoredResume(resumeId)),
  );
  server.registerTool(
    "attach_tailored_resume",
    {
      title: "Record which tailored resume was sent",
      description:
        "Records on a gig's application which tailored resume was sent, when the application was recorded without `resumeUsed: tailored:<id>`. Refuses a blocked or sparse resume and one generated for another gig.",
      inputSchema: { key: z.string().min(1).describe(GIG_KEY_DESCRIPTION), id },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ key, id: resumeId }) =>
      runTool(() => {
        const gigKey = resolveGigKey(key);
        attachTailoredResume(gigKey, resumeId);
        return { gigKey, tailoredResumeId: resumeId };
      }),
  );
}
