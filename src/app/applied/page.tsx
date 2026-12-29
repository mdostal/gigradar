import { PIPELINE_LINKS, SubNav } from "@/app/sub-nav";
import { applyTally, listApplications, submissionsOnDay } from "@/lib/store";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

export const dynamic = "force-dynamic";

const dateTime = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

function timestamp(value: string) {
  return <time dateTime={value}>{dateTime.format(new Date(value))} UTC</time>;
}

export default function AppliedPage() {
  const applications = listApplications();
  const tally = applyTally({ byDay: true }).reverse();
  const sentToday = submissionsOnDay(new Date().toISOString());

  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-6xl p-4 sm:p-6">
        <h1 className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">Pipeline</h1>
        <SubNav label="Pipeline views" links={PIPELINE_LINKS} />
        <p className="mt-2 text-sm text-theme-text">
          <strong className="tabular-nums">{sentToday}</strong> sent today (UTC)
        </p>
        <section className="mt-6" aria-labelledby="apply-attempts-heading">
          <h2 id="apply-attempts-heading" className="text-lg font-semibold">Applications and attempts by day</h2>
          {tally.length === 0 ? <p className="mt-2 text-brand-text-dim">Nothing recorded yet.</p> : (
            <div className="mt-2 overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-brand-border">
                    <th scope="col" className="p-2">Day (UTC)</th>
                    <th scope="col" className="p-2">Platform</th>
                    <th scope="col" className="p-2">Status</th>
                    <th scope="col" className="p-2 text-right">Count</th>
                  </tr>
                </thead>
                <tbody>
                  {tally.map(({ day, platform, status, count }) => (
                    <tr key={JSON.stringify([day, platform, status])} className="border-b border-brand-border">
                      <td className="p-2">{day}</td>
                      <td className="p-2">{platform}</td>
                      <td className="p-2">{status}</td>
                      <td className="p-2 text-right tabular-nums">{count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        {applications.length === 0 && <p className="mt-3 text-brand-text-dim">No application records yet.</p>}
        <ul className="mt-4 space-y-3">
          {applications.map((application) => (
            <li id={`application-${application.gigKey}`} key={application.gigKey} className="rounded-lg border border-brand-border p-4">
              <h2 className="font-semibold">
                <a className="inline-block py-0.5 text-brand-accent hover:underline" href={application.url}>{application.title}</a>
              </h2>
              {application.company && <p className="text-brand-text-dim">{application.company}</p>}
              <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
                <dt>Sent</dt><dd>{timestamp(application.submittedAt)}</dd>
                <dt>Channel</dt><dd>{application.channel}</dd>
                {application.payUnknown && (
                  <><dt>Pay</dt><dd>Not posted{application.fractionalPitch && " (full-time: a fractional pitch candidate)"}</dd></>
                )}
                <dt>Resume used</dt><dd>{application.resumeUsed ?? "Not recorded"}</dd>
                <dt>Cover letter used</dt><dd>{application.coverLetterUsed === false ? "None" : application.coverLetterUsed ?? "Not recorded"}</dd>
                <dt>Answer set used</dt><dd>{application.answerSetUsed ?? "Not recorded"}</dd>
                <dt>Answers used</dt>
                <dd>
                  {application.answersUsed === null ? "Not recorded" : Object.keys(application.answersUsed).length === 0 ? "None" : (
                    <details>
                      <summary className="cursor-pointer">Show answers</summary>
                      <dl className="mt-2 space-y-2">
                        {Object.entries(application.answersUsed).map(([question, answer]) => (
                          <div key={question}>
                            <dt className="font-medium">{question}</dt>
                            <dd className="whitespace-pre-wrap break-words">{answer}</dd>
                          </div>
                        ))}
                      </dl>
                    </details>
                  )}
                </dd>
                <dt>Submission confirmation</dt>
                <dd className="whitespace-pre-wrap break-words">{application.confirmation ?? "Not recorded"}</dd>
                <dt>Confirmation emails</dt>
                <dd>
                  {application.emails.length === 0 ? "None matched" : (
                    <ul className="space-y-1">
                      {application.emails.map((email) => (
                        <li key={email.id}>{email.subject} · {timestamp(email.receivedAt)}</li>
                      ))}
                    </ul>
                  )}
                </dd>
              </dl>
            </li>
          ))}
        </ul>
      </main>
    </>
  );
}
