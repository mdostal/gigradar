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

/** The dashboard's line on receipts gigradar filed out of an inbox (#295), with the way to the log and its Undo. Renders nothing when none are filed. */
export function FiledReceiptsNotice({ moved }: { moved: number }) {
  if (moved === 0) return null;
  return (
    <p aria-label="Filed receipts" className="mt-4 text-sm text-theme-text-dim">
      {moved} application {moved === 1 ? "receipt is" : "receipts are"} filed under a label and out of your inbox.{" "}
      <Link href="/config/mail#filed-receipts" className="font-semibold underline">See the list or undo a move</Link>
    </p>
  );
}
