import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";

import { useIsolatedGigradarHome, validConfigDoc } from "../../mcp/__tests__/mcp-test-helpers.js";
import { latestProfileViews } from "../store/profile-snapshots.js";
import { importProfileSnapshot, ProfileLayoutChangedError } from "./import-profile.js";
import { getPlatform } from "./platforms.js";
import { PROFILE_LAYOUT_CHECKED_AT } from "./profile-extractors.js";

useIsolatedGigradarHome();

const REALISTIC_FIXTURES: Record<string, { url: string; html: string; expected: Record<string, unknown> }> = {
  linkedin: {
    url: "https://www.linkedin.com/in/rowan-vance-example",
    html: `
      <main>
        <section>
          <h1>Rowan Vance</h1>
          <div>Fractional CTO &amp; Platform Architect</div>
          <span aria-label="Location">Austin, Texas, United States</span>
          <div aria-label="Open to work: Fractional CTO roles">Open to work: Fractional CTO roles</div>
        </section>
        <section>
          <div id="about"></div>
          <h2>About</h2>
          <div><p>Helps Series A/B teams scale engineering orgs and cloud platforms.</p></div>
        </section>
        <section>
          <div id="experience"></div>
          <h2>Experience</h2>
          <ul>
            <li>
              <h3>Fractional CTO</h3>
              <span>Northstar Logistics · Contract</span>
              <span>Jan 2023 - Present · 2 yrs</span>
            </li>
            <li>
              <h3>VP of Engineering</h3>
              <span>Harborline Health · Full-time</span>
              <span>Mar 2019 - Dec 2022 · 3 yrs 10 mos</span>
            </li>
          </ul>
        </section>
        <section>
          <div id="skills"></div>
          <h2>Skills</h2>
          <ul>
            <li>TypeScript</li>
            <li>Distributed Systems</li>
          </ul>
        </section>
      </main>
    `,
    expected: {
      headline: "Fractional CTO & Platform Architect",
      location: "Austin, Texas, United States",
      availability: "Open to work: Fractional CTO roles",
      summary: "Helps Series A/B teams scale engineering orgs and cloud platforms.",
      skills: ["TypeScript", "Distributed Systems"],
      employment: [
        { employer: "Northstar Logistics", title: "Fractional CTO", start: "2023-01", end: null },
        { employer: "Harborline Health", title: "VP of Engineering", start: "2019-03", end: "2022-12" },
      ],
    },
  },
  wellfound: {
    url: "https://wellfound.com/profile/edit",
    html: `
      <main>
        <form>
          <label for="wf-headline">Headline</label>
          <input id="wf-headline" name="headline" value="Principal Infrastructure Engineer" />
          <label for="wf-location">Where are you based?</label>
          <input id="wf-location" value="Denver, CO" />
          <label for="wf-bio">Bio</label>
          <textarea id="wf-bio">Builds resilient data pipelines and developer platforms.</textarea>
          <label for="wf-salary">Desired salary</label>
          <input id="wf-salary" value="$220,000 / yr" />
          <label for="wf-status">Job search status</label>
          <select id="wf-status">
            <option value="ready" selected>Ready to interview</option>
          </select>
        </form>
        <section>
          <h2>Work Experience</h2>
          <ul>
            <li>
              <h3>Staff Platform Engineer</h3>
              <p>Redwood Analytics</p>
              <time>Feb 2021 - Present</time>
            </li>
            <li>
              <h3>Senior Software Engineer</h3>
              <p>Cascade Commerce</p>
              <time>2018 - 2021</time>
            </li>
          </ul>
        </section>
        <section>
          <h2>Skills</h2>
          <ul>
            <li>Kubernetes</li>
            <li>Go</li>
          </ul>
        </section>
      </main>
    `,
    expected: {
      headline: "Principal Infrastructure Engineer",
      location: "Denver, CO",
      summary: "Builds resilient data pipelines and developer platforms.",
      rate: "$220,000 / yr",
      availability: "Ready to interview",
      skills: ["Kubernetes", "Go"],
      employment: [
        { employer: "Redwood Analytics", title: "Staff Platform Engineer", start: "2021-02", end: null },
        { employer: "Cascade Commerce", title: "Senior Software Engineer", start: "2018", end: "2021" },
      ],
    },
  },
  gofractional: {
    url: "https://app.gofractional.com/profile",
    html: `
      <main>
        <form>
          <label for="gf-title">Headline</label>
          <input id="gf-title" value="Fractional VP of Product" />
          <label for="gf-loc">Location</label>
          <input id="gf-loc" value="Chicago, IL" />
          <label for="gf-rate">Hourly rate</label>
          <input id="gf-rate" value="$250/hr" />
          <label for="gf-avail">Availability</label>
          <input id="gf-avail" value="20 hrs/week" />
          <label for="gf-about">About</label>
          <textarea id="gf-about">Product leader focused on B2B SaaS zero-to-one launches.</textarea>
        </form>
        <section>
          <h2>Experience</h2>
          <ul>
            <li>
              <h3>Fractional VP of Product</h3>
              <div>Meridian FinTech</div>
              <div>Apr 2022 - Present</div>
            </li>
            <li>
              <h3>Director of Product</h3>
              <div>SignalWave</div>
              <div>Jan 2018 - Mar 2022</div>
            </li>
          </ul>
        </section>
      </main>
    `,
    expected: {
      headline: "Fractional VP of Product",
      location: "Chicago, IL",
      rate: "$250/hr",
      availability: "20 hrs/week",
      summary: "Product leader focused on B2B SaaS zero-to-one launches.",
      employment: [
        { employer: "Meridian FinTech", title: "Fractional VP of Product", start: "2022-04", end: null },
        { employer: "SignalWave", title: "Director of Product", start: "2018-01", end: "2022-03" },
      ],
    },
  },
  ateam: {
    url: "https://platform.a.team/jordan-ellis-example",
    html: `
      <main>
        <section>
          <h1 data-testing-id="profile-full-name">Jordan Ellis</h1>
          <p>Fractional AI &amp; Systems Architect</p>
          <dl>
            <dt>Location</dt>
            <dd>Seattle, WA</dd>
          </dl>
          <div data-testing-id="profile-availability-hours-text">30 hrs/week</div>
        </section>
        <section>
          <h2>About</h2>
          <p data-testing-id="profile-about-you-text">Designs production LLM workflows and data platforms.</p>
        </section>
        <section>
          <h2>Skills</h2>
          <span data-testing-id="skill-tag">Python</span>
          <span data-testing-id="skill-tag">PostgreSQL</span>
        </section>
        <section>
          <h2>Projects</h2>
          <article data-testing-id="profile-project-card">
            <h3 data-testing-id="profile-project-card-title-text">Lead Systems Architect</h3>
            <div>Helios Robotics</div>
            <div>Jun 2023 - Present</div>
          </article>
          <article data-testing-id="profile-project-card">
            <h3 data-testing-id="profile-project-card-title-text">Principal Engineer</h3>
            <div>Cobalt Labs</div>
            <div>Sep 2020 - May 2023</div>
          </article>
        </section>
      </main>
    `,
    expected: {
      headline: "Fractional AI & Systems Architect",
      location: "Seattle, WA",
      availability: "30 hrs/week",
      summary: "Designs production LLM workflows and data platforms.",
      skills: ["Python", "PostgreSQL"],
      employment: [
        { employer: "Helios Robotics", title: "Lead Systems Architect", start: "2023-06", end: null },
        { employer: "Cobalt Labs", title: "Principal Engineer", start: "2020-09", end: "2023-05" },
      ],
    },
  },
  braintrust: {
    url: "https://app.usebraintrust.com/profile",
    html: `
      <main>
        <form>
          <label for="bt-headline">Headline</label>
          <input id="bt-headline" value="Senior Staff Full-Stack Engineer" />
          <label for="bt-location">Location</label>
          <input id="bt-location" value="Boston, MA" />
          <label for="bt-rate">Hourly rate</label>
          <input id="bt-rate" value="$195/hr" />
          <label for="bt-avail">Availability</label>
          <input id="bt-avail" value="Full-time (40 hrs/week)" />
        </form>
        <section>
          <h2>Work History</h2>
          <ul>
            <li>
              <h3>Staff Engineer</h3>
              <p>Beacon Cloud</p>
              <span>Aug 2021 - Present</span>
            </li>
            <li>
              <h3>Lead Engineer</h3>
              <p>Granite Health</p>
              <span>May 2017 - Jul 2021</span>
            </li>
          </ul>
        </section>
        <section>
          <h2>Skills</h2>
          <ul>
            <li>React</li>
            <li>Node.js</li>
          </ul>
        </section>
      </main>
    `,
    expected: {
      headline: "Senior Staff Full-Stack Engineer",
      location: "Boston, MA",
      rate: "$195/hr",
      availability: "Full-time (40 hrs/week)",
      skills: ["React", "Node.js"],
      employment: [
        { employer: "Beacon Cloud", title: "Staff Engineer", start: "2021-08", end: null },
        { employer: "Granite Health", title: "Lead Engineer", start: "2017-05", end: "2021-07" },
      ],
    },
  },
};

describe("profile browser extractors", () => {
  it.each(Object.entries(REALISTIC_FIXTURES))(
    "extracts headline, location, rate/availability and work history on %s with browser globals alone",
    (platform, { url, html, expected }) => {
      const location = { href: url };
      const { document } = parseHTML(html);
      const descriptor = getPlatform(platform);
      expect(descriptor?.profileExtractorScript).toBeDefined();
      const script = descriptor!.profileExtractorScript!;
      expect(script).not.toMatch(/__name|__vite/);
      const helperCalls = transformSync(script, { keepNames: true }).code.split("__name(").length - 1;
      expect(helperCalls).toBeLessThanOrEqual(1);
      const parsed = JSON.parse(runInNewContext(script, { document, location, URL }));
      expect(parsed.url).toBe(url);
      expect(parsed.views[0]).toMatchObject(expected);
    },
  );

  it("runs the builtin descriptor script with browser globals alone", () => {
    const location = { href: "https://builtin.com/my-profile" };
    const { document } = parseHTML('<input aria-label="Professional headline" value="Invented CTO">');
    const script = getPlatform("builtin")!.profileExtractorScript!;
    const json = runInNewContext(script, { document, location, URL });
    expect(JSON.parse(json)).toMatchObject({ url: location.href, views: [{ headline: "Invented CTO" }] });
  });
});

describe("multi-page profile merging and layout-changed rejection", () => {
  it("merges profile content from separate edit tabs and detail pages into one snapshot", async () => {
    const raw = validConfigDoc({
      accounts: [{ id: "gf-test", platform: "gofractional", profileUrl: "https://app.gofractional.com/profile" }],
    });
    const overviewHtml = `
      <main>
        <label for="h">Headline</label><input id="h" value="Fractional CTO" />
        <label for="l">Location</label><input id="l" value="Portland, OR" />
      </main>
    `;
    const experienceHtml = `
      <main>
        <section>
          <h2>Experience</h2>
          <ul>
            <li><h3>Fractional CTO</h3><div>Timberline Data</div><div>Jan 2024 - Present</div></li>
          </ul>
        </section>
      </main>
    `;
    const preferencesHtml = `
      <main>
        <label for="r">Hourly rate</label><input id="r" value="$260/hr" />
        <input name="hoursPerWeekAvailable" value="15" max="40" />40
      </main>
    `;

    const result = await importProfileSnapshot({
      accountId: "gf-test",
      pages: [
        { url: "https://app.gofractional.com/profile", html: overviewHtml },
        { url: "https://app.gofractional.com/profile/experience", html: experienceHtml },
        { url: "https://app.gofractional.com/settings/work", html: preferencesHtml },
      ],
    }, { raw });

    expect(JSON.stringify(result)).not.toContain("$260");
    expect(result.latestViews).toHaveLength(1);
    expect(result.latestViews[0]!.fields).toMatchObject({
      headline: "Fractional CTO",
      location: "Portland, OR",

      availability: "15 hrs/week",
      employment: [{ employer: "Timberline Data", title: "Fractional CTO", start: "2024-01", end: null }],
    });
  });

  it("rejects a clearly rendered page with no usable fields as layout changed and never stores it", async () => {
    const raw = validConfigDoc({
      accounts: [{ id: "bt-test", platform: "braintrust", profileUrl: "https://app.usebraintrust.com/profile" }],
    });
    const renderedUnmatchedHtml = `
      <main>
        <section>
          <h2>Welcome back to your talent workspace</h2>
          <p>Everything in this redesigned layout uses opaque wrapper blocks with no recognizable profile fields at all.</p>
        </section>
      </main>
    `;

    await expect(importProfileSnapshot({
      accountId: "bt-test",
      url: "https://app.usebraintrust.com/profile",
      html: renderedUnmatchedHtml,
    }, { raw })).rejects.toThrow(ProfileLayoutChangedError);

    await expect(importProfileSnapshot({
      accountId: "bt-test",
      url: "https://app.usebraintrust.com/profile",
      html: renderedUnmatchedHtml,
    }, { raw })).rejects.toThrow(/layout changed/i);

    expect(latestProfileViews("bt-test", "braintrust")).toEqual([]);
  });
});

describe("registered profile page addresses and checkedAt dates", () => {
  it("uses the corrected profile URLs and records checkedAt dates for all five platforms", () => {
    expect(getPlatform("gofractional")?.profilePages.map((p) => p.url)).toContain("https://app.gofractional.com/profile");
    expect(getPlatform("gofractional")?.profilePages.map((p) => p.url)).not.toContain("https://www.gofractional.com/talent/profile");
    expect(getPlatform("braintrust")?.profilePages.map((p) => p.url)).toContain("https://app.usebraintrust.com/profile");
    expect(getPlatform("ateam")?.profilePages.map((p) => p.url)).toContain("https://platform.a.team/{handle}");
    expect(getPlatform("ateam")?.publicProfilePattern).toBe("https://platform.a.team/{handle}");

    for (const id of ["linkedin", "wellfound", "gofractional", "ateam", "braintrust"]) {
      const descriptor = getPlatform(id);
      expect(descriptor?.profileLayoutCheckedAt, id).toBe(PROFILE_LAYOUT_CHECKED_AT[id]);
      expect(descriptor?.profileLayoutCheckedAt, id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(descriptor?.profilePages.length, id).toBeGreaterThan(1);
      for (const page of descriptor!.profilePages) {
        expect(page.checkedAt, `${id} ${page.url}`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
    }
  });
});
