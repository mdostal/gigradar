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
