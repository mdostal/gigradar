# Counterparty checks (internal)

This directory is a standalone, dependency-free TypeScript library. Its temporary
package name lives only in `package.json`; it is private, has no selected registry
scope, and must not be published or registered without owner approval.

```ts
import { verifyCounterparty } from "./index.js";

const result = await verifyCounterparty(
  { domain: "example.com", distinctSendersOnDomain: 2 },
  {
    now: "2027-01-02T00:00:00Z",
    rdap: { domain: "example.com", createdAt: "2026-12-20T00:00:00Z",
            country: "US", registrar: null },
    incidents: [],
  },
);
// result: { domain, rdap, signals, riskScore, verdict }
```

`runDeterministicChecks` and `scoreSignals` are pure. Pass matching known-scam
entries in priority order (verified first), plus a peer-sender count in the input.
The host owns ledger matching, storage, cache freshness, entity keys and user
dispositions. An empty incident list means no supplied matches, not a global
search of known scams. Verdicts are advisory; `verified` retains the existing
meaning of dated RDAP metadata without detected warning signals, not a guarantee.

`verifyCounterparty` uses supplied `rdap` (including explicit `null`) without
network access. Otherwise it looks up RDAP unless `cacheOnly` is true or
`config.scamAlerts.rdapEnabled` is false. Inject `fetchRdap` for testing or an
alternate lookup. The default uses global `fetch`, AbortController and timers
(Node 18+ or a modern browser); failures return unknown metadata. Each RDAP
endpoint has its own timeout; `.com` lookups can try two endpoints.

No database, app imports or environment variables are required. The app adapter
in `../forensics/counterparty-vet.ts` retains SQLite, the seven-day cache, the
`forceRefresh` behavior and the app's offline environment switch.

To check or build independently with TypeScript 5.x, copy this directory outside
the app and run:

```sh
tsc --strict --target ES2022 --module NodeNext --moduleResolution NodeNext --outDir dist index.ts
```

The emitted files need only this directory's `type: module` package setting;
there are no runtime dependencies. No registry or GitHub Actions setup is needed.
