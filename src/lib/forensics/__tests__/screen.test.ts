import { expect, it } from "vitest";
import { readDailyBrief } from "../../daily/index.js";
import { useTempDb, at } from "../../store/__tests__/apply-store-helpers.js";
import { ensureGig } from "../../store/gigs.js";
import { recordInboxMessages } from "../../store/inbox-followups.js";
import { recordApplication, listStageHistory } from "../../store/applications.js";
import { recordApplicationStage } from "../../store/application-stage-record.js";
import { recordInteraction, upsertPerson } from "../../store/people.js";
import { postingHold, blockedReply, knownScam } from "../screen.js";
import { recruiterScreen, recentMailLabels } from "../recruiter.js";

const temp = useTempDb("scam");
const gig = { sourceId:"board", externalId:"42", title:"Director of Engineering", company:"North Search", url:"https://example.test/42",
  description:"Lead a team of 12 engineers", rate:{ max:150, unit:"hour" as const } };

it("allows a scoped agency role until an owner marks its recruiter", () => {
  const db = temp.db();
  expect(postingHold(gig, {}, {db})).toBeUndefined();
  expect(postingHold({...gig,raw:{posterAgeDays:2}}, {scamScreen:{parkAt:3}}, {db})).toContain("youngPoster");
  const person = upsertPerson({name:"Robin", company:{name:gig.company}, handles:[{channel:"email",handle:"r@test.example"}]}, {db});
  recordInteraction({personId:person.id,kind:"fact",summary:"scam",source:"owner"}, {db});
  expect(postingHold({...gig,company:"North Search LLC"}, {}, {db})).toContain("people memory");
  expect(blockedReply({db},"Robin <r@test.example>")).toBe(true);
  expect(readDailyBrief({groups:[{id:"jobs"}]},"jobs",{db})?.doNotContact).toContain("Robin at North Search");
});

it("labels recruiter mail and remembers normalized scam templates across senders", () => {
  const db = temp.db();
  const body = "Executive search opportunity. Please send your resume and rate. Regards, Taylor Gray";
  recordInboxMessages("owner@test.example", [{id:"m",threadId:"t",sender:"Jo Smith <jo@gmail.com>",body,subject:"Role",receivedAt:Date.now()}], {db});
  expect(recentMailLabels(1,false,{db})).toMatchObject([{label:"likely-scam"}]);
  const screen = recruiterScreen({db});
  expect(screen("other@test.example",body,"Client")).toBe("likely-scam");
  expect(screen("jo@gmail.com","Hello")).toBe("unverified-agency");
  expect(screen("jo@search.example","Hiring for WidgetCo. Lead a team of ten.")).toBe("real");
});

it("records scam evidence even when withdrawal was already imported", () => {
  const db = temp.db();
  const {key} = ensureGig(gig,{db});
  recordApplication({gigKey:key,channel:"manual",resumeUsed:null,answersUsed:null,confirmation:null,submittedAt:at(0)}, {db});
  recordApplicationStage(key,"withdrawn",at(1),undefined,{db});
  const opts = {db,scam:{reason:"Requested bank details",exposed:["phone"]}};
  expect(recordApplicationStage(key,"withdrawn",at(2),undefined,opts).changed).toBe(true);
  expect(recordApplicationStage(key,"withdrawn",at(2),undefined,opts).changed).toBe(false);
  expect(listStageHistory({gigKey:key},{db})).toContainEqual(expect.objectContaining({event:"withdrawn as scam",evidence:expect.stringContaining("phone")}));
});

const mark = (handle: string, name = "Robin", company?: { name: string; domain?: string }) => {
  const person = upsertPerson({ name, company, handles: [{ channel: "x", handle }] }, { db: temp.db() });
  recordInteraction({ personId: person.id, kind: "fact", summary: "scam", source: "owner" }, { db: temp.db() });
};
const known = (sender: string, company?: string) => knownScam({ db: temp.db() }, company, sender);

it("knows a marked address with a +tag, and Gmail's other spellings of it", () => {
  mark("robin@test.example");
  mark("jo.smith+jobs@gmail.com", "Jo");
  for (const address of ["robin+role@test.example", "Robin+a+b@Test.example", "R <robin+x@test.example>", "josmith@gmail.com", "j.o.smith+other@googlemail.com"]) expect(known(address), address).toBe(true);
  for (const address of ["robi.n@test.example", "robinx@test.example", "robin@other.example", "jo@gmail.com", "+robin@test.example"]) expect(known(address), address).toBe(false);
});

it("doesn't mark everybody behind a relay that gives each person a +tag", () => {
  mark("reply+abc@relay.example");
  expect(known("reply+abc@relay.example")).toBe(true);
  expect(known("reply+def@relay.example")).toBe(false);
  expect(known("reply@relay.example")).toBe(false);
});

it("knows a marked address in a sender with several, but not in the name of somebody else", () => {
  mark("robin@test.example");
  for (const sender of ["Kim <kim@example.com> <robin@test.example>", "robin@test.example, kim@example.com", "Kim <kim@example.com>; Robin <robin@test.example>", "<kim@example.com, robin@test.example>"]) expect(known(sender), sender).toBe(true);
  expect(known('"robin@test.example" <kim@example.com>')).toBe(false);
});

it("knows a marked profile or company in decomposed or look-alike letters, and leaves other names alone", () => {
  mark("https://www.linkedin.com/in/jos\u00e9-example", "Jos\u00e9", { name: "Example Bistro", domain: "m\u00fcnchen.example" });
  for (const profile of ["https://www.linkedin.com/in/jose\u0301-example", "linkedin.com/in/jose%CC%81-example", "linkedin.com/in/jos\u00e9-ex\u0430mple"]) expect(known(profile), profile).toBe(true);
  for (const company of ["Ex\u0430mple Bistro", "Example B\u0456str\u043e", "Exam\u200bple Bistro", "\uff25xample Bistro", "\u0395xample Bistro GmbH"]) expect(known("", company), company).toBe(true);
  expect(known("kim@xn--mnchen-3ya.example")).toBe(true);
  // Another person, another company, and a word that is wholly Cyrillic.
  for (const profile of ["linkedin.com/in/jose-example", "linkedin.com/in/jos\u00e9-example-2"]) expect(known(profile), profile).toBe(false);
  for (const company of ["Example Bistros", "Exarnple Bistro", "\u0420\u043e\u0441\u0430"]) expect(known("", company), company).toBe(false);
  mark("poca@test.example", "P", { name: "Poca" });
  expect(known("", "\u0420\u043e\u0441\u0430")).toBe(false);
});
