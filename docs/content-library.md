# Content library

Open **Content** to paste writing, upload a document, import a public website,
or refresh configured sources. Use your own approved writing, project notes,
posts and application answers. The library lives in your gigradar data directory.
At draft time selected excerpts and derived style statistics go to your configured
LLM provider. Review imported text and item controls before drafting.

Uploads and watched folders support UTF-8 text, Markdown, CSV, HTML, PDF and
common Office documents up to 1 MiB each. PDFs need Poppler's `pdftotext`.
Office documents need LibreOffice's `soffice`. A site import follows same-origin
links or sitemap entries for up to 20 URLs. Use the final canonical URL when
the server redirects. Review the skipped-item report after import.

To refresh automatically during scheduled scans, add this optional configuration
to your user config and restart the scheduler. The Content page can also refresh
it on demand.

```json
{
  "content": {
    "sources": [
      { "type": "folder", "path": "/path/to/your/writing" },
      { "type": "url", "url": "https://portfolio.example/sitemap.xml" }
    ],
    "retrieval": { "topK": 6, "maxChars": 6000 }
  }
}
```

Choose **Voice**, **Evidence**, or **Voice and evidence** for each item. Use
role tags that match the wording of a gig's title or a matching profile ID.
Disable an item to exclude it from future drafts. **Never quote** checks
retrieved passages for verbatim reuse. If you delete a watched item, remove
its source as well to prevent later re-import.

In **Drafts**, expand **Draft sources and review** to see the selected voice
examples, linked evidence IDs and flagged passages. Check any unsupported
claims and revise or discard the draft. Historical drafts retain generated
language and provenance when an item is deleted.

MCP exposes `list_content` for library metadata, `add_content` for pasted
material, and `search_content` for excerpts. Draft tools include their
grounding records in the returned draft.
