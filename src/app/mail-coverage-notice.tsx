import Link from "next/link";
import { mailCoverageNotices, type MailCoverage } from "@/lib/inbox/mailboxes";

/** The dashboard's word on mail gigradar cannot see (#294). Renders nothing when every reply is being read. */
export function MailCoverageNotice({ coverage }: { coverage: MailCoverage }) {
  const notices = mailCoverageNotices(coverage);
  if (notices.length === 0) return null;
  return (
    <section role="alert" aria-label="Mail connection" className="mt-6 rounded-lg border border-theme-tier-yellow/40 bg-theme-tier-yellow/10 p-4 text-sm text-theme-text">
      <ul className="flex flex-col gap-1">
        {notices.map((notice) => <li key={notice}>{notice}</li>)}
      </ul>
      <Link href="/config/mail" className="mt-2 inline-block font-semibold underline">Connect a mailbox</Link>
    </section>
  );
}
