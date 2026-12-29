---
title: Process and design
description: How gigradar is planned and built, and where its design decisions are written down.
sidebar:
  order: 1
---

gigradar is planned and built with Hive, an agent workflow where every epic goes
through the same loop before code lands:

1. **Plan.** An epic gets a brief, a design discussion and acceptance criteria per story.
2. **Grill.** The plan is pressure-tested before anything is built: wrong assumptions,
   trust-boundary leaks and edge cases are argued out and recorded.
3. **Execute.** Small, ticket-referenced commits on a branch off `dev`.
4. **Verify.** Tests, typecheck and the apply-quality evals run locally, then a
   reviewer that did not write the code checks the change against live evidence.
5. **Ship.** Merged to `dev`, promoted to `main` per release.

The planning artifacts live in the repo under `.pHive/`. This section publishes the
parts that tell the design story, not the per-story working files.

## Start here

- [Architecture](/gigradar/docs/design/architecture/): the design contract. The core/user-layer
  boundary, the `Source` plugin contract, the gate, secrets, the submit policy and the roadmap.
- [Glossary](/gigradar/docs/design/glossary/): the project vocabulary (Source, Gig, Gate, Needs, Level, Position).
- [Next-gen UI specification](/gigradar/docs/design/next-gen-ui/) and the
  [M7 UI review](/gigradar/docs/design/m7-ui-review/) with before and after screenshots.

## Brand system

The Signal Deck brand used by the app, the landing page and this site. These are the
HTML sidecars from visual planning, published as they are:

- [Brand guide](/gigradar/docs/repo/.pHive/brand/brand-guide.html)
- [Token preview](/gigradar/docs/repo/.pHive/brand/tokens-preview.html)
- [Logo explorations contact sheet](/gigradar/docs/repo/.pHive/brand/logo-explorations/20261218T031559Z/contact-sheet.html)

## Feature design notes

Short notes, one per feature, written while building it: the rules a change has to
keep. They are listed under **Design notes** in the sidebar.

## Epic timeline

Every epic gigradar has been through (<!-- EPIC_COUNT --> in total), oldest first. Each
design record is that epic's design discussion: the north star, the options weighed
and the decision taken.

<!-- EPIC_TIMELINE -->
