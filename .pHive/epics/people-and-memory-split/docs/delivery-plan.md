# Delivery plan (design revision 3)

**The owner said go on 2026-12-26.** The twin (slice 2) is built in its own repo, `mdostal/sosia`, epic `twin-of-its-own`; the tw stories here are superseded by its so stories. Each slice is useful alone and leaves every program working.

| Slice | What the owner gets | Stories |
| --- | --- | --- |
| **1. Memory that can be trusted** | A changed job is found once, a deleted one never | mn-01 to mn-06 |
| **2. The twin, with proof** | Ask "where did I say that?" and land on the minute. A resume where every line opens its source | tw-01 to tw-08 |
| **3. GigRadar's own memory and the outreach list** | One search over jobs and skills. One list of everyone we might write to. Sending and results join up | gr-01, gr-02, gr-03, ca-01 |
| **4. A Rolodex worth having** | Only people really known, each with a one-pager. "May I contact them?" answered before any draft | ro-01 to ro-04, gr-04, gr-05 |
| **5. The skill chart** | Every skill with done, tested and fresh. Soldering from entry to intermediate as the first run | su-01 to su-05 |
| **6. Cardea takes the inboxes** | One yes per message, mail handled by the assistants, results back in GigRadar | ca-02, ca-03, ro-05, x-01, x-02 |

```mermaid
flowchart LR
  A[1 Memory] --> B[2 Twin]
  A --> C[3 GigRadar memory, outreach]
  B --> D[4 Rolodex]
  C --> D
  B --> E[5 Skill chart]
  D --> F[6 Inboxes]
```

**Can start side by side:** mn-01, tw-01, gr-02, ro-01, ca-01 and su-01 wait for nothing.

**Points of no easy return, each with a way back:** the twin's move (tw-02: old tables kept two weeks), the Rolodex upgrade (ro-03: no card deleted), each inbox (ca-03: the switch goes back).

**Replaced:** stories pm-00 to pm-14 of revision 1. pm-00 is done for the shared instance; its install command is mn-06. pm-01 is ro-01. pm-02 to pm-04 are ro-02 and ro-03. pm-05 to pm-09 became gr-04, because people are let in one at a time and not moved in bulk. pm-10 is gr-01. pm-11 and pm-12 are the tw stories. pm-13 is gr-05. pm-14 is x-02.
