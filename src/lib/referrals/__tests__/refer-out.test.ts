// Refer out (#659). Every person, company, gig and figure here is invented.
import { describe, expect, it } from "vitest";

import { combineFiveParts, FEW_KNOWN_CAP, unknownPart, UNKNOWN_PART_DEDUCTION, type ScoreParts } from "../../matching/five-part.js";
import { recordApplication, recordScan, setOutcome, setStatus } from "../../store/index.js";
import {
  getIntro,
  listIntros,
  listReferralPeople,
  recordInquirySent,
  recordRoleConsent,
  removeReferralPerson,
  saveReferralPerson,
  setEmployerReferralPolicy,
  updateIntroOutcome,
  withdrawRoleConsent,
} from "../../store/referrals.js";
import { at, useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import type { Gig } from "../../types.js";
import {
  approveInquiry,
  draftEmployerInquiry,
  draftReferralInquiry,
  introductionPacket,
  listReferOut,
  markGigReferOut,
  postingRefusesAgencies,
  recordIntroduction,
  recordReferralReply,
  scorePersonForGig,
  shareBlockers,
  sharedReferOutList,
  suggestReferOut,
  type ReferralPersonInput,
} from "../index.js";

const LONG = "You will lead the data platform team, own the roadmap and hire engineers. ".repeat(20);

function gig(externalId: string, over: Partial<Gig> = {}): Gig {
  return {
    sourceId: "board",
    externalId,
    title: "Fractional Head of Data",
    company: "Example Widgets",
    url: `https://jobs.example.test/${externalId}`,
    rate: { min: 150, max: 180, unit: "hour" },
    employmentType: "fractional",
    remote: true,
    description: `${LONG} Python and dbt experience required.`,
    ...over,
  };
}

const ALEX: ReferralPersonInput = {
  name: "Alex Sample",
  skills: ["Python", "dbt", "Snowflake"],
  workTypes: ["fractional", "contract"],
  rate: { min: 140, max: 170, unit: "hour" },
  consent: { at: "2026-12-01", how: "said yes by email" },
};

const BLAKE: ReferralPersonInput = {
  name: "Blake Placeholder",
  skills: ["Kotlin"],
  workTypes: ["full-time"],
  locations: ["Germany"],
  consent: { at: "2026-12-02", how: "said yes on a call" },
};

const part = (score: number | null): ScoreParts[keyof ScoreParts] =>
  score === null ? unknownPart("unknown", "test") : { score, reason: "test", from: "test" };

describe("combineFiveParts", () => {
  it("leaves unknown parts out, scales the rest to 100 and deducts per unknown part", () => {
    const all = combineFiveParts({ compensation: part(8), job: part(8), workType: part(8), company: part(8), match: part(8) });
    expect(all).toMatchObject({ total: 80, unknown: [], capped: false });
    const noPay = combineFiveParts({ compensation: part(null), job: part(8), workType: part(8), company: part(8), match: part(8) });
    expect(noPay.total).toBe(80 - UNKNOWN_PART_DEDUCTION);
    expect(noPay.unknown).toEqual(["compensation"]);
  });

  it("caps a score with fewer than three known parts without rejecting it", () => {
    const few = combineFiveParts({ compensation: part(null), job: part(null), workType: part(10), company: part(null), match: part(10) });
    expect(few).toMatchObject({ total: FEW_KNOWN_CAP, capped: true });
    expect(few.total).toBeGreaterThan(0);
  });

  it("ranks a strong role with no pay above the same role at a known low rate", () => {
    const base = { job: part(9), workType: part(9), company: part(9), match: part(9) };
    expect(combineFiveParts({ ...base, compensation: part(null) }).total).toBeGreaterThan(combineFiveParts({ ...base, compensation: part(1) }).total);
  });
});

describe("scorePersonForGig", () => {
  it("scores all five parts from the person's side with reasons", () => {
    const fit = scorePersonForGig(gig("g1"), ALEX);
    expect(fit.excluded).toBe(false);
    if (fit.excluded) return;
    expect(fit.score.parts.compensation.score).toBe(10);
    expect(fit.score.parts.workType.score).toBe(10);
    expect(fit.score.parts.match.reason).toBe("mentions Python, dbt");
    expect(fit.score.unknown).toEqual(["company"]);
    expect(fit.reasons).toHaveLength(5);
  });

  it("keeps hard limits apart from the score", () => {
    expect(scorePersonForGig(gig("g1", { location: "Lisbon, Portugal" }), BLAKE)).toEqual({
      excluded: true,
      reason: 'location: "Lisbon, Portugal" is outside Germany',
    });
    expect(scorePersonForGig(gig("g1", { remote: false }), { ...ALEX, remoteOnly: true })).toMatchObject({ excluded: true });
  });

  it("marks pay, description and type unknown when the posting leaves them out", () => {
    const fit = scorePersonForGig(gig("g1", { rate: undefined, description: undefined, employmentType: undefined }), ALEX);
    if (fit.excluded) throw new Error("excluded");
    expect(fit.score.unknown).toEqual(["compensation", "job", "workType", "company", "match"]);
    expect(fit.score.total).toBe(0);
  });

  it("scores pay below the person's range low", () => {
    const fit = scorePersonForGig(gig("g1", { rate: { max: 90, unit: "hour" } }), ALEX);
    if (fit.excluded) throw new Error("excluded");
    expect(fit.score.parts.compensation.score).toBeLessThan(3);
  });
});

describe("postingRefusesAgencies", () => {
  it.each([
    "No agencies please.",
    "Recruiters need not apply.",
    "We do not accept unsolicited resumes from third-party agencies.",
    "Please do not contact us if you are a recruitment agency.",
    "Principals only.",
    "No third parties.",
    "We do not work with recruiters.",
    "Recruiters, please do not contact us.",
    "We are not working with agencies at this time.",
    "Recruitment agencies: please don't send CVs.",
    "No C2C.",
    "No third-party vendors.",
  ])("finds %s", (text) => {
    expect(postingRefusesAgencies(`We are hiring. ${text} Thanks.`)).toBe(text);
  });

  it("does not flag a posting that only mentions agencies", () => {
    expect(postingRefusesAgencies("You will work with our agency partners on campaigns.")).toBeNull();
    expect(postingRefusesAgencies("No agency experience required.")).toBeNull();
    expect(postingRefusesAgencies("No recruiting experience needed.")).toBeNull();
    expect(postingRefusesAgencies("No third-party cookies are used by our product.")).toBeNull();
    expect(postingRefusesAgencies(undefined)).toBeNull();
  });
});

describe("shareBlockers and the employer note", () => {
  it("needs the person's yes to the role and the employer's terms", () => {
    expect(shareBlockers({ roleConsentAt: null, termsAgreedAt: null, employerRefuses: false })).toHaveLength(2);
    expect(shareBlockers({ roleConsentAt: "2026-12-03", termsAgreedAt: "2026-12-04", employerRefuses: false })).toEqual([]);
    expect(shareBlockers({ roleConsentAt: "2026-12-03", termsAgreedAt: "2026-12-04", employerRefuses: true })).toHaveLength(1);
  });

  it("drafts a note asking about terms that names nobody", () => {
    const note = draftEmployerInquiry(gig("g1"), "Sam Owner");
    expect(note).toContain("on what terms");
    expect(note).toContain("Example Widgets hiring team");
    expect(note).not.toContain(ALEX.name);
    expect(note.endsWith("Sam Owner")).toBe(true);
  });
});

describe("refer out, store and flow", () => {
  const temp = useTempDb("referrals");

  function seed(...gigs: Gig[]) {
    recordScan([{ sourceId: "board", gigs }], { db: temp.db(), now: at(0) });
  }

  it("refuses a person without a recorded yes to being matched, and removing one deletes their introductions", () => {
    const db = temp.db();
    expect(() => saveReferralPerson({ ...ALEX, consent: { at: "2026-12-01", how: " " } }, { db })).toThrow(/consent.how/);
    seed(gig("g1"));
    const alex = saveReferralPerson(ALEX, { db });
    recordRoleConsent("board:g1", alex.id, { at: "2026-12-05", how: "replied yes" }, { db });
    expect(listIntros({ personId: alex.id }, { db })).toHaveLength(1);
    expect(removeReferralPerson(alex.id, { db })).toBe(true);
    expect(listReferralPeople({ db })).toEqual([]);
    expect(listIntros({ personId: alex.id }, { db })).toEqual([]);
  });

  it("lists the best matching people per gig and keeps the owner's applications out", () => {
    const db = temp.db();
    seed(gig("g1"), gig("g2", { title: "Interim Data Lead" }));
    const alex = saveReferralPerson(ALEX, { db });
    saveReferralPerson(BLAKE, { db });
    markGigReferOut("board:g1", { reason: "passed" }, { db });

    recordApplication({ gigKey: "board:g2", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(5) }, { db });
    expect(() => markGigReferOut("board:g2", { reason: "manual" }, { db })).toThrow(/you applied/);
    markGigReferOut("board:g2", { reason: "manual", allowApplied: true }, { db });

    const list = listReferOut({ db });
    expect(list.gigs.map((g) => g.gigKey)).toEqual(["board:g1"]);
    expect(list.hiddenApplied).toBe(1);
    const [entry] = list.gigs;
    expect(entry!.matches[0]).toMatchObject({ personId: alex.id, name: "Alex Sample" });
    expect(entry!.matches[0]!.shareBlockers).toHaveLength(2);
    expect(entry!.matches.map((m) => m.name)).toEqual(["Alex Sample", "Blake Placeholder"]);

    expect(listReferOut({ db, includeApplied: true }).gigs.map((g) => g.gigKey).sort()).toEqual(["board:g1", "board:g2"]);
    const shared = sharedReferOutList({ db });
    expect(shared).toEqual([
      { title: "Fractional Head of Data", company: "Example Widgets", url: "https://jobs.example.test/g1", matchingPeople: 2, bestScore: entry!.matches[0]!.total },
    ]);
    expect(JSON.stringify(shared)).not.toMatch(/Alex|Blake/);
  });

  it("treats a gig closed after the owner applied as applied, even with no application row", () => {
    const db = temp.db();
    seed(gig("g1"));
    markGigReferOut("board:g1", { reason: "passed" }, { db });
    setStatus("board:g1", "archived", { db });
    setOutcome("board:g1", "withdrawn", null, { db });
    expect(listReferOut({ db }).hiddenApplied).toBe(1);
    expect(sharedReferOutList({ db })).toEqual([]);
  });

  it("marks and skips employers that refuse agency or third-party submissions", () => {
    const db = temp.db();
    seed(gig("g1", { description: `${LONG} No agencies.` }), gig("g2", { company: "Other Co" }), gig("g3", { company: "Other Co" }));
    expect(() => markGigReferOut("board:g1", { reason: "passed" }, { db })).toThrow(/refuses agency submissions/);
    // The owner learns the employer does take introductions after all.
    setEmployerReferralPolicy("Example Widgets", { stance: "accepts", terms: "15% of first-year pay" }, { db });
    markGigReferOut("board:g1", { reason: "passed" }, { db });

    markGigReferOut("board:g2", { reason: "passed" }, { db });
    markGigReferOut("board:g3", { reason: "passed" }, { db });
    draftReferralInquiry("board:g2", {}, { db });
    approveInquiry("board:g2", { db });
    recordInquirySent("board:g2", { db });
    recordReferralReply("board:g2", { answer: "refuses" }, { db });

    const list = listReferOut({ db });
    expect(list.gigs.map((g) => g.gigKey)).toEqual(["board:g1"]);
    expect(list.skipped.map((s) => s.gigKey).sort()).toEqual(["board:g2", "board:g3"]);
    expect(() => draftReferralInquiry("board:g3", {}, { db })).toThrow(/refuses/);
  });

  it("sends nothing unapproved and shares no one before both yeses, then tracks the outcome and fee", () => {
    const db = temp.db();
    seed(gig("g1"));
    const alex = saveReferralPerson({ ...ALEX, resumeText: "Ten years of invented data work." }, { db });
    markGigReferOut("board:g1", { reason: "match-gap" }, { db });

    const draft = draftReferralInquiry("board:g1", { signature: "Sam Owner" }, { db });
    expect(draft.status).toBe("draft");
    expect(draft.draft).not.toContain("Alex");
    expect(() => recordInquirySent("board:g1", { db })).toThrow(/not approved/);
    expect(() => introductionPacket("board:g1", alex.id, { db })).toThrow(/not said yes.*not agreed to terms/);

    approveInquiry("board:g1", { db });
    // Editing an approved note makes it a draft again.
    expect(draftReferralInquiry("board:g1", { text: "Hello, do you take introductions?" }, { db }).status).toBe("draft");
    approveInquiry("board:g1", { db });
    recordInquirySent("board:g1", { db, sentAt: "2026-12-06" });
    expect(() => draftReferralInquiry("board:g1", {}, { db })).toThrow(/already sent/);

    recordReferralReply("board:g1", { answer: "accepts", terms: "15% of first-year pay", agreed: true }, { db });
    // Terms alone are not enough: the person has not said yes to this role.
    expect(() => recordIntroduction("board:g1", alex.id, "2026-12-08", { db })).toThrow(/not said yes to this role/);
    expect(() => updateIntroOutcome("board:g1", alex.id, { outcome: "hired" }, { db })).toThrow(/was not introduced/);

    recordRoleConsent("board:g1", alex.id, { at: "2026-12-07", how: "replied yes" }, { db });
    expect(introductionPacket("board:g1", alex.id, { db })).toEqual({
      name: "Alex Sample",
      skills: ALEX.skills,
      workTypes: ALEX.workTypes,
      resumeText: "Ten years of invented data work.",
    });
    recordIntroduction("board:g1", alex.id, "2026-12-08", { db });
    updateIntroOutcome("board:g1", alex.id, { outcome: "hired", feeAmount: 9000, feeCurrency: "USD", feeStatus: "agreed" }, { db });
    expect(getIntro("board:g1", alex.id, { db })).toMatchObject({
      introducedAt: "2026-12-08",
      outcome: "hired",
      feeAmount: 9000,
      feeCurrency: "USD",
      feeStatus: "agreed",
    });
    const entry = listReferOut({ db }).gigs[0]!;
    expect(entry.inquiry).toMatchObject({ status: "sent", reply: "accepts", terms: "15% of first-year pay" });
    expect(entry.matches[0]).toMatchObject({ introducedAt: "2026-12-08", outcome: "hired", shareBlockers: [] });
  });

  it("blocks sharing again when consent is withdrawn, the terms change, or the employer refuses later", () => {
    const db = temp.db();
    seed(gig("g1"), gig("g2", { company: undefined }));
    const alex = saveReferralPerson(ALEX, { db });
    for (const key of ["board:g1", "board:g2"]) {
      markGigReferOut(key, { reason: "passed" }, { db });
      draftReferralInquiry(key, {}, { db });
      approveInquiry(key, { db });
      recordInquirySent(key, { db });
    }
    recordReferralReply("board:g1", { answer: "accepts", terms: "15% of first-year pay", agreed: true }, { db });
    recordRoleConsent("board:g1", alex.id, { at: "2026-12-07", how: "replied yes" }, { db });
    expect(introductionPacket("board:g1", alex.id, { db }).name).toBe("Alex Sample");

    withdrawRoleConsent("board:g1", alex.id, { db });
    expect(() => introductionPacket("board:g1", alex.id, { db })).toThrow(/not said yes to this role/);
    recordRoleConsent("board:g1", alex.id, { at: "2026-12-08", how: "replied yes again" }, { db });

    // New terms void the earlier agreement until they are agreed too.
    recordReferralReply("board:g1", { answer: "accepts", terms: "25% of first-year pay" }, { db });
    expect(() => introductionPacket("board:g1", alex.id, { db })).toThrow(/not agreed to terms/);
    recordReferralReply("board:g1", { answer: "accepts", agreed: true }, { db });
    expect(introductionPacket("board:g1", alex.id, { db }).name).toBe("Alex Sample");

    setEmployerReferralPolicy("Example Widgets", { stance: "refuses", evidence: "said so on a call" }, { db });
    expect(() => introductionPacket("board:g1", alex.id, { db })).toThrow(/refuses/);
    // Setting the stance again without terms keeps the stored evidence.
    expect(setEmployerReferralPolicy("Example Widgets", { stance: "refuses" }, { db }).evidence).toBe("said so on a call");

    // A gig with no company name: the refusal still skips it.
    recordReferralReply("board:g2", { answer: "refuses" }, { db });
    expect(listReferOut({ db }).skipped.map((s) => s.gigKey)).toContain("board:g2");
    expect(() => markGigReferOut("board:g2", { reason: "passed" }, { db })).toThrow(/declined/);
  });

  it("suggests gigs the owner passed on that are not applied to or refused", () => {
    const db = temp.db();
    seed(gig("g1"), gig("g2"), gig("g3", { description: "No recruiters." }), gig("g4"));
    for (const key of ["board:g1", "board:g2", "board:g3"]) setStatus(key, "ignored", { db });
    markGigReferOut("board:g2", { reason: "passed" }, { db });
    expect(suggestReferOut({ db }).map((g) => g.gigKey)).toEqual(["board:g1"]);
  });
});
