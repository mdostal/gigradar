# Research brief 2: instances, levels, the twin, and the joints between programs

Read or run on 2026-12-26. Mnemosyne origin/dev c0d474e, GigRadar origin/dev 080cb20f, Suada 0.3.0, Cardea origin/dev, Rolodex origin/dev. The trial used two throwaway Mnemosyne homes and made-up data only.

## Mnemosyne

- One instance is one home folder plus one port (`src/instance.mjs`). Settings, notes, vectors, graph and logs live under that home. Nothing global is touched. A new home uses a local SQLite vector store, no Qdrant.
- It already has the idea of levels as store types (`lib/mnemosyne/memory-levels/levels.ts`: rules, repo overlay, graph, vector, files), a layer registry (`lib/mnemosyne/layers/registry.ts`), and a drop-in package with layer manifests for GigRadar, Cardea and Rolodex (`plugin/`).
- There are **two manifests for GigRadar** that disagree: `mnemosyne.layers.yaml` in GigRadar (career, company-positioning, pipeline-learnings, scam-forensics, calendar-rules, answer) and `plugin/examples/gigradar.layers.yaml` in Mnemosyne (career-graph, answer-memory, and others). `Owner` has no value for Suada or the twin.

Trial results:

| Tried | Result |
| --- | --- |
| Two homes side by side | Works. Separate stores, no leak between them |
| Meaning search in one level | Works ("storefront cluster work" found a Shopify and Kubernetes listing) |
| Create a level named `gigradar:jobs-skills` | Refused by `POST /lanes`: no colon allowed. GigRadar's manifest uses colons in every name |
| Save a record again after it changed | Both versions stay. The old one ("needs Shopify") ranked above the new one ("closed") |
| Delete the note file, then reindex | The deleted note is still found. There is no delete for notes |
| `POST /reindex` with no folder given | It indexed the folder the server was started in, so program source code entered the job level |
| Search an unrelated word | Returns the nearest entry anyway. A `min_score` can be passed, but it covers only the meaning side (`src/embedded/engine.mjs:152`) and none is set by default |
| Link back to the source | `source` is null in the hit. The link survives only as text inside the note |
| Search without naming a level | Only the default level is searched |
| Code graph on the local store | Not available there |
| Read, not run: spaces | `/spaces` already has links, delete, forget and keys with per-key levels, for people records |
| Cost | About 75 to 130 MB of memory for each idle instance; about 0.25 s a search; about 0.3 s a save |

## GigRadar

- The career graph (`src/lib/experience-graph/`) takes its database by injection and a test keeps it free of GigRadar imports, but most callers pass the job database and the module creates its tables in whatever it is given. It cannot be moved by a setting alone.
- Skills have fields for level, last practised, confirmation, confidence and evidence. Evidence kinds are document, linkedin, site, repo, answer, owner. **A recording or an email is not an allowed kind**, so a claim cannot point to what was said in one.
- Recordings are stored with a time and a speaker for every turn. Nothing uses those times.
- A tailored resume stores, for each line, the ids it rests on, and the requirements as direct, related or unknown. The ids stop at graph nodes, and lines may be copied word for word from any evidence. Evidence has no field for who may see it.
- Outreach is spread over networking opportunities, suggestions, warm leads and funnel batches.
- `src/lib/funnel/cardea.ts` posts `{cardeaAgentId, approvedBatch}`. **Cardea accepts no such shape**; it has `dispatch.submit` with `source`, `list_ref`, `channel`, `wording`, `people`.
- Cardea's `crm.gigradar` calls `suggest_cardea_rating`. **GigRadar has no such tool.**
- Approving a candidate from a recording writes people and career facts and closes the candidate in one transaction.

## Rolodex, Cardea, Suada

- Rolodex cards have notes, a verdict, links and introductions. There is no one-pager and no rule for who may enter.
- Rolodex cards are also made by Google sync, the desktop form, the MCP tool and accepted proposals, none with a reason. Cardea offers each person it meets to the contact book when auto-send is on, and holds them for review when it is off (the default). Cardea dispatch already needs a person's approval, never lets a model write the wording, skips opt-outs, and returns an ordered outcome list with a cursor.
- Suada keeps attempts, mastery, review dates and three stages (learned, applied, tested), reads GigRadar's career graph, and writes back only what the learner approved. Its tests are questions. **A second write-back for the same skill and stage is dropped. It has no named levels and no way to test work done by hand.**
