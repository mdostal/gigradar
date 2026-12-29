# Grill record: universal work modes (PANT-3896)

Pressure-test of the plan before any build. Each item: the challenge, then
the decision.

1. **"Presets" quietly become modes.** If core code checks `preset ===
   "local"`, the boundary in `CLAUDE.md` breaks and the app grows mode tabs.
   → Presets are data that write ordinary config (sources, needs, role
   templates). A test asserts no file under `src/lib` outside
   `focus-presets.ts` and its UI imports the preset ids.

2. **Rebuilding boards that exist.** #461's board list mostly shipped in
   #366, #365, #362, #291. → Story 1 only adds what is missing (Monster,
   maybe Ethos) and the picker. The "what exists" table in `plan.md` is the
   check.

3. **AI-invented local openings.** "AI scours" invites made-up listings,
   names and hours. → Real per-listing URL or it is not a gig. Contact only
   when published. Walk-in window is an estimate with its basis. "Who to ask
   for" is a role, never a person's name.

4. **Terms of service.** Directories like Maps/Yelp forbid scraping. →
   Official APIs or the owner's own tab; each adapter records the terms it
   read, as `source-presets.ts` already does.

5. **Two event stores.** Career fairs are events; #727 is building the event
   page on the #353 store. → Career fairs use that store with a kind; story 3
   waits for PANT-3912.

6. **Silent drops from the radius rule.** Gigs with no coordinates would
   vanish. → They pass with an info reason; the gate never drops silently.

7. **Conflicting presets.** Fractional wants remote, Local wants in-person.
   → Union of sources; `remoteOnly` becomes false when Local is picked, and
   the radius only applies to gigs that are not remote. The UI says which
   value won.

8. **Personal data in a public repo.** Location is personal. → Lives in the
   owner's config only. Fixtures use invented towns and ZIPs.

9. **Pages promising unbuilt features.** → Story 4 is last and each tab's
   copy links to a merged feature.

10. **Missing signed-in sessions (Portunus #462/#602).** → Not a blocker;
    build on fixtures, live reads come when sessions exist.
