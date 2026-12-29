import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { IncidentChart } from "../incident-chart";

it("shows aggregate bars without private incident details", () => {
  expect(renderToStaticMarkup(<IncidentChart rows={[]} />)).toBe("");
  const html = renderToStaticMarkup(<IncidentChart rows={[{
    id: "private-id", type: "phishing", channel: "board", verdict: "scam",
    occurredAt: "2026-03-02T01:00:00+02:00", exposed: ["phone"], asks: [],
    lure: "private-lure", redFlags: [], actions: [], claimedPerson: "private-person",
  }]} />);
  for (const label of ["phishing", "board", "2026-02-23", "phone", "resume"]) {
    expect(html).toContain(label);
  }
  expect(html).toContain("width:100%");
  expect(html).not.toContain("private-");
});
