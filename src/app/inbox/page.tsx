import { latestMailboxRuns } from "@/lib/store/mailbox-runs";
import Link from "next/link";
import { loadAccountsView } from "@/lib/accounts/registry";
import { readRawConfig } from "@/lib/config/save";
import { currentStage } from "@/lib/store/application-stages";
import { getDb } from "@/lib/store/db";
import { getGig } from "@/lib/store/gigs";
import { getPerson } from "@/lib/store/people";
import { getPlatformInboxCursor, listUnifiedInbox } from "@/lib/store/unified-inbox";
import { readInboxDraft, threadDestination } from "@/lib/store/inbox-actions";
import { STAGE_LABEL } from "../pipeline/next-step";
import { Queue } from "./queue";
import { Reply } from "./reply";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

export const dynamic = "force-dynamic";

export default async function InboxPage({ searchParams }: {
  searchParams: Promise<{ source?: string; category?: string; status?: string; draftError?: string }>;
}) {
  const { source, category, status, draftError } = await searchParams;
  const filters = Object.fromEntries(Object.entries({ source, category, status }).filter(([, v]) => typeof v === "string"));
  const { health } = await loadAccountsView(readRawConfig());
  const accounts = new Map(health.map(h => [h.accountId, h.overall]));
  const mail = new Map(latestMailboxRuns().map(({ last, lastOk }) => [last.mailbox ?? lastOk?.mailbox, last.outcome]));
  const now = Date.now();
  return (
    <>
      <RenderedProfileMarker />
      <Queue threads={listUnifiedInbox()} filters={filters} now={now} context={t => {
        const key = t.gigKey ?? t.applicationId;
        const gig = key && getGig(key);
        const application = t.applicationId ?? key;
        const stage = application && currentStage(getDb(), application);
        const pipeline = stage && ["assessment", "screen", "interview", "offer"].includes(stage) ? "/pipeline" : "/applied";
        const person = t.personId && getPerson(Number(t.personId));
        const auth = getPlatformInboxCursor(t.source, t.accountId)?.authState;
        const badge = t.source === "email" ? mail.get(t.accountId) ?? "unknown"
          : auth && auth !== "ok" ? auth : accounts.get(t.accountId) ?? auth ?? "unknown";
        return (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <span>{t.source} · {t.accountId}</span>
              <span className="rounded-full border border-brand-border px-2 text-xs">Health · {badge}</span>
              {gig && <Link className="underline" href={`/gigs/${encodeURIComponent(gig.key)}/interview`}>{gig.title}</Link>}
              {application && stage && <Link className="underline" href={`${pipeline}#application-${encodeURIComponent(application)}`}>
                Pipeline · {STAGE_LABEL[stage] ?? stage}
              </Link>}
              {person && <Link className="underline" href={`/inbox/people/${person.id}`}>{person.name}</Link>}
            </div>
            {draftError === String(t.id) && <p role="alert">Could not save. Check the thread and enter text without credentials.</p>}
            <Reply id={t.id} saved={readInboxDraft(t.id)} destination={threadDestination(t)} />
          </>
        );
      }} />
    </>
  );
}
