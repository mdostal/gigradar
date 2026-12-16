// A rescan that lists a gig without its description keeps the one already read (PANT-2813).
import { expect, it } from "vitest";
import { getGig, recordScan } from "../index.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("gig-description");
const card = { sourceId: "linkedin-feed", externalId: "101", title: "Staff Engineer", url: "https://www.linkedin.com/jobs/view/101/" };
const scan = (gig: typeof card & { description?: string }) => recordScan([{ sourceId: "linkedin-feed", isFullScan: false, gigs: [gig] }], { db: temp.db() });

it("keeps a stored description when a later scan has none, and takes a new one", () => {
  scan({ ...card, description: "Run Kafka for the robot fleet." });
  scan(card);
  scan({ ...card, description: "   " });
  expect(getGig("linkedin-feed:101", { db: temp.db() })?.description).toBe("Run Kafka for the robot fleet.");
  scan({ ...card, description: "Run Kafka and Pulsar for the robot fleet." });
  expect(getGig("linkedin-feed:101", { db: temp.db() })?.description).toBe("Run Kafka and Pulsar for the robot fleet.");
});
