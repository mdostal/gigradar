// The settings of a `kind: "workday"` source (#563), kept apart from
// workday-source.ts so the config schema can check them without loading a
// DOM parser.
import { z } from "zod";

const TENANT_HOST = /^[a-z0-9-]+\.wd\d+\.myworkdayjobs\.com$/;
export const WORKDAY_SHARED_HOST = /^wd\d+\.myworkdaysite\.com$/;
const ID = /^[\w-]+$/;
export const WorkdaySettingsSchema = z.object({
  /** `acme.wd5.myworkdayjobs.com`, or the shared `wd5.myworkdaysite.com` (which then needs `tenant`). */
  host: z.string().transform((host) => host.trim().toLowerCase()).refine((host) => TENANT_HOST.test(host) || WORKDAY_SHARED_HOST.test(host), {
    message: "host must be a Workday career host, such as <tenant>.wd5.myworkdayjobs.com or wd5.myworkdaysite.com",
  }),
  /** The site id in the career page's address (`/en-US/<site>`). */
  site: z.string().regex(ID, "site must be the site id from the career page's address"),
  /** The tenant id, when it is not the host's first label (always so on myworkdaysite.com). */
  tenant: z.string().regex(ID, "tenant must be the tenant id from the career page's address").optional(),
  /** The site's own search box. */
  searchText: z.string().optional(),
  /** The site's own filters (facet name to Workday ids), as its address carries them. The config form saves it as JSON text. */
  appliedFacets: z.preprocess((value) => {
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }, z.record(z.string(), z.array(z.string().regex(/^[0-9a-f]{32}$/i)))).optional(),
}).refine((settings) => !WORKDAY_SHARED_HOST.test(settings.host) || settings.tenant !== undefined, {
  message: "a wdN.myworkdaysite.com host needs settings.tenant",
  path: ["tenant"],
});

/** Why a `kind: "workday"` source's settings cannot name a board, or undefined when they can. */
export function workdaySettingsProblem(settings: unknown): string | undefined {
  const parsed = WorkdaySettingsSchema.safeParse(settings ?? {});
  return parsed.success ? undefined : parsed.error.issues.map((issue) => `settings.${issue.path.join(".")}: ${issue.message}`).join("; ");
}

