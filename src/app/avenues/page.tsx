import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { loadAccountsView } from "@/lib/accounts/registry";
import { readRawConfig } from "@/lib/config/save";
import { importAvenues, isEvent, kinds, listAvenues, saveAvenue, stages } from "@/lib/store/avenues";

export const dynamic = "force-dynamic";

async function save(form: FormData) {
  "use server";
  const input = Object.fromEntries([...form].filter(([key, value]) => !key.startsWith("$") && value !== ""));
  try {
    saveAvenue({
      ...input,
      title: String(input.title ?? ""),
      kind: input.kind as (typeof kinds)[number],
      months: Number(input.months ?? 1),
      revision: input.revision ? Number(input.revision) : undefined,
    });
  } catch {
    redirect("/avenues?error=save");
  }
  revalidatePath("/avenues");
  redirect("/avenues");
}

async function upload(form: FormData) {
  "use server";
  try {
    const file = form.get("starter");
    if (!(file instanceof File) || file.size > 1024 * 1024) throw Error("Invalid file");
    importAvenues(JSON.parse(await file.text()));
  } catch {
    redirect("/avenues?error=import");
  }
  redirect("/avenues");
}

async function Coverage() {
  try {
    const { health, offers, invalid } = await loadAccountsView(readRawConfig());
    return (
      <details className="rounded-lg border border-brand-border p-4">
        <summary className="cursor-pointer font-semibold">
          Account coverage · {health.length} registered · {offers.length} gaps
        </summary>
        <p>Review sign-in and capture evidence here. Add missing portals as board entries above.</p>
        {invalid.length > 0 && <p>{invalid.length} invalid account entries need review.</p>}
        {health.map((account) => (
          <p key={account.accountId} className="mt-2">
            <strong>{account.accountId}</strong> · {account.overall}
            {account.signals.map(
              (s) => " · " + [s.subject, s.kind, s.status, s.at].filter(Boolean).join(" "),
            )}
          </p>
        ))}
        {offers.map((o) => (
          <p key={o.platform}>
            {o.label} · missing account · {[...o.sourceIds, ...o.trackerIds].join(", ")}
          </p>
        ))}
      </details>
    );
  } catch {
    return <p>Account coverage unavailable. Check local configuration and sessions.</p>;
  }
}

type Entry = ReturnType<typeof listAvenues>[number];
const control = "mt-1 block w-full rounded border border-brand-border bg-brand-bg p-2 text-brand-text";
function Editor({ row, events }: { row?: Entry; events: Entry[] }) {
  return (
    <form action={save} className="mt-4 grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
      {row && (
        <>
          <input type="hidden" name="id" value={row.id} />
          <input type="hidden" name="revision" value={row.revision} />
        </>
      )}
      <label>
        Track
        <select name="kind" className={control} defaultValue={row?.kind}>
          {(row ? [row.kind] : kinds).map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
      </label>
      <label>
        Posting, person or topic
        <input required name="title" maxLength={300} defaultValue={row?.title} className={control} />
      </label>
      <label>
        Stage or RSVP
        <select name="stage" defaultValue={row?.stage} className={control}>
          {stages.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </label>
      {(
        [
          ["date", "Date or deadline", "date"],
          ["time", "Local time", "time"],
          ["venue", "Location or remote link", "text"],
          ["contact", "Contact", "text"],
          ["channel", "Channel or source", "text"],
          ["followUp", "Follow up", "date"],
        ] as const
      ).map(([key, label, type]) => (
        <label key={key}>
          {label}
          <input name={key} type={type} maxLength={300} className={control} defaultValue={row?.[key]} />
        </label>
      ))}
      {!row && (
        <label>
          Months including first (events only)
          <input className={control} name="months" type="number" min={1} max={24} defaultValue={1} />
        </label>
      )}
      {(!row || !isEvent(row.kind)) && (
        <label>
          Linked event (required for attendees)
          <select className={control} name="eventId" defaultValue={row?.eventId}>
            <option value="">None</option>
            {events.map((e) => (
              <option key={e.id} value={e.id}>
                {e.date} {e.time} · {e.title}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        Outreach, links or next steps
        <textarea className={control} name="notes" maxLength={4000} defaultValue={row?.notes} />
      </label>
      <button className="self-end rounded bg-brand-bg-elevated p-3 font-semibold ring-1 ring-brand-border">
        {row ? "Save changes" : "Add to planner"}
      </button>
    </form>
  );
}

/** Notes as typed, with web links clickable. */
function NoteText({ text }: { text: string }) {
  return text.split(/(https?:\/\/[^\s<>"]*[^\s<>".,;:!?)])/).map((part, i) =>
    i % 2 ? (
      <a key={i} href={part} target="_blank" rel="noreferrer" className="underline">
        {part}
      </a>
    ) : (
      part
    ),
  );
}

export default async function Avenues({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams;
  const rows = listAvenues();
  const events = rows.filter((r) => isEvent(r.kind));
  const groups = [
    ["Creator deals", rows.filter((r) => r.kind === "creator deal")],
    ["Monthly meetups & workshops", events],
    [
      "Community & channels",
      rows.filter((r) => ["attendee", "speaker", "sponsor", "channel", "networking"].includes(r.kind)),
    ],
    [
      "Teaching & training",
      rows.filter((r) =>
        [
          "adjunct",
          "guest lecture",
          "continuing education",
          "corporate training",
          "executive training",
          "grant",
        ].includes(r.kind),
      ),
    ],
    ["Board inventory", rows.filter((r) => r.kind === "board")],
  ] as const;
  return (
    <main className="mx-auto max-w-6xl space-y-6 p-5 text-brand-text">
      <h1 className="text-3xl font-semibold">Other Avenues</h1>
      <p>
        Plan creator deals, teaching, training and local events. Each month has its own guest list. Saving here sends no
        invitations.
      </p>
      <details>
        <summary className="cursor-pointer">Import starter list</summary>
        <form action={upload} className="my-3 flex flex-wrap gap-4">
          <label>
            Local JSON file (up to 1 MiB) <input type="file" required name="starter" accept=".json" />
          </label>
          <button className="underline">Import new entries</button>
        </form>
        Existing imports with the same track and title keep their edits.
      </details>
      {error === "import" && (
        <p role="alert">Check the file size and starter list format. No entries imported.</p>
      )}
      {error === "save" && (
        <p role="alert">
          Could not save. Check event dates, repeats and attendee links, then reopen the latest entry.
        </p>
      )}
      <details className="rounded-lg border border-brand-border p-4" open={!rows.length}>
        <summary className="cursor-pointer font-semibold">+ New entry</summary>
        <Editor events={events} />
      </details>
      {groups.map(([name, items]) => (
        <section key={name}>
          <h2 className="mb-2 text-lg font-semibold">
            {name} · {items.length}
          </h2>
          {!items.length && <p className="text-sm text-brand-text-dim">No entries yet</p>}
          {items.map((row) => {
            const parent = events.find((e) => e.id === row.eventId);
            const roster = rows.filter((r) => r.eventId === row.id);
            return (
              <details key={row.id + row.revision} className="break-words border-t border-brand-border py-3">
                <summary className="cursor-pointer">
                  {row.date} {row.time} <strong>{row.title}</strong> · {row.kind} · {row.stage}
                  {parent && " · " + parent.title + " " + parent.date}
                  {row.followUp && " · Follow up " + row.followUp}
                  {isEvent(row.kind) &&
                    " · " +
                      roster.filter((r) => r.kind === "attendee" && r.stage === "confirmed").length +
                      " confirmed"}
                </summary>
                {roster.map((r) => (
                  <p key={r.id}>
                    {r.kind} · {r.title} · {r.stage}
                  </p>
                ))}
                {row.notes && (
                  <p className="mt-2 whitespace-pre-wrap text-sm">
                    <NoteText text={row.notes} />
                  </p>
                )}
                <Editor row={row} events={events} />
              </details>
            );
          })}
        </section>
      ))}
      <Coverage />
    </main>
  );
}
