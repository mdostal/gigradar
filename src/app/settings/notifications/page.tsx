// Settings → Notifications (PANT-4782): what may interrupt the person, when,
// and what they were told lately. The daily summary opens #recent.
import Link from "next/link";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";
import { formatInZone } from "@/lib/apply/zoned-time";
import { ownerTimeZone } from "@/lib/config/owner-zone";
import { peekRawConfig } from "@/lib/config/save";
import { listNotificationEvents, type NotificationEvent } from "@/lib/notify/events";
import { notificationSettings } from "@/lib/notify/policy";
import { NotificationSettingsForm } from "./notifications-client";

export const dynamic = "force-dynamic";

function outcomeText({ outcome, reason }: NotificationEvent): string {
  if (outcome === "popup") return "Popup";
  if (outcome === "off") return "Not told (off)";
  if (outcome === "pending") return "Waiting";
  if (reason === "quiet-hours") return "Summary (quiet hours)";
  if (reason === "daily-maximum") return "Summary (daily maximum reached)";
  return "Summary";
}

export default function NotificationsPage() {
  let raw: Record<string, unknown> = {};
  let problem = false;
  try {
    raw = peekRawConfig();
  } catch {
    problem = true;
  }
  const settings = notificationSettings(raw as Parameters<typeof notificationSettings>[0]);
  const zone = ownerTimeZone();
  const events = listNotificationEvents({ limit: 50 });

  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-6 p-4 sm:p-6">
      <RenderedProfileMarker />
      <header>
        <p className="text-sm text-theme-text-dim">
          <Link className="underline hover:text-theme-text" href="/settings">Settings</Link> / Notifications
        </p>
        <h1 className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">Notifications</h1>
        <p className="mt-1 max-w-[68ch] text-sm text-theme-text-dim">
          Popups are for what you must do or want to know now. Everything else goes in one daily summary. Times are in {zone.replaceAll("_", " ")}.
        </p>
      </header>

      {problem && (
        <p role="alert" className="rounded-xl border border-theme-err-border bg-theme-err-bg p-3 text-sm text-theme-err-fg">
          Your settings file can&apos;t be read, so this page shows the defaults.
        </p>
      )}

      <NotificationSettingsForm settings={settings} />

      <section id="recent" aria-labelledby="recent-heading" className="rounded-xl border border-theme-surface-border bg-theme-surface p-4">
        <h2 id="recent-heading" className="font-theme-heading text-lg font-semibold text-theme-text">Recent</h2>
        {events.length === 0 ? (
          <p className="mt-1 text-sm text-theme-text-dim">Nothing yet.</p>
        ) : (
          <ul className="mt-2 divide-y divide-theme-surface-border">
            {events.map((event) => (
              <li key={event.id} data-outcome={event.outcome} className="flex flex-wrap items-start justify-between gap-2 py-3">
                <div className="min-w-0 max-w-[68ch]">
                  <p className="text-sm font-medium text-theme-text">{event.title}</p>
                  <p className="text-sm text-theme-text-dim">{event.body}</p>
                  <p className="mt-1 text-xs text-theme-text-dim">{formatInZone(event.createdAt, zone)} · {outcomeText(event)}</p>
                </div>
                <Link className="text-sm text-theme-text underline" href={event.page}>{event.action}</Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
