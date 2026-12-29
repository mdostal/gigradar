# Axial Search applications (PANT-3248)

Keep the public jobs feed separate from the signed-in candidate portal.
Open https://axialsearch.com/profile in a signed-in browser and select
Applications. Run `npm run trackers:import -- --tracker axialsearch --print-extractor`
and evaluate the printed expression on each rendered page. Concatenate the
arrays in page order, keeping the page metadata, and import once with
`npm run trackers:import -- --tracker axialsearch --rows rows.json`.
A single rendered page can also be saved and passed with `--html`.

The tracker may select Applications and advance pages. It must never submit
a form or change preferences. Check the full capture before writing. A sign-in
prompt, inactive tab, unreadable row or skipped page must never clear history.
Only explicit empty text confirms an empty list. Match on stable links and
send unidentified rows to review because role and date can both repeat.
Verify with a synthetic three-page capture, repeated import and a missing
middle page. The signed-in layout and labels still need live confirmation.
