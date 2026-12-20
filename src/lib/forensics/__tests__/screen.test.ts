import { expect, it } from "vitest";
import { readDailyBrief } from "../../daily/index.js";
import { useTempDb, at } from "../../store/__tests__/apply-store-helpers.js";
import { ensureGig } from "../../store/gigs.js";
import { recordInboxMessages } from "../../store/inbox-followups.js";
import { recordApplication, listStageHistory } from "../../store/applications.js";
import { recordApplicationStage } from "../../store/application-stage-record.js";
import { recordInteraction, upsertPerson } from "../../store/people.js";
import { postingHold, blockedReply } from "../screen.js";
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
