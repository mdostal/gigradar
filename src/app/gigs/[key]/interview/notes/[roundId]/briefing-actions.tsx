"use client";

import { useState, useTransition } from "react";
import { emailCallBriefingAction } from "../../round-actions";

interface BriefingActionsProps {
  roundId: number;
  briefingText: string;
  googleCalendarUrl: string;
  ics: string;
  icsFilename: string;
}

export function BriefingActions({
  roundId,
  briefingText,
  googleCalendarUrl,
  ics,
  icsFilename,
}: BriefingActionsProps) {
  const [copied, setCopied] = useState(false);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; message: string } | null>(null);
  const [pending, startTransition] = useTransition();

  function withOrigin(text: string): string {
    if (typeof window === "undefined") return text;
    const origin = window.location.origin;
    return text.replace(/(?<=:\s)(\/gigs\/[^\s]+)/gu, `${origin}$1`);
  }

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(withOrigin(briefingText));
      setCopied(true);
      setStatus({ kind: "ok", message: "Copied openers, cheatsheet & links." });
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setStatus({ kind: "error", message: "Clipboard access failed — select and copy from the sheet." });
    }
  }

  function handleDownloadIcs() {
    const content = withOrigin(ics);
    const blob = new Blob([content], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = icsFilename;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleEmailSelf() {
    setStatus(null);
    const origin = typeof window !== "undefined" ? window.location.origin : undefined;
    startTransition(async () => {
      const result = await emailCallBriefingAction(roundId, origin);
      if (result.ok) {
        setStatus({ kind: "ok", message: `Emailed cheatsheet + links to ${result.data.deliveredTo}.` });
      } else {
        setStatus({ kind: "error", message: result.error });
      }
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" onClick={handleCopy} className="rounded border px-3 py-1">
        {copied ? "Copied!" : "Copy cheatsheet + link"}
      </button>
      <a
        href={googleCalendarUrl}
        target="_blank"
        rel="noreferrer"
        className="rounded border px-3 py-1 no-underline"
        title="Creates a private calendar event (zero guests) with your openers, cheatsheet, and link to notes/pre-work"
      >
        Add prep to Google Calendar
      </a>
      <button type="button" onClick={handleDownloadIcs} className="rounded border px-3 py-1">
        Download .ics
      </button>
      <button
        type="button"
        onClick={handleEmailSelf}
        disabled={pending}
        className="rounded border px-3 py-1 disabled:opacity-50"
        title="Emails this opener, cheatsheet, and notes link strictly to your own linked Gmail mailbox"
      >
        {pending ? "Emailing…" : "Email me cheatsheet"}
      </button>
      {status && (
        <span
          role="status"
          className={status.kind === "error" ? "text-xs text-theme-tier-red" : "text-xs text-theme-ok-fg"}
        >
          {status.message}
        </span>
      )}
    </div>
  );
}
