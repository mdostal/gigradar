// The markup of /[group]/today. No client state: every control is a form
// posting to a server action, so the page works without JavaScript and a
// completed action is gone on the next render.
import { ReviewActionControls } from "../../weekly-review-actions";
import Link from "next/link";
import type { DailyAction, DailyActionKind, DailyActivityEntry, DailyBriefView, DailyPickView, WorkLine } from "@/lib/daily";

type FormAction = (formData: FormData) => Promise<void>;

export interface TodayForms {
  answer: FormAction;
  dismiss: FormAction;
  markSent: FormAction;
  cleared: FormAction;
  requeue: FormAction;
  resolveIssue: FormAction;
  followedUp: FormAction;
  done: FormAction;
  approveScheduling?: FormAction;
  markSchedulingAnswered?: FormAction;
  approveAssessmentReply?: FormAction;
}

const BUTTON = "rounded border border-brand-border px-3 py-1 text-sm hover:bg-brand-surface";
const FIELD = "w-full rounded border border-brand-border bg-transparent p-2";

const KIND_LABEL: Record<DailyActionKind, string> = {
  interview: "Interview",
  deadline: "Deadline",
  verification: "Captcha or code",
  question: "Question",
  reply: "Reply",
  unsent: "Not sent",
  "follow-up": "Follow up",
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function formatters(timeZone: string) {
  const dateTime = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone });
  const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
  return {
    when: (value: string) => <time dateTime={value}>{dateTime.format(new Date(value))}</time>,
    // A date with no time (a closing date as most boards post it) is shown as that calendar date.
    day: (value: string) =>
      <time dateTime={value}>{DATE_ONLY.test(value) ? date.format(new Date(`${value}T00:00:00Z`)) : dateTime.format(new Date(value))}</time>,
  };
}

export function formatPostedPay(rate: DailyPickView["rate"]): string {
  if (!rate || (rate.min === undefined && rate.max === undefined)) return "Not posted";
  const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
  const range = rate.min !== undefined && rate.max !== undefined && rate.min !== rate.max
    ? `${money(rate.min)} to ${money(rate.max)}`
    : money((rate.max ?? rate.min) as number);
  return `${range} per ${rate.unit}`;
}

const percent = (n: number) => `${Math.round(n * 100)}%`;

function pickStatus(pick: DailyPickView): string | null {
  if (pick.currentStatus === null) return "No longer tracked";
  if (pick.unavailable) return "Listing taken down";
  if (pick.currentStatus !== "new") return `Now ${pick.currentStatus}`;
  return null;
}

function Hidden({ name, value }: { name: string; value: string | number }) {
  return <input type="hidden" name={name} value={value} />;
}

function ActionControls({ action, forms }: { action: DailyAction; forms: TodayForms }) {
  const q = action.question;
  if (q) {
    const fieldId = `answer-${q.id}`;
    return (
      <>
        <form action={forms.answer} className="mt-3 space-y-2">
          <Hidden name="id" value={q.id} />
          <label className="block text-sm" htmlFor={fieldId}>Your answer</label>
          {q.options && q.options.length > 0 ? (
            <select id={fieldId} name="answer" required defaultValue="" className={FIELD}>
              <option value="" disabled>Choose one</option>
              {q.options.map((o) => <option key={o} value={o}>{o}</option>)}
            </select>
          ) : q.fieldKind === "textarea" ? (
            <textarea id={fieldId} name="answer" required rows={4} maxLength={5000} className={FIELD} />
          ) : (
            <input id={fieldId} name="answer" required maxLength={5000} className={FIELD} />
          )}
          <button type="submit" className={BUTTON}>Save answer and requeue</button>
        </form>
        <form action={forms.dismiss} className="mt-2">
          <Hidden name="id" value={q.id} />
          <button type="submit" className="text-sm text-brand-text-dim hover:underline">Dismiss without answering</button>
        </form>
      </>
    );
  }

  const buttons: { form: FormAction; name: string; value: string | number; label: string }[] = [];
  if (action.applyQueueId !== undefined) {
    const id = action.applyQueueId;
    buttons.push({ form: forms.markSent, name: "id", value: id, label: "It was sent: record it" });
    if (action.needsCheck) buttons.push({ form: forms.requeue, name: "id", value: id, label: "It was not sent: try again" });
    else if (action.kind === "verification") buttons.push({ form: forms.cleared, name: "id", value: id, label: "I cleared it: carry on" });
    else buttons.push({ form: forms.requeue, name: "id", value: id, label: "Try again" });
  } else if (action.issueId !== undefined) {
    buttons.push({ form: forms.resolveIssue, name: "id", value: action.issueId, label: "I cleared it: mark resolved" });
  } else if (action.kind === "follow-up" && action.gigKey) {
    buttons.push({ form: forms.followedUp, name: "gigKey", value: action.gigKey, label: "I followed up" });
  } else if (action.ackable) {
    buttons.push({ form: forms.done, name: "key", value: action.key, label: "Done" });
  }

  const scheduling = action.scheduling;
  const assessment = action.assessment;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      {action.url && (
        <a className={BUTTON} href={action.url} target="_blank" rel="noreferrer">
          {action.prep ? "Open scheduled step" : action.kind === "reply" ? "Open the message" : "Open the form"}
        </a>
      )}
      {action.prep?.href && <Link className={BUTTON} href={action.prep.href}>
        {action.prep.stage ? "Notes sheet" : "Interview workspace"}
      </Link>}
      {action.weeklyReview && <div className="w-full">
        <p>{action.weeklyReview.proposedText}</p>
        <p>{action.weeklyReview.prep}</p>
        <span>Open</span>
        <ReviewActionControls id={action.weeklyReview.id} />
      </div>}
      {scheduling && (
        <div className="w-full space-y-2">
          {scheduling.deliveryUncertain
            ? <p>Check Sent before replying again.</p>
            : scheduling.draft
              ? <textarea className={FIELD} aria-label="Scheduling reply draft" readOnly rows={7} value={scheduling.draft} />
              : <p>A draft needs a verified thread and a booking URL or future proposed times in the apply profile.</p>}
          {scheduling.canApprove && scheduling.draft && forms.approveScheduling && (
            <form action={forms.approveScheduling}>
              <Hidden name="id" value={scheduling.id} />
              <Hidden name="draft" value={scheduling.draft} />
              <button type="submit" className={BUTTON}>Approve and send</button>
            </form>
          )}
          {forms.markSchedulingAnswered && (
            <form action={forms.markSchedulingAnswered}>
              <Hidden name="id" value={scheduling.id} />
              <button type="submit" className={BUTTON}>Mark answered</button>
            </form>
          )}
        </div>
      )}
      {assessment?.draft && (
        <div className="w-full space-y-2">
          {assessment.deliveryUncertain
            ? <p>Check Sent before replying again.</p>
            : <textarea className={FIELD} aria-label="Assessment reply draft" readOnly rows={7} value={assessment.draft} />}
          {assessment.canApprove && !assessment.deliveryUncertain && forms.approveAssessmentReply && (
            <form action={forms.approveAssessmentReply}>
              <Hidden name="id" value={assessment.requestId} />
              <Hidden name="draft" value={assessment.draft} />
              <button type="submit" className={BUTTON}>Approve and send reply</button>
            </form>
          )}
        </div>
      )}
      {buttons.map((b) => (
        <form key={b.label} action={b.form}>
          <Hidden name={b.name} value={b.value} />
          <button type="submit" className={BUTTON}>{b.label}</button>
        </form>
      ))}
    </div>
  );
}

function ActivityList({ title, entries, empty, when }: { title: string; entries: DailyActivityEntry[]; empty: string; when: (v: string) => React.ReactNode }) {
  return (
    <div>
      <h3 className="font-medium">{title} ({entries.length})</h3>
      {entries.length === 0 ? <p className="mt-1 text-sm text-brand-text-dim">{empty}</p> : (
        <ul className="mt-1 space-y-1 text-sm">
          {entries.map((e) => (
            <li key={`${e.gigKey}|${e.at}|${e.stage ?? ""}`}>
              {e.title}
              {e.company && <span className="text-brand-text-dim"> · {e.company}</span>}
              {e.stage && e.stage !== "rejected" && <span className="text-brand-text-dim"> · {e.stage}</span>}
              <span className="text-brand-text-dim"> · {when(e.at)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function TodayView({ brief, lines, forms }: { brief: DailyBriefView; lines: WorkLine[]; forms: TodayForms }) {
  const { when, day } = formatters(brief.timezone);
  const overdue = brief.actions.filter((a) => a.overdue).length;

  return (
    <main className="mx-auto max-w-6xl p-6">
      <h1 className="text-2xl font-bold tracking-tight">Today: {brief.line.label}</h1>
      <p className="mt-1 text-brand-text-dim">
        {brief.localDay} ({brief.timezone}). The list was built {when(brief.builtAt)}
        {brief.stored
          ? ` and is rebuilt ${brief.refreshesPerDay === 1 ? "once a day" : `${brief.refreshesPerDay} times a day`}.`
          : "; the scheduler has not stored today's list yet, so this one was ranked for this view."}
      </p>
      {lines.length > 1 && (
        <nav aria-label="Lines of work" className="mt-3 flex flex-wrap gap-2 text-sm">
          {lines.map((l) => (
            <Link
              key={l.id}
              href={`/${encodeURIComponent(l.id)}/today`}
              aria-current={l.id === brief.line.id ? "page" : undefined}
              className={l.id === brief.line.id ? `${BUTTON} font-semibold text-brand-accent` : BUTTON}
            >
              {l.label}
            </Link>
          ))}
        </nav>
      )}

      <section className="mt-6" aria-labelledby="today-actions-heading">
        <h2 id="today-actions-heading" className="text-lg font-semibold">
          Your actions ({brief.actions.length}{overdue > 0 ? `, ${overdue} overdue` : ""})
        </h2>
        {brief.actions.length === 0 ? <p className="mt-2 text-brand-text-dim">Nothing is waiting on you.</p> : (
          <ul className="mt-2 space-y-3">
            {brief.actions.map((a) => (
              <li key={a.key} className="rounded-lg border border-brand-border p-4">
                <p className="text-sm text-brand-text-dim">
                  <span className="font-medium">{KIND_LABEL[a.kind]}</span>
                  {a.prep?.stage && <span> · {a.prep.stage}</span>}
                  {a.prep?.missing && <span> · Prep missing</span>}
                  {a.overdue && <span className="font-semibold text-red-600"> · Overdue</span>}
                  {a.at && <span> · {a.kind === "question" || a.kind === "verification" || a.kind === "unsent" || a.kind === "reply" ? "since " : ""}{when(a.at)}</span>}
                </p>
                <p className="mt-1 font-medium">{a.title}</p>
                {(a.role || a.company) && <p className="mt-1 text-sm">{[a.role, a.company].filter(Boolean).join(" · ")}</p>}
                {a.detail && <p className="mt-1 text-sm text-brand-text-dim">{a.detail}</p>}
                {a.question && (
                  <p className="mt-1 text-sm text-brand-text-dim">
                    {a.question.reused ? "Your answer is reused wherever this is asked." : "Specific to this posting."}
                  </p>
                )}
                {a.needsCheck && <p className="mt-1 text-sm font-medium">This one may already have been sent. Check the site before choosing.</p>}
                <ActionControls action={a} forms={forms} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="mt-8" aria-labelledby="today-top-heading">
        <h2 id="today-top-heading" className="text-lg font-semibold">Top {brief.top.length || ""} new opportunities</h2>
        <p className="mt-1 text-sm text-brand-text-dim">Ranked by posted pay, fit and closing date. The weights are in your config under dailyBrief.</p>
        {brief.top.length === 0 ? <p className="mt-2 text-brand-text-dim">No new opportunities on this line yet.</p> : (
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-brand-border">
                  <th scope="col" className="p-2 text-right">#</th>
                  <th scope="col" className="p-2">Opportunity</th>
                  <th scope="col" className="p-2">Posted pay</th>
                  <th scope="col" className="p-2 text-right">Fit</th>
                  <th scope="col" className="p-2">Closes</th>
                  <th scope="col" className="p-2 text-right">Score</th>
                </tr>
              </thead>
              <tbody>
                {brief.top.map((p, i) => {
                  const status = pickStatus(p);
                  return (
                    <tr key={p.gigKey} className="border-b border-brand-border align-top">
                      <td className="p-2 text-right tabular-nums">{i + 1}</td>
                      <th scope="row" className="p-2 font-medium">
                        <a className="text-brand-accent hover:underline" href={p.url} target="_blank" rel="noreferrer">{p.title}</a>
                        <span className="block font-normal text-brand-text-dim">
                          {[p.company, p.sourceId].filter(Boolean).join(" · ")}
                          {p.carriedOver && <> · first seen {day(p.firstSeen)}</>}
                          {status && <> · {status}</>}
                        </span>
                      </th>
                      <td className="p-2">{formatPostedPay(p.rate)}</td>
                      <td className="p-2 text-right tabular-nums">{p.fit === null ? "—" : percent(p.fit)}</td>
                      <td className="p-2">{p.closesAt ? day(p.closesAt) : "Not stated"}</td>
                      <td className="p-2 text-right tabular-nums" title={`pay ${percent(p.parts.pay)}, fit ${percent(p.parts.fit)}, closing ${percent(p.parts.closing)}`}>
                        {percent(p.score)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="mt-8" aria-labelledby="today-activity-heading">
        <h2 id="today-activity-heading" className="text-lg font-semibold">Since yesterday</h2>
        <p className="mt-1 text-sm text-brand-text-dim">Since {when(brief.activity.since)}.</p>
        <div className="mt-2 grid gap-4 md:grid-cols-3">
          <ActivityList title="Sent" entries={brief.activity.sent} empty="Nothing sent." when={when} />
          <ActivityList title="Replies" entries={brief.activity.replies} empty="No replies." when={when} />
          <ActivityList title="Rejections" entries={brief.activity.rejections} empty="No rejections." when={when} />
        </div>
      </section>
    </main>
  );
}
