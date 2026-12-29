# Public job search (PANT-3252)

An enabled Dice or [Himalayas](https://himalayas.app) source can opt in to
anonymous MCP search by adding this object inside its settings.

```json
{
  "publicMcp": {
    "keyword": "python",
    "pages": 2,
    "country": "Canada"
  }
}
```

Use the board's search_jobs filter names from [Dice](https://www.dice.com/about/mcp)
or [Himalayas](https://himalayas.app/mcp). For Dice use location instead of
country and optionally set jobs_per_page (1–100). Pages start at one and
default to one, with a maximum of five per scan.

## Design and verification

Run search before the browser or feed. Pin the public endpoints, omit
credentials, refuse redirects and reject every other tool even with write
approval. Only send recognized search fields. Never forward source settings
or profile data. Use the existing listing URL parser and source IDs so scans
overlap safely. An empty search is a result. An unsupported first page
falls back to the ordinary source, which still needs its usual setup.
Preserve earlier pages as partial results on later errors.

Exercise both wire formats offline, including paging, duplicates, tool
denials, disabled sources, empty results and fallback.
