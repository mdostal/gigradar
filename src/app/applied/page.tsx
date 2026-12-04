import Link from "next/link";
import { listApplications } from "@/lib/store";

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

  return (
    <main className="mx-auto max-w-6xl p-6">
      <h1 className="text-2xl font-bold tracking-tight">Applied</h1>
      <Link className="mt-2 inline-block text-brand-accent hover:underline" href="/applied/consents">Consent log</Link>
      {applications.length === 0 && <p className="mt-3 text-brand-text-dim">No application records yet.</p>}
      <ul className="mt-4 space-y-3">
        {applications.map((application) => (
          <li key={application.gigKey} className="rounded-lg border border-brand-border p-4">
            <h2 className="font-semibold">
              <a className="text-brand-accent hover:underline" href={application.url}>{application.title}</a>
            </h2>
            {application.company && <p className="text-brand-text-dim">{application.company}</p>}
            <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
              <dt>Sent</dt><dd>{timestamp(application.submittedAt)}</dd>
              <dt>Channel</dt><dd>{application.channel}</dd>
              <dt>Resume used</dt><dd>{application.resumeUsed ?? "Not recorded"}</dd>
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
  );
}
