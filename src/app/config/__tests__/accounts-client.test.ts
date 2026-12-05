// What /config/accounts shows (PANT-1941): accounts with health, platform
// pages, the "create an account entry" offer, and the form round trip.
// Every account here is invented.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { getPlatform, listPlatforms } from "@/lib/accounts/platforms";
import type { AccountConfig } from "@/lib/types";
import { AccountOffersBanner, AccountsClient, fromDraft, publicProfileUrl } from "../accounts-client";
import { CONFIG_SECTIONS } from "../config-sections";
import type { ConfigPageData } from "../config-data";

const account: AccountConfig = {
  id: "li-test-person",
  platform: "linkedin",
  handle: "test-person-invented",
  programs: [{ name: "Example talent network", joined: "2026-03" }],
  signIn: { method: "google", note: "invented workspace account", credentialRef: "env:INVENTED_REF" },
};

const offer = {
  platform: "wellfound",
  label: "Wellfound",
  sourceIds: ["wellfound"],
  trackerIds: ["wellfound"],
  suggested: { id: "wellfound", platform: "wellfound", label: "Wellfound" },
};

describe("AccountsClient", () => {
  it("shows each account with its health, programs, sign-in reference and platform pages", () => {
    const html = renderToStaticMarkup(createElement(AccountsClient, { setup: {
      accounts: [account],
      invalid: [{ index: 1, error: "platform: Too small" }],
      health: [{ accountId: "li-test-person", overall: "attention", signals: [
        { kind: "session", subject: "linkedin", status: "attention", at: null, detail: "Needs sign-in: no saved session." },
        { kind: "profile-snapshot", status: "never", at: null, detail: "No profile snapshot yet." },
      ] }],
      offers: [offer],
      platforms: listPlatforms(),
    } }));
    expect(html).toContain("li-test-person");
    expect(html).toContain("Needs attention");
    expect(html).toContain("Needs sign-in: no saved session.");
    expect(html).toContain("Example talent network");
    expect(html).toContain("joined 2026-03");
    expect(html).toContain("env:INVENTED_REF");
    expect(html).toContain("https://www.linkedin.com/in/test-person-invented");
    expect(html).toContain("https://www.linkedin.com/notifications/");
    expect(html).toContain("https://www.linkedin.com/jobs-tracker/");
    expect(html).toContain("(address not verified)");
    expect(html).toContain("No account entry for <strong>Wellfound</strong>");
    expect(html).toContain("Entry 2 in config.json is not valid");
  });
});

describe("AccountOffersBanner", () => {
  it("renders nothing without offers, and one Create button per offer", () => {
    expect(renderToStaticMarkup(createElement(AccountOffersBanner, { offers: [] }))).toBe("");
    const html = renderToStaticMarkup(createElement(AccountOffersBanner, { offers: [offer] }));
    expect(html.match(/Create account entry/g)).toHaveLength(1);
    expect(html).toContain("source wellfound, tracker wellfound");
  });
});

describe("fromDraft / publicProfileUrl", () => {
  it("drops empty fields and splits linked ids", () => {
    expect(fromDraft({
      id: " fj-test ", platform: "fractionaljobs", label: "", handle: "", profileUrl: "", editUrl: "",
      programs: [{ name: "Invented program", joined: "", notes: "" }, { name: " ", joined: "2026-01", notes: "" }],
      sourceIds: "fractionaljobs, custom-board ", trackerIds: "", tenants: "", signInMethod: "email-link", signInNote: "", credentialRef: "", notes: "",
    })).toEqual({
      id: "fj-test", platform: "fractionaljobs", programs: [{ name: "Invented program" }],
      sourceIds: ["fractionaljobs", "custom-board"], signIn: { method: "email-link" },
    });
  });

  it("prefers the stored profile address, else fills the platform pattern", () => {
    expect(publicProfileUrl(account, getPlatform("linkedin"))).toBe("https://www.linkedin.com/in/test-person-invented");
    expect(publicProfileUrl({ ...account, profileUrl: "https://example.test/p" }, getPlatform("linkedin"))).toBe("https://example.test/p");
    expect(publicProfileUrl({ id: "x", platform: "builtin", handle: "h" }, getPlatform("builtin"))).toBeUndefined();
  });
});

describe("accounts dashboard card", () => {
  const data = (accounts: AccountConfig[], offers: typeof offer[]) => ({ initial: { accounts }, accountOffers: offers }) as unknown as ConfigPageData;
  const card = CONFIG_SECTIONS.find((s) => s.id === "accounts")!;

  it("counts accounts and programs and names platforms without an entry", () => {
    expect(card.details(data([account], [offer]))).toEqual([
      { label: "Accounts", value: "1" },
      { label: "Programs joined", value: "1" },
      { label: "No account entry", value: "Wellfound" },
    ]);
    expect(card.status(data([account], [offer]))).toBe("warn");
    expect(card.status(data([account], []))).toBe("ok");
    expect(card.status(data([], []))).toBe("neutral");
    expect(card.details(data([], []))).toEqual([{ label: "Accounts", value: "None recorded yet" }]);
  });
});
