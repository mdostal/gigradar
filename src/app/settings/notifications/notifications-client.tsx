"use client";

// Settings → Notifications controls (PANT-4782).
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  effectiveSummaryTime, KIND_INFO, NOTIFICATION_KINDS, NOTIFICATION_MODES,
  type NotificationMode, type NotificationSettings,
} from "@/lib/notify/policy";
import { saveNotificationSettingsAction } from "./actions";

const INPUT = "rounded-md border border-theme-surface-border bg-theme-surface px-2 py-1 text-sm text-theme-text disabled:opacity-50";
const BUTTON = "rounded-md border border-theme-surface-border px-3 py-1 text-sm text-theme-text hover:bg-theme-surface-raised disabled:opacity-50";
const SECTION = "rounded-xl border border-theme-surface-border bg-theme-surface p-4";
const HEADING = "font-theme-heading text-lg font-semibold text-theme-text";
const MODE_LABEL: Record<NotificationMode, string> = { on: "On", summary: "Summary only", off: "Off" };

function Row({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-wrap items-center justify-between gap-2 py-2">
      <span className="min-w-0 max-w-[60ch]">
        <span className="block text-sm font-medium text-theme-text">{label}</span>
        <span className="block text-sm text-theme-text-dim">{hint}</span>
      </span>
      {children}
    </label>
  );
}

export function NotificationSettingsForm({ settings }: { settings: NotificationSettings }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [draft, setDraft] = useState(settings);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  function change(part: Partial<NotificationSettings>) {
    setDraft((current) => ({ ...current, ...part }));
    setNote(null);
  }
  const changeQuiet = (part: Partial<NotificationSettings["quietHours"]>) => change({ quietHours: { ...draft.quietHours, ...part } });
  const number = (key: "maxPerDay" | "sourceDownAfterHours" | "callLeadMinutes", min: number, max: number) => (
    <input
      type="number" required min={min} max={max} className={`${INPUT} w-24`}
      value={Number.isNaN(draft[key]) ? "" : draft[key]}
      onChange={(e) => change({ [key]: e.target.valueAsNumber })}
    />
  );
  const summaryAt = effectiveSummaryTime(draft);

  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        startTransition(async () => {
          const result = await saveNotificationSettingsAction(draft);
          setNote(result.ok ? { ok: true, text: "Saved." } : { ok: false, text: result.error });
          if (result.ok) router.refresh();
        });
      }}
    >
      <section aria-labelledby="notification-kinds" className={SECTION}>
        <h2 id="notification-kinds" className={HEADING}>What you hear about</h2>
        <p className="mt-1 max-w-[68ch] text-sm text-theme-text-dim">
          On shows a popup. Summary only adds a line to the daily summary. Problems stay on the Issues page whatever you choose here.
        </p>
        <ul className="mt-2 divide-y divide-theme-surface-border">
          {NOTIFICATION_KINDS.map((kind) => (
            <li key={kind} data-kind={kind}>
              <Row label={KIND_INFO[kind].label} hint={KIND_INFO[kind].hint}>
                <select
                  className={INPUT} value={draft.kinds[kind]}
                  onChange={(e) => change({ kinds: { ...draft.kinds, [kind]: e.target.value as NotificationMode } })}
                >
                  {NOTIFICATION_MODES.map((mode) => <option key={mode} value={mode}>{MODE_LABEL[mode]}</option>)}
                </select>
              </Row>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="notification-times" className={SECTION}>
        <h2 id="notification-times" className={HEADING}>When and how often</h2>
        <div className="mt-2 divide-y divide-theme-surface-border">
          <Row label="Quiet hours" hint="No popups in this time. What happens in it goes in the next summary.">
            <input type="checkbox" checked={draft.quietHours.enabled} onChange={(e) => changeQuiet({ enabled: e.target.checked })} />
          </Row>
          <Row label="Quiet hours start" hint="They may run past midnight.">
            <input type="time" required className={INPUT} disabled={!draft.quietHours.enabled} value={draft.quietHours.start} onChange={(e) => changeQuiet({ start: e.target.value })} />
          </Row>
          <Row label="Quiet hours end" hint="Popups are allowed again from this time.">
            <input type="time" required className={INPUT} disabled={!draft.quietHours.enabled} value={draft.quietHours.end} onChange={(e) => changeQuiet({ end: e.target.value })} />
          </Row>
          <Row label="Calls in quiet hours" hint="Still show a popup when a call is about to start.">
            <input type="checkbox" disabled={!draft.quietHours.enabled} checked={draft.callsInQuietHours} onChange={(e) => change({ callsInQuietHours: e.target.checked })} />
          </Row>
          <Row label="Most popups in a day" hint="The rest go in the summary. Calls about to start always come through.">{number("maxPerDay", 0, 50)}</Row>
          <Row
            label="Daily summary"
            hint={summaryAt === draft.summaryTime ? "One popup, only on days when it holds something." : `This falls in your quiet hours, so it comes at ${summaryAt}.`}
          >
            <input type="time" required className={INPUT} value={draft.summaryTime} onChange={(e) => change({ summaryTime: e.target.value })} />
          </Row>
          <Row label="Hours before a failing source is reported" hint="It keeps retrying by itself until then. You are told once.">{number("sourceDownAfterHours", 1, 336)}</Row>
          <Row label="Minutes before a call" hint="When the popup for a call comes.">{number("callLeadMinutes", 1, 240)}</Row>
        </div>
      </section>

      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className={BUTTON} disabled={isPending}>{isPending ? "Saving…" : "Save"}</button>
        {note && <p role="status" className={`text-sm ${note.ok ? "text-theme-tier-green" : "text-theme-tier-red"}`}>{note.text}</p>}
      </div>
    </form>
  );
}
