// PANT-1962 (#365): which ATS candidate portal an address belongs to, the
// account that covers it, and what an apply run says about profile reuse.
import { describe, expect, it } from "vitest";
import { AccountConfigSchema } from "../../config/schema.js";
import type { AccountConfig } from "../../types.js";
import { atsAccountFor, atsPortalForUrl, profileReuseNotice } from "../ats.js";

const ACCOUNTS: AccountConfig[] = [
  { id: "gh", platform: "mygreenhouse", signIn: { method: "email-code" } },
  { id: "wd-harbor", platform: "workday", tenants: ["harborlabs.wd5.myworkdayjobs.com"] },
];

describe("atsPortalForUrl", () => {
  it("knows Greenhouse boards, employer pages with gh_jid and Workday tenants", () => {
    expect(atsPortalForUrl("https://job-boards.greenhouse.io/acme/jobs/1")).toEqual({ platform: "mygreenhouse", label: "MyGreenhouse" });
    expect(atsPortalForUrl("https://boards.eu.greenhouse.io/acme/jobs/1")?.platform).toBe("mygreenhouse");
    expect(atsPortalForUrl("https://acme.example/careers?gh_jid=9")?.platform).toBe("mygreenhouse");
    expect(atsPortalForUrl("https://HarborLabs.wd5.myworkdayjobs.com/External/job/X_R1")).toEqual({
      platform: "workday", label: "Workday", tenant: "harborlabs.wd5.myworkdayjobs.com",
    });
    expect(atsPortalForUrl("https://jobs.lever.co/acme/1")).toBeUndefined();
    expect(atsPortalForUrl("https://greenhouse.io.evil.example/jobs/1")).toBeUndefined();
    expect(atsPortalForUrl("not a url")).toBeUndefined();
  });
});

describe("atsAccountFor", () => {
  it("matches MyGreenhouse by platform and Workday only by a listed tenant", () => {
    expect(atsAccountFor({ platform: "mygreenhouse", label: "MyGreenhouse" }, ACCOUNTS)?.id).toBe("gh");
    expect(atsAccountFor({ platform: "workday", label: "Workday", tenant: "harborlabs.wd5.myworkdayjobs.com" }, ACCOUNTS)?.id).toBe("wd-harbor");
    expect(atsAccountFor({ platform: "workday", label: "Workday", tenant: "other.wd1.myworkdayjobs.com" }, ACCOUNTS)).toBeUndefined();
    expect(atsAccountFor({ platform: "mygreenhouse", label: "MyGreenhouse" }, undefined)).toBeUndefined();
  });
});

describe("profileReuseNotice", () => {
  const reuse = { portal: "mygreenhouse", detail: '"Autofill with MyGreenhouse"' };

  it("names the account that covers the portal, by id only", () => {
    expect(profileReuseNotice(reuse, "https://job-boards.greenhouse.io/acme/jobs/1", ACCOUNTS)).toBe(
      'MyGreenhouse offered to reuse a saved candidate profile if you sign in ("Autofill with MyGreenhouse"); account "gh" on your accounts list covers it, so signing in there next time saves retyping.',
    );
  });

  it("suggests adding an account when none is on the list", () => {
    expect(profileReuseNotice({ portal: "workday" }, "https://other.wd1.myworkdayjobs.com/x/job/Y_R2", ACCOUNTS)).toBe(
      "Workday (other.wd1.myworkdayjobs.com) offered to reuse a saved candidate profile if you sign in; no Workday (other.wd1.myworkdayjobs.com) account is on your accounts list. Add one if you have it.",
    );
  });
});

describe("AccountConfigSchema tenants", () => {
  it("accepts and lowercases Workday tenant hosts, and refuses anything else", () => {
    const parsed = AccountConfigSchema.parse({ id: "wd", platform: "workday", tenants: [" HarborLabs.WD5.myworkdayjobs.com "] });
    expect(parsed.tenants).toEqual(["harborlabs.wd5.myworkdayjobs.com"]);
    expect(AccountConfigSchema.safeParse({ id: "wd", platform: "workday", tenants: ["https://harborlabs.wd5.myworkdayjobs.com/"] }).success).toBe(false);
    expect(AccountConfigSchema.safeParse({ id: "wd", platform: "workday", tenants: ["harborlabs.example.com"] }).success).toBe(false);
  });

  it("accepts the emailed-code sign-in method with no place for a code", () => {
    expect(AccountConfigSchema.parse({ id: "gh", platform: "mygreenhouse", signIn: { method: "email-code" } }).signIn?.method).toBe("email-code");
    expect(AccountConfigSchema.safeParse({ id: "gh", platform: "mygreenhouse", signIn: { method: "email-code", code: "123456" } }).success).toBe(false);
  });
});
