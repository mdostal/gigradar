# gigradar docs site

The browsable docs + process site, live at
[mdostal.github.io/gigradar/docs](https://mdostal.github.io/gigradar/docs/).
Built with [Astro Starlight](https://starlight.astro.build). The landing page
at `/gigradar/` is still the hand-built `docs/index.html`; this package builds
the `/gigradar/docs/` part and assembles both into one GitHub Pages artifact.

## Run it

```sh
cd site
npm ci
npm run dev      # sync + live dev server at http://localhost:4321/gigradar/docs/
npm test         # node --test: link rewriting, privacy guard, manifest coverage
npm run build    # sync -> astro build -> assemble into site/_site
```

From the repo root, `npm run docs:build` and `npm run docs:dev` do the same.

## Where the content comes from

Nothing under `src/content/docs/` is hand-edited: `scripts/sync-docs.mjs`
generates it on every build from the repo's own files, so the markdown in
`docs/`, `README.md`, `CHANGELOG.md` and `.pHive/` stays the single source.

- `scripts/manifest.mjs` places pages deliberately (`PAGES`: source, route,
  title) and lists the files kept off the site (`EXCLUDED`, with a reason).
  **A new `docs/*.md` that is in neither is published automatically** under
  *Process and design → Design notes*, titled from its `# ` heading (ticket
  refs like `(PANT-1234, GitHub #56)` stripped) and routed by that title. The
  sync logs each auto-placed file; add it to `PAGES` for a different section
  or a shorter route, or to `EXCLUDED` to keep it off the public site.
- Design records: every `.pHive/epics/<epic>/docs/design-discussion.md` is
  published under *Process and design → Design records*, and the epic
  timeline on the design overview is generated from each `epic.yaml`.
- `MIRROR` copies the Hive HTML sidecars (brand guide, token preview, logo
  contact sheet) and the images they use verbatim under `/gigradar/docs/repo/`.
- `content/` holds the two hand-written pages: the docs home and the design
  overview.

Relative links are rewritten: a published doc goes to its page, a mirrored
asset to `/repo/…`, anything else to the file on GitHub (`main`).

## Guards (the build fails on either)

- **Privacy:** the site is public. Home-directory paths (`/Users/<name>`,
  `/home/<name>`) become `~`, and an email address that is not an example,
  no-reply or public job-board sender address fails the sync.
- **Dead links:** `assemble.mjs` checks every `/gigradar/…` link in the
  artifact, and the landing page's `docs/…` links, resolve to a file.

The old Jekyll build of `main:/docs` served each markdown file as
`/gigradar/<name>.html`; `assemble.mjs` writes a redirect for each of those to
its new page (or the docs home), so old links keep working.

## Deploy

`.github/workflows/docs.yml` builds on pull requests that touch the inputs and
builds and deploys on every push to `main`.

One-time repo setting: Pages must use **GitHub Actions** as its source
(Settings → Pages → Build and deployment → Source), not "Deploy from a branch".
Until that switch, Pages keeps serving `main:/docs` through Jekyll and the new
`/gigradar/docs/` path does not exist there. Make the switch when this lands on
`main`:

```sh
gh api -X PUT repos/mdostal/gigradar/pages -f build_type=workflow
```

## Why Starlight and not mkdocs-material

The repo is Node-only. Starlight needs no Python, takes the brand as plain CSS
custom properties (`src/styles/brand.css` maps the Signal Deck tokens and
fonts from `docs/assets/`), ships Pagefind search, and serves the Hive HTML
sidecars and the landing page next to the docs without a plugin.
mkdocs-material would add a second toolchain and a theme override for the
same result.
