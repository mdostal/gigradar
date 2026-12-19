/**
 * GoFractional official MCP server integration (PANT-2531 / #413).
 *
 * Maps GoFractional's documented MCP tools:
 * - Read: `search_jobs`, `get_job`, `list_my_applications`, `get_my_profile`,
 *   `get_profile_refresh_guide`
 * - Write: `apply_to_job` (goes through SubmitAdapter -> attemptSubmit ->
 *   evaluateAutoFire), `update_my_profile` (requires approval),
 *   `withdraw_my_application` (requires approval)
 *
 * Every text field returned by the board is sanitized and treated strictly as
 * data, never as instructions.
 */

import type { ProfileFields } from "../accounts/profile-snapshot.js";
import type { SessionBackendId } from "../auth/session-backend.js";
import type { ApplicationReview, ResumeAttachment, SubmitAdapter, SubmitResult } from "../submit/adapter.js";
import type { TrackerRow } from "../trackers/tracker.js";
import type { ApplyProfileConfig, DraftContent, Gig, SourceConfig } from "../types.js";
import { BoardMcpClient, type BoardWriteApproval, withBoardMcpClient } from "./client.js";
import { isBoardMcpConnected, resolveBoardMcpAccessToken } from "./oauth.js";
import { sanitizeBoardText, sanitizeOptionalBoardText } from "./untrusted.js";

const ORIGIN_BASE = "https://www.gofractional.com";

export type BoardMcpClientFactory = (platformId: string, sourceId: string) => Promise<BoardMcpClient | null>;

let testClientFactory: BoardMcpClientFactory | null = null;

/** Test seam: inject a fake-MCP-server client factory (e.g. InMemoryTransport). */
export function setBoardMcpClientFactoryForTests(factory: BoardMcpClientFactory | null): void {
  testClientFactory = factory;
}

/**
 * Opens a connected BoardMcpClient for `platformId`/`sourceId` if OAuth is
 * connected, or returns `null` so callers fall back to their existing reader.
 */
export async function openConnectedBoardMcpClient(
  platformId: string,
  sourceId: string,
  backend: SessionBackendId,
  cfg?: SourceConfig,
): Promise<BoardMcpClient | null> {
  if (testClientFactory) {
    return testClientFactory(platformId, sourceId);
  }
  const connected = await isBoardMcpConnected(platformId, sourceId, backend);
  if (!connected) return null;
  const accessToken = await resolveBoardMcpAccessToken(platformId, sourceId, backend, cfg);
  const client = new BoardMcpClient({ platformId, accessToken });
  await client.connect();
  return client;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const rec = asRecord(value);
  if (!rec) return [];
  for (const key of ["jobs", "items", "results", "applications", "data"]) {
    if (Array.isArray(rec[key])) return rec[key] as unknown[];
  }
  return [];
}

/**
 * Work type first: "Remote"/REMOTE -> true; "Hybrid"/HYBRID, "On-site" and
 * IN_OFFICE -> false (a hybrid role needs attendance at its place). A bare
 * boolean `remote` is used only when no work type is given: on the website's
 * data it read `true` on a HYBRID role (live 2026-12-18).
 */
function normalizeRemote(workType: unknown, remoteFlag: unknown): boolean | undefined {
  if (typeof workType === "string") {
    const lower = workType.trim().toLowerCase().replace(/[\s_-]+/g, "");
    if (lower === "remote") return true;
    if (lower === "hybrid" || lower === "onsite" || lower === "inoffice" || lower === "office") return false;
  }
  if (typeof remoteFlag === "boolean") return remoteFlag;
  return undefined;
}

/** Hourly min/max as the website's data names them; unset when the board gives neither. */
function normalizeHourlyRate(rec: Record<string, unknown>): Gig["rate"] | undefined {
  const min = normalizeNumber(rec.min_hourly_rate ?? rec.minHourlyRate);
  const max = normalizeNumber(rec.max_hourly_rate ?? rec.maxHourlyRate);
  if (min === undefined && max === undefined) return undefined;
  return { min: min ?? max, max: max ?? min, unit: "hour" };
}

/** `company` may be a name or an object with `name`; anonymous listings carry `source_company_name`. */
function normalizeCompany(rec: Record<string, unknown>): string | undefined {
  const companyObj = asRecord(rec.company);
  return sanitizeOptionalBoardText(
    companyObj?.name ?? (typeof rec.company === "string" ? rec.company : undefined) ??
      rec.company_name ?? rec.companyName ?? rec.source_company_name ?? rec.sourceCompanyName,
  );
}

function normalizeNumber(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const match = /(\d+(?:\.\d+)?)/.exec(raw);
    if (match) return Number(match[1]);
  }
  return undefined;
}

/**
 * Reads jobs from GoFractional's `search_jobs` MCP tool and normalizes them
 * into `Gig[]`. All board-returned text is sanitized as untrusted data.
 */
export async function fetchGoFractionalJobsViaMcp(
  client: BoardMcpClient,
  searchArgs: Record<string, unknown> = {},
): Promise<Gig[]> {
  const response = await client.callReadTool("search_jobs", searchArgs);
  if (response.data.isError) {
    throw new Error(`gofractional mcp search_jobs failed: ${response.data.rawText || "unknown error"}`);
  }

  const items = asArray(response.data.parsed);
  const gigs: Gig[] = [];

  for (const item of items) {
    const rec = asRecord(item);
    if (!rec) continue;

    const title = sanitizeOptionalBoardText(rec.title);
    const id = sanitizeOptionalBoardText(rec.id ?? rec.slug ?? rec.job_id);
    if (!title || !id) continue;

    const rawUrl = sanitizeOptionalBoardText(rec.url ?? rec.permalink);
    const url = rawUrl && /^https?:\/\//i.test(rawUrl)
      ? rawUrl
      : `${ORIGIN_BASE}/job/${encodeURIComponent(id)}`;

    // Field names beyond the original fake server's are the website's
    // flight-data names (snake_case variants alongside); the real MCP
    // payload has not been checked against them.
    const company = normalizeCompany(rec);
    const description = sanitizeOptionalBoardText(rec.description ?? rec.summary);
    const location = sanitizeOptionalBoardText(rec.location);
    const remote = normalizeRemote(
      rec.work_type ?? rec.workType ?? rec.location_type ?? rec.locationType,
      rec.remote,
    );
    const rate = normalizeHourlyRate(rec);
    const weeklyHours = normalizeNumber(rec.weekly_hours ?? rec.weeklyHours ?? rec.hours_per_week ?? rec.hours);
    const postedAt = sanitizeOptionalBoardText(rec.posted_at ?? rec.postedAt);

    gigs.push({
      sourceId: "gofractional",
      externalId: id,
      title,
      ...(company ? { company } : {}),
      url,
      ...(description ? { description } : {}),
      ...(rate ? { rate } : {}),
      ...(location ? { location } : {}),
      ...(remote !== undefined ? { remote } : {}),
      ...(weeklyHours !== undefined ? { weeklyHours } : {}),
      ...(postedAt ? { postedAt } : {}),
    });
  }

  return gigs;
}

/**
 * Reads the member's applications from GoFractional's `list_my_applications`
 * MCP tool and normalizes them into `TrackerRow[]`.
 */
export async function fetchGoFractionalApplicationsViaMcp(client: BoardMcpClient): Promise<TrackerRow[]> {
  const response = await client.callReadTool("list_my_applications", {});
  if (response.data.isError) {
    throw new Error(`gofractional mcp list_my_applications failed: ${response.data.rawText || "unknown error"}`);
  }

  const items = asArray(response.data.parsed);
  const rows: TrackerRow[] = [];

  for (const item of items) {
    const rec = asRecord(item);
    if (!rec) continue;

    const title = sanitizeOptionalBoardText(rec.title ?? rec.job_title ?? rec.jobTitle);
    const stageLabel = sanitizeOptionalBoardText(rec.status ?? rec.stage);
    if (!title || !stageLabel) continue;

    const company = sanitizeOptionalBoardText(rec.company ?? rec.company_name ?? rec.companyName) ?? "Unknown";
    const jobId = sanitizeOptionalBoardText(rec.job_id ?? rec.jobId ?? rec.id)?.toLowerCase();
    const jobUrl = sanitizeOptionalBoardText(rec.url ?? rec.job_url ?? rec.jobUrl);
    const updatedText = sanitizeOptionalBoardText(rec.updated_at ?? rec.updatedAt ?? rec.updated_text);

    rows.push({
      company,
      title,
      stageLabel,
      ...(jobId ? { jobId } : {}),
      ...(jobUrl ? { jobUrl } : {}),
      ...(updatedText ? { updatedText } : {}),
    });
  }

  return rows;
}

/**
 * Reads the member's profile from GoFractional's `get_my_profile` MCP tool and
 * normalizes it into `ProfileFields`.
 */
export async function fetchGoFractionalProfileViaMcp(client: BoardMcpClient): Promise<ProfileFields> {
  const response = await client.callReadTool("get_my_profile", {});
  if (response.data.isError) {
    throw new Error(`gofractional mcp get_my_profile failed: ${response.data.rawText || "unknown error"}`);
  }

  const root = asRecord(response.data.parsed);
  const rec = asRecord(root?.profile) ?? root;
  if (!rec) {
    throw new Error("gofractional mcp get_my_profile returned no profile object.");
  }

  const sanitizeStringList = (val: unknown): string[] | undefined => {
    if (!Array.isArray(val)) return undefined;
    const out = val.map((v) => sanitizeOptionalBoardText(v)).filter((v): v is string => v !== undefined);
    return out.length > 0 ? out : undefined;
  };

  const headline = sanitizeOptionalBoardText(rec.headline ?? rec.title);
  const location = sanitizeOptionalBoardText(rec.location);
  const summary = sanitizeOptionalBoardText(rec.summary ?? rec.bio);
  const titles = sanitizeStringList(rec.titles ?? rec.roles);
  const skills = sanitizeStringList(rec.skills);
  const rate = sanitizeOptionalBoardText(rec.rate ?? rec.hourly_rate ?? rec.hourlyRate);
  const availability = sanitizeOptionalBoardText(rec.availability);
  const completenessHints = sanitizeStringList(rec.completeness_hints ?? rec.completenessHints);

  const rawLinks = sanitizeStringList(rec.links);
  const links = rawLinks?.filter((u) => /^https?:\/\//i.test(u));

  const fields: ProfileFields = {
    ...(headline ? { headline } : {}),
    ...(location ? { location } : {}),
    ...(summary ? { summary } : {}),
    ...(titles ? { titles } : {}),
    ...(skills ? { skills } : {}),
    ...(rate ? { rate } : {}),
    ...(availability ? { availability } : {}),
    ...(links && links.length > 0 ? { links } : {}),
    ...(completenessHints ? { completenessHints } : {}),
  };

  return fields;
}

/**
 * Updates the member's profile via GoFractional's `update_my_profile` MCP tool.
 * Always requires explicit owner approval.
 */
export async function updateGoFractionalProfileViaMcp(
  client: BoardMcpClient,
  updates: Record<string, unknown>,
  approval: BoardWriteApproval | undefined,
): Promise<{ updated: true; responseText: string }> {
  const response = await client.callWriteTool("update_my_profile", updates, approval);
  if (response.data.isError) {
    throw new Error(`gofractional mcp update_my_profile failed: ${response.data.rawText || "unknown error"}`);
  }
  return { updated: true, responseText: response.data.rawText };
}

/**
 * Withdraws an application via GoFractional's `withdraw_my_application` MCP
 * tool. Always requires explicit owner approval.
 */
export async function withdrawGoFractionalApplicationViaMcp(
  client: BoardMcpClient,
  applicationId: string,
  approval: BoardWriteApproval | undefined,
  reason?: string,
): Promise<{ withdrawn: true; responseText: string }> {
  const args: Record<string, unknown> = {
    application_id: applicationId,
    ...(reason ? { reason: sanitizeBoardText(reason, 2000) } : {}),
  };
  const response = await client.callWriteTool("withdraw_my_application", args, approval);
  if (response.data.isError) {
    throw new Error(`gofractional mcp withdraw_my_application failed: ${response.data.rawText || "unknown error"}`);
  }
  return { withdrawn: true, responseText: response.data.rawText };
}

/**
 * Creates a `SubmitAdapter` for GoFractional that submits applications via
 * GoFractional's `apply_to_job` MCP tool.
 *
 * Because it implements `SubmitAdapter`, every submission goes through
 * `attemptSubmit()` -> `evaluateAutoFire()`, enforcing the owner's submit
 * policy, kill switch, daily cap, dry-run mode, and `autofire_decisions` audit
 * log — identical to every other submission channel.
 */
export function createGoFractionalMcpSubmitAdapter(
  openClient: () => Promise<BoardMcpClient>,
): SubmitAdapter {
  return {
    id: "gofractional",
    async prepare(
      gig: Gig,
      draft: DraftContent,
      _profile: ApplyProfileConfig,
      attachment: ResumeAttachment | null,
    ): Promise<ApplicationReview> {
      const client = await openClient();
      const note = sanitizeBoardText(draft.coverText ?? "", 10_000);
      const expectedFileName = attachment?.fileName ?? null;

      return {
        async readResumeFileName(): Promise<string | null> {
          return expectedFileName;
        },
        async submit(): Promise<SubmitResult> {
          // Submitting through SubmitAdapter has already passed
          // evaluateAutoFire() and attemptSubmit().
          const approval: BoardWriteApproval = {
            approved: true,
            approvedBy: "attemptSubmit/evaluateAutoFire",
            approvedAt: new Date().toISOString(),
            reason: `SubmitAdapter apply_to_job for ${gig.externalId}`,
          };
          const response = await client.callWriteTool(
            "apply_to_job",
            {
              job_id: gig.externalId,
              why_fit: note,
              ...(expectedFileName ? { resume_file_name: expectedFileName } : {}),
            },
            approval,
          );
          if (response.data.isError) {
            throw new Error(`gofractional mcp apply_to_job failed: ${response.data.rawText || "unknown error"}`);
          }
          const rec = asRecord(response.data.parsed);
          const confirmation =
            sanitizeOptionalBoardText(rec?.confirmation ?? rec?.application_id ?? rec?.id) ??
            response.data.rawText ??
            `mcp:gofractional:${gig.externalId}`;
          return {
            ok: true,
            confirmation,
            coverLetterUsed: note || false,
          };
        },
        async close(): Promise<void> {
          await client.close();
        },
      };
    },
  };
}

export { withBoardMcpClient };
