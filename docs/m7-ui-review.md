# M7 UI review (PANT-3148, #546)

Use the invented data from the MCP screen and dashboard IssuesClient tests.
Render the shared components with four stuck applications, all five lights,
a partial report, configured levels and a long level label. Expand details so
a collapsed section cannot hide a contrast or sizing failure.

Run Ariadne crawl, contrast and measure on the rendered fixtures at desktop
and phone sizes. Check text contrast in both schemes, 24px minimum targets,
spacing, and overflow. Repeat after styling, then run unit, type and browser
checks. Keep host theme overrides, screen actions and data contracts intact.

The fallback dashboard has a stuck issue card and T3 link. Its Priority role
checkbox is unrelated to the M7 levels. The level filter and pill live in
MCP Shortlist and Gig, with the legend in Boards and Daily report.

## Results

Ariadne 0.3.1 ran crawl, contrast and measure on an isolated loopback
fixture index with six linked pages, depth 1. The MCP pages used the
rendered DOM from `src/mcp/__tests__/app-screens.test.ts` with the app
stylesheet. The dashboard page used the rendered IssuesClient fixture
with the Signal Deck theme. These are component captures, without T3
host overrides or the full Next.js page shell.

| Screen | Controls at 1440 / 390 px, unchanged | Phone captures |
| --- | --- | --- |
| Today | 4 / 4 | [Before](m7-ui/before-now-today.webp) · [After](m7-ui/after-now-today.webp) |
| Boards | 10 / 10 | [Before](m7-ui/before-boards.webp) · [After](m7-ui/after-boards.webp) |
| Daily report | 18 / 18 | [Before](m7-ui/before-daily-report.webp) · [After](m7-ui/after-daily-report.webp) |
| Shortlist | 20 / 19 | [Before](m7-ui/before-shortlist.webp) · [After](m7-ui/after-shortlist.webp) |
| Gig | 9 / 9 | [Before](m7-ui/before-gig-detail.webp) · [After](m7-ui/after-gig-detail.webp) |
| Dashboard stuck card | 2 / 2 | [Before](m7-ui/before-dashboard.webp) · [After](m7-ui/after-dashboard.webp) |

- Ariadne quality facts showed two 20px checkboxes on desktop and one
  on mobile. All visible controls now measure at least 24px on both axes.
  No page exceeded the viewport width in either run.
- All 24 contrast checks per run (six pages, two widths, two color schemes)
  completed with zero failures. Axe requested review of the confirmation
  checkmark and pass/fail symbols because they contain only glyphs. The
  lowest contrast was about 4.6 to 1 for green on the tinted shortlist row.
- The static CAPTCHA tag inherited button height. Board causes appeared
  as separate cards with unused checkbox space. The report crowded all
  lights into a single narrow tile. The updated layouts keep each cause
  with its board, give the summary a full row and let level labels wrap.
