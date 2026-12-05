// /apply: the apply loop at a glance. What is queued per platform (with the
// daily cap and any hold), the questions waiting on the owner, the
// applications that need a human, the forms filled but not sent, and the
// latest attempts. Reads local state only; the three forms post to the
// server actions next door.
import { applyOverview } from "@/lib/apply/apply-loop";
import { readRawConfig } from "@/lib/config/save";
import { listApplyAttempts, type StoredApplyQueueItem } from "@/lib/store";
import type { Config } from "@/lib/types";
import { answerNeededAction, dismissNeededAction, markSentAction, requeueApplyItemAction } from "./actions";

export const dynamic = "force-dynamic";

const dateTime = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const when = (value: string) => <time dateTime={value}>{dateTime.format(new Date(value))} UTC</time>;

const BUTTON = "rounded border border-brand-border px-3 py-1 text-sm hover:bg-brand-surface";

function applyLimits(): Pick<Config, "apply"> {
  try {
    return { apply: (readRawConfig() as { apply?: Config["apply"] } | undefined)?.apply };
  } catch {
    // No config yet: the built-in limits apply.
    return {};
  }
}

function ParkedList({ items, empty, action, canMarkSent = false }: { items: StoredApplyQueueItem[]; empty: string; action: string; canMarkSent?: boolean }) {
  if (items.length === 0) return <p className="mt-2 text-brand-text-dim">{empty}</p>;
  return (
    <ul className="mt-2 space-y-2">
      {items.map((item) => (
        <li key={item.id} className="rounded-lg border border-brand-border p-3">
          <p className="font-medium">
            <a className="text-brand-accent hover:underline" href={item.url} target="_blank" rel="noreferrer">{item.role}</a>
            {item.company && <span className="text-brand-text-dim"> · {item.company}</span>}
            <span className="text-brand-text-dim"> · {item.platform}</span>
          </p>
          {item.lastNote && <p className="mt-1 text-sm text-brand-text-dim">{item.lastNote}</p>}
          {item.needsCheck && (
            <p className="mt-1 text-sm font-medium">This one may already have been sent. Check the site before choosing.</p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            {(canMarkSent || item.needsCheck) && (
              <form action={markSentAction}>
                <input type="hidden" name="id" value={item.id} />
                <button type="submit" className={BUTTON}>It was sent: record it</button>
              </form>
            )}
            <form action={requeueApplyItemAction}>
              <input type="hidden" name="id" value={item.id} />
              <button type="submit" className={BUTTON}>{item.needsCheck ? "It was not sent: try again" : action}</button>
            </form>
          </div>
        </li>
      ))}
    </ul>
  );
}

export default function ApplyPage() {
  const overview = applyOverview(applyLimits());
  const attempts = listApplyAttempts({ limit: 25 });

  return (
    <main className="mx-auto max-w-6xl p-6">
      <h1 className="text-2xl font-bold tracking-tight">Apply</h1>
      <p className="mt-1 text-brand-text-dim">
        The apply queue. Whether a filled form is sent follows your submit policy; a captcha, sign-in or code always comes to you.
      </p>

      <section className="mt-6" aria-labelledby="apply-queue-heading">
        <h2 id="apply-queue-heading" className="text-lg font-semibold">Queue by platform</h2>
        {overview.platforms.length === 0 ? <p className="mt-2 text-brand-text-dim">Nothing has been queued yet.</p> : (
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-brand-border">
                  <th scope="col" className="p-2">Platform</th>
                  <th scope="col" className="p-2 text-right">Queued</th>
                  <th scope="col" className="p-2 text-right">Running</th>
                  <th scope="col" className="p-2 text-right">Waiting on you</th>
                  <th scope="col" className="p-2 text-right">Deferred</th>
                  <th scope="col" className="p-2 text-right">Done</th>
                  <th scope="col" className="p-2 text-right">Left under daily cap</th>
                  <th scope="col" className="p-2 text-right">Reported reserve slots</th>
                  <th scope="col" className="p-2">On hold until</th>
                </tr>
              </thead>
              <tbody>
                {overview.platforms.map((p) => (
                  <tr key={p.platform} className="border-b border-brand-border">
                    <th scope="row" className="p-2 font-medium">{p.platform}</th>
                    <td className="p-2 text-right tabular-nums">{p.queued}</td>
                    <td className="p-2 text-right tabular-nums">{p.running}</td>
                    <td className="p-2 text-right tabular-nums">{p.parked}</td>
                    <td className="p-2 text-right tabular-nums">{p.deferred}</td>
                    <td className="p-2 text-right tabular-nums">{p.done}</td>
                    <td className="p-2 text-right tabular-nums">{p.dailyCap === null ? "No cap" : `${p.remainingToday} of ${p.dailyCap}`}</td>
                    <td className="p-2 text-right tabular-nums">
                      {p.reserveObservedAt ? (
                        <>
                          {p.reserveSlots}
                          <span className="block text-xs text-brand-text-dim">{when(p.reserveObservedAt)}</span>
                        </>
                      ) : "—"}
                    </td>
                    <td className="p-2">{p.holdUntil ? when(p.holdUntil) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="mt-8" aria-labelledby="needs-answer-heading">
        <h2 id="needs-answer-heading" className="text-lg font-semibold">Questions for you ({overview.needsAnswer.length})</h2>
        {overview.needsAnswer.length === 0 ? <p className="mt-2 text-brand-text-dim">No open questions.</p> : (
          <ul className="mt-2 space-y-3">
            {overview.needsAnswer.map((n) => (
              <li key={n.id} className="rounded-lg border border-brand-border p-4">
                <p className="whitespace-pre-wrap font-medium">{n.question}</p>
                <p className="mt-1 text-sm text-brand-text-dim">
                  {n.gigs.length} {n.gigs.length === 1 ? "application is" : "applications are"} waiting
                  {n.scope === "posting" ? " · specific to this posting" : " · your answer is reused wherever this is asked"}
                </p>
                <ul className="mt-1 space-y-1 text-sm">
                  {n.gigs.map((gig) => (
                    <li key={JSON.stringify([gig.gigKey, gig.platform])}>
                      {gig.url && /^https?:\/\//i.test(gig.url) ? (
                        <a href={gig.url} target="_blank" rel="noreferrer" className="text-brand-accent hover:underline">{gig.title}</a>
                      ) : gig.title}
                      <span className="text-brand-text-dim"> · {gig.platform}</span>
                    </li>
                  ))}
                </ul>
                <form action={answerNeededAction} className="mt-3 space-y-2">
                  <input type="hidden" name="id" value={n.id} />
                  <label className="block text-sm" htmlFor={`answer-${n.id}`}>Your answer</label>
                  {n.options && n.options.length > 0 ? (
                    <select id={`answer-${n.id}`} name="answer" required defaultValue="" className="w-full rounded border border-brand-border bg-transparent p-2">
                      <option value="" disabled>Choose one</option>
                      {n.options.map((o) => <option key={o} value={o}>{o}</option>)}
                    </select>
                  ) : n.kind === "textarea" ? (
                    <textarea id={`answer-${n.id}`} name="answer" required rows={4} className="w-full rounded border border-brand-border bg-transparent p-2" />
                  ) : (
                    <input id={`answer-${n.id}`} name="answer" required className="w-full rounded border border-brand-border bg-transparent p-2" />
                  )}
                  <button type="submit" className={BUTTON}>Save answer and requeue</button>
                </form>
                <form action={dismissNeededAction} className="mt-2">
                  <input type="hidden" name="id" value={n.id} />
                  <button type="submit" className="text-sm text-brand-text-dim hover:underline">Dismiss without answering</button>
                </form>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="mt-8" aria-labelledby="needs-human-heading">
        <h2 id="needs-human-heading" className="text-lg font-semibold">Needs you in the browser ({overview.needsHuman.length})</h2>
        <ParkedList items={overview.needsHuman} empty="Nothing is stuck on a captcha, sign-in or code." action="Not sent: put back in the queue" canMarkSent />
      </section>

      <section className="mt-8" aria-labelledby="awaiting-send-heading">
        <h2 id="awaiting-send-heading" className="text-lg font-semibold">Filled, not sent ({overview.awaitingSend.length})</h2>
        <ParkedList items={overview.awaitingSend} empty="No filled forms are waiting to be sent." action="Put back in the queue" canMarkSent />
      </section>

      <section className="mt-8" aria-labelledby="blocked-heading">
        <h2 id="blocked-heading" className="text-lg font-semibold">Blocked or failed ({overview.blocked.length})</h2>
        <ParkedList items={overview.blocked} empty="Nothing is blocked." action="Put back in the queue" />
      </section>

      <section className="mt-8" aria-labelledby="attempts-heading">
        <h2 id="attempts-heading" className="text-lg font-semibold">Latest attempts</h2>
        {attempts.length === 0 ? <p className="mt-2 text-brand-text-dim">No attempts recorded yet.</p> : (
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-brand-border">
                  <th scope="col" className="p-2">When</th>
                  <th scope="col" className="p-2">Gig</th>
                  <th scope="col" className="p-2">Platform</th>
                  <th scope="col" className="p-2">Result</th>
                  <th scope="col" className="p-2">Why</th>
                </tr>
              </thead>
              <tbody>
                {attempts.map((a) => (
                  <tr key={a.id} className="border-b border-brand-border align-top">
                    <td className="p-2 whitespace-nowrap">{when(a.finishedAt ?? a.startedAt)}</td>
                    <td className="p-2">{a.gigKey}</td>
                    <td className="p-2">{a.platform}</td>
                    <td className="p-2">{a.status}</td>
                    <td className="p-2 break-words">{a.reasons[0] ?? a.confirmation ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}
