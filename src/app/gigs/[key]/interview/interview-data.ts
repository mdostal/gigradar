// gigradar-command-center epic, interview-workspace-page story. Once a
// gig's status is "interview" it gets its own page instead of a table row
// -- this assembles everything that page needs in one server-side read.
// Config is read via readRawConfig() (never loadConfig()) -- Materials only
// ever needs the RAW Profile/ApplyProfileConfig shape, never a resolved
// secret, so this stays on the non-resolving read path CLAUDE.md's
// "Secrets" contract requires by default.
import { readRawConfig } from "@/lib/config/save";
import { ConfigSchema } from "@/lib/config/schema";
import { isValidTimeZone } from "@/lib/apply/zoned-time";
import { getDraft, getGig, getInterviewPrep, listInterviewRounds } from "@/lib/store";
import type { StoredDraft, StoredGig, StoredInterviewRound } from "@/lib/store";
import type { PrepPacketContent } from "@/lib/apply/prep";
import type { ApplyProfileConfig, Profile } from "@/lib/types";

export interface InterviewWorkspaceData {
  gig: StoredGig;
  prep: PrepPacketContent | undefined;
  draft: StoredDraft | undefined;
  profile: Profile | undefined;
  applyProfile: ApplyProfileConfig | undefined;
  /** The application's interview rounds (#298), in the order they were recorded. */
  rounds: StoredInterviewRound[];
  /** The profile's time zone when it is a zone name a round can be scheduled in, else "". */
  defaultZone: string;
}

/** Returns `undefined` for an unknown key -- the page treats that as a real 404, not an empty workspace. */
export function loadInterviewWorkspaceData(key: string): InterviewWorkspaceData | undefined {
  const gig = getGig(key);
  if (!gig) return undefined;

  const prep = getInterviewPrep(key)?.content;
  const draft = getDraft(key);

  // Tolerant, same posture as dashboard-data.ts's own raw-config reads: an
  // incomplete/never-configured Profile degrades the Materials section to
  // "nothing on file yet" rather than a crashed page.
  const parsedConfig = ConfigSchema.safeParse(readRawConfig());
  const profile = parsedConfig.success ? parsedConfig.data.profile : undefined;
  const applyProfile = parsedConfig.success ? parsedConfig.data.applyProfile : undefined;

  const defaultZone = profile?.timezone && isValidTimeZone(profile.timezone) ? profile.timezone : "";
  return { gig, prep, draft, profile, applyProfile, rounds: listInterviewRounds({ gigKey: key }), defaultZone };
}
