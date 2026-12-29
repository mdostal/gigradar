// The In person tab (#727): local events from found to followed up. Every
// action is a visible button posting a plain form; nothing here signs up,
// pays or sends anything.
import Link from "next/link";
import { formatInZone, utcToZonedTime } from "@/lib/apply/zoned-time";
import { ownerTimeZone } from "@/lib/config/owner-zone";
import { readInPersonSettings } from "@/lib/in-person/settings";
import { fairOpenings, type FairEmployer } from "@/lib/in-person/openings";
import { inPersonView, type ListedEvent } from "@/lib/in-person/view";
import { inPersonResults, listNetworkingGroups, type InPersonEvent } from "@/lib/store/in-person";
import { NETWORKING_OUTCOMES } from "@/lib/store/networking";
import {
  addEventAction, addPersonMetAction, deleteGroupAction, editEventAction, importEventsAction, removePersonAction, saveGroupAction,
  saveSettingsAction, setFollowUpAction, setStageAction,
} from "./actions";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

export const dynamic = "force-dynamic";

const control = "mt-1 block w-full rounded border border-brand-border bg-brand-bg p-2 text-brand-text";
const button = "rounded-md border border-brand-border bg-brand-bg-elevated px-3 py-2 text-sm font-medium text-brand-text hover:border-brand-accent motion-reduce:transition-none";
const primary = "rounded-md border border-brand-accent bg-brand-accent px-3 py-2 text-sm font-medium text-theme-accent-ink hover:opacity-90 motion-reduce:transition-none";
const card = "rounded-lg border border-brand-border bg-brand-bg-elevated p-4";
const STAGE_LABEL: Record<InPersonEvent["stage"], string> = {
  found: "Found", going: "Going", went: "Went", "followed-up": "Followed up", passed: "Passed",
};

const when = (event: InPersonEvent, zone: string) => event.dateKnown
  ? formatInZone(event.startsAt, event.timeZone ?? zone) : "Date not known yet";
const mapLink = (event: InPersonEvent) => {
  const place = [event.venue, event.address].filter(Boolean).join(", ");
  return place ? `https://www.openstreetmap.org/search?query=${encodeURIComponent(place)}` : null;
};
const dateValue = (instant: string | null, zone: string) => instant ? utcToZonedTime(instant, zone).slice(0, 10) : "";

function Facts({ event, zone }: { event: InPersonEvent & Partial<Pick<ListedEvent, "distanceNote">>; zone: string }) {
  const map = mapLink(event);
  return (
    <dl className="mt-2 grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
      <dt className="text-brand-text-dim">When</dt>
      <dd>{when(event, zone)}{event.timeZone && event.timeZone !== zone && event.dateKnown && <> · your time {formatInZone(event.startsAt, zone)}</>}</dd>
      <dt className="text-brand-text-dim">Where</dt>
      <dd>
        {[event.venue, event.address].filter(Boolean).join(", ") || "Place not known yet"}
        {map && <> · <a className="underline" href={map} target="_blank" rel="noreferrer">Map</a></>}
      </dd>
      {event.organizer && <><dt className="text-brand-text-dim">Organizer</dt><dd>{event.organizer}</dd></>}
      <dt className="text-brand-text-dim">Cost</dt>
      <dd>
        {event.cost || (event.paid ? "Paid" : "Not stated")}
        {event.paid && <span className="ml-2 rounded bg-brand-yellow/20 px-1.5 py-0.5 text-xs font-semibold">Paid · not booked by GigRadar</span>}
      </dd>
      {event.groupName && <><dt className="text-brand-text-dim">Group</dt><dd>{event.groupName}</dd></>}
      {event.distanceNote && <><dt className="text-brand-text-dim">Distance</dt><dd>{event.distanceNote}</dd></>}
    </dl>
  );
}

function StageButtons({ event }: { event: InPersonEvent }) {
  const next: Array<[InPersonEvent["stage"], string]> = event.stage === "found" ? [["going", "I'm going"]]
    : event.stage === "going" ? [["went", "I went"], ["found", "Not going after all"]]
      : event.stage === "passed" ? [["found", "Back to Found"]]
        : event.stage === "followed-up" ? [["went", "Reopen follow-up"]] : [];
  return (
    <div className="mt-3 flex flex-wrap items-end gap-2">
      {next.map(([stage, label]) => (
        <form key={stage} action={setStageAction}>
          <input type="hidden" name="id" value={event.id} />
          <input type="hidden" name="stage" value={stage} />
          <button className={stage === "going" || stage === "went" ? primary : button}>{label}</button>
        </form>
      ))}
      {event.signUpUrl && (
        <a className={button} href={event.signUpUrl} target="_blank" rel="noreferrer">Open sign-up page</a>
      )}
      {event.dateKnown && !event.fromCalendar && event.stage !== "passed" && (
        <a className={button} href={`/in-person/${event.id}/ics`} download>Add to calendar</a>
      )}
      {event.fromCalendar && <span className="self-center text-xs text-brand-text-dim">Already in your calendar</span>}
      {event.stage !== "passed" && event.stage !== "followed-up" && (
        <details className="w-full sm:w-auto">
          <summary className={`${button} inline-block cursor-pointer list-none`}>Pass…</summary>
          <form action={setStageAction} className="mt-2 flex flex-wrap items-end gap-2">
            <input type="hidden" name="id" value={event.id} />
            <input type="hidden" name="stage" value="passed" />
            <label className="text-sm">Why not
              <input required name="reason" maxLength={500} className={control} placeholder="Too far, clashes, not my topic…" />
            </label>
            <button className={button}>Pass on it</button>
          </form>
        </details>
      )}
    </div>
  );
}

function EventFields({ event, zone }: { event?: InPersonEvent; zone: string }) {
  const eventZone = event?.timeZone ?? zone;
  return (
    <>
      <label className="text-sm sm:col-span-2">Title
        <input required name="title" maxLength={250} defaultValue={event?.title} className={control} />
      </label>
      <label className="text-sm">Starts (local time)
        <input required={!event} name="startsAt" type="datetime-local" className={control}
          defaultValue={event?.dateKnown ? utcToZonedTime(event.startsAt, eventZone) : undefined} />
      </label>
      <label className="text-sm">Ends (optional)
        <input name="endsAt" type="datetime-local" className={control}
          defaultValue={event?.endsAt ? utcToZonedTime(event.endsAt, eventZone) : undefined} />
      </label>
      <label className="text-sm">Time zone
        <input name="timeZone" maxLength={64} defaultValue={eventZone} className={control} />
      </label>
      <label className="text-sm">Sign-up link
        <input name="url" type="url" maxLength={2000} defaultValue={event?.signUpUrl ?? undefined} className={control} placeholder="https://" />
      </label>
      <label className="text-sm">Venue
        <input name="venue" maxLength={500} defaultValue={event?.venue ?? undefined} className={control} />
      </label>
      <label className="text-sm">Address or city
        <input name="address" maxLength={500} defaultValue={event?.address ?? undefined} className={control} />
      </label>
      <label className="text-sm">Organizer
        <input name="organizer" maxLength={500} defaultValue={event?.organizer ?? undefined} className={control} />
      </label>
      <label className="text-sm">Cost
        <input name="cost" maxLength={500} defaultValue={event?.cost ?? undefined} className={control} placeholder="Free, 15 EUR…" />
      </label>
      <label className="text-sm">Group
        <input name="groupName" maxLength={500} defaultValue={event?.groupName ?? undefined} className={control} />
      </label>
      <label className="flex items-center gap-2 self-end text-sm">
        <input name="paid" type="checkbox" defaultChecked={event?.paid} className="h-5 w-5" /> Paid event
      </label>
      <label className="flex items-center gap-2 self-end text-sm">
        <input name="careerFair" type="checkbox" defaultChecked={event?.kind === "career-fair"} className="h-5 w-5" /> Career fair or hiring event
      </label>
      <label className="text-sm sm:col-span-2">Employers attending (comma separated, for a career fair)
        <input name="employers" maxLength={4000} defaultValue={event?.employers.join(", ")} className={control} />
      </label>
      <label className="text-sm sm:col-span-2">Notes
        <textarea name="notes" maxLength={4000} defaultValue={event?.notes ?? undefined} className={control} />
      </label>
    </>
  );
}

function Employers({ employers }: { employers: FairEmployer[] }) {
  const hiring = employers.filter((employer) => employer.openings.length);
  return (
    <div className="mt-2 text-sm">
      <p><span className="text-brand-text-dim">Employers attending:</span> {employers.map((employer) => employer.name).join(", ")}</p>
      {hiring.length > 0 ? (
        <ul className="mt-1 list-inside list-disc">
          {hiring.map((employer) => (
            <li key={employer.name}>{employer.name}: {employer.openings.map((opening, i) => (
              <span key={opening.key}>{i > 0 && ", "}<Link className="underline" href={`/gigs/${encodeURIComponent(opening.key)}`}>{opening.title}</Link></span>
            ))}</li>
          ))}
        </ul>
      ) : <p className="text-brand-text-dim">No local openings stored for these employers yet.</p>}
    </div>
  );
}

function EventCard({ event, zone, employers, children }: {
  event: ListedEvent | InPersonEvent; zone: string; employers?: Map<number, FairEmployer[]>; children?: React.ReactNode;
}) {
  const clashes = "clashes" in event ? event.clashes : [];
  const attending = employers?.get(event.id) ?? [];
  return (
    <article className={card}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="break-words text-lg font-semibold">{event.title}</h3>
        <span className="flex gap-1">
          {event.kind === "career-fair" && <span className="rounded-full border border-brand-accent px-2 py-0.5 text-xs">Career fair</span>}
          <span className="rounded-full border border-brand-border px-2 py-0.5 text-xs">{STAGE_LABEL[event.stage]}</span>
        </span>
      </div>
      <Facts event={event} zone={zone} />
      {attending.length > 0 && <Employers employers={attending} />}
      {clashes.length > 0 && (
        <p className="mt-2 text-sm text-brand-red" role="note">
          Clashes with {clashes.map((clash) => `${clash.title} (${formatInZone(clash.startsAt, zone)})`).join("; ")}
        </p>
      )}
      {event.checkReason && <p className="mt-2 text-sm text-brand-text-dim">{event.checkReason}</p>}
      {event.passReason && <p className="mt-2 text-sm text-brand-text-dim">Passed: {event.passReason}</p>}
      <StageButtons event={event} />
      {children}
      <details className="mt-3">
        <summary className="cursor-pointer text-sm underline">Edit details</summary>
        <form action={editEventAction} className="mt-2 grid gap-3 sm:grid-cols-2">
          <input type="hidden" name="id" value={event.id} />
          <EventFields event={event} zone={zone} />
          <button className={`${button} sm:col-span-2 sm:justify-self-start`}>Save details</button>
        </form>
      </details>
      {event.history.length > 0 && (
        <details className="mt-2 text-sm">
          <summary className="cursor-pointer text-brand-text-dim">History</summary>
          <ol className="mt-1 list-inside list-decimal">
            {event.history.map((change, i) => (
              <li key={i}>{STAGE_LABEL[change.stage as InPersonEvent["stage"]] ?? change.stage} · {formatInZone(change.at, zone)} · by {change.by}{change.note ? ` · ${change.note}` : ""}</li>
            ))}
          </ol>
        </details>
      )}
    </article>
  );
}

function AfterForm({ event, zone }: { event: InPersonEvent; zone: string }) {
  return (
    <div className="mt-3 space-y-3 border-t border-brand-border pt-3">
      <h4 className="font-semibold">Who did you meet?</h4>
      {event.people.length > 0 && (
        <ul className="space-y-2 text-sm">
          {event.people.map((person) => (
            <li key={person.id} className="flex flex-wrap items-baseline gap-2">
              <Link className="font-medium underline" href={`/inbox/people/${person.id}`}>{person.name}</Link>
              {person.note && <span>· {person.note}</span>}
              {person.promised && <span className="text-brand-text-dim">· Promised: {person.promised}</span>}
              <form action={removePersonAction}>
                <input type="hidden" name="id" value={event.id} />
                <input type="hidden" name="personId" value={person.id} />
                <button className="text-xs underline">Remove from event</button>
              </form>
            </li>
          ))}
        </ul>
      )}
      <form action={addPersonMetAction} className="grid gap-2 sm:grid-cols-2">
        <input type="hidden" name="id" value={event.id} />
        <label className="text-sm">Name<input required name="name" maxLength={200} className={control} /></label>
        <label className="text-sm">Email (optional)<input name="email" type="email" maxLength={320} className={control} /></label>
        <label className="text-sm">Note on them<input name="note" maxLength={500} className={control} /></label>
        <label className="text-sm">What you promised<input name="promised" maxLength={500} className={control} /></label>
        <button className={`${button} sm:col-span-2 sm:justify-self-start`}>Save person</button>
      </form>
      <div className="flex flex-wrap items-end gap-2">
        <form action={setFollowUpAction} className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="id" value={event.id} />
          <label className="text-sm">Follow up on
            <input name="followUpAt" type="date" defaultValue={dateValue(event.followUpAt, zone)} className={control} />
          </label>
          <button className={button}>Save date</button>
        </form>
        <form action={setStageAction} className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="id" value={event.id} />
          <input type="hidden" name="stage" value="followed-up" />
          <label className="text-sm">What came of it
            <select name="outcome" defaultValue="met" className={control}>
              {NETWORKING_OUTCOMES.map((outcome) => <option key={outcome} value={outcome}>{
                { met: "Met, nothing yet", "no-reply": "No reply", lead: "A call or client", application: "An application" }[outcome]
              }</option>)}
            </select>
          </label>
          <button className={primary}>Mark followed up</button>
        </form>
      </div>
      <p className="text-xs text-brand-text-dim">GigRadar does not send follow-ups from here. Write to them yourself or through an approved outreach draft.</p>
    </div>
  );
}

export default async function InPersonPage({ searchParams }: { searchParams: Promise<{ error?: string; saved?: string }> }) {
  const { error, saved } = await searchParams;
  const zone = ownerTimeZone();
  const settings = readInPersonSettings();
  const now = Date.now();
  const view = inPersonView({ now, settings });
  const shown = [...(view.nextUp ? [view.nextUp] : []), ...view.comingUp, ...view.elsewhere, ...view.after, ...view.check, ...view.past];
  const employers = fairOpenings(shown.filter((event) => event.kind === "career-fair"),
    { home: settings.home, radiusMiles: settings.radiusMiles });
  const groups = listNetworkingGroups({ now });
  const results = inPersonResults({ now });
  const dayLabel = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long", month: "long", day: "numeric" });
  const byDay = new Map<string, ListedEvent[]>();
  for (const event of view.comingUp) {
    const key = dayLabel.format(new Date(event.startsAt));
    byDay.set(key, [...(byDay.get(key) ?? []), event]);
  }
  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-5xl space-y-8 p-4 text-brand-text sm:p-5">
        <div className="space-y-1">
          <h1 className="text-3xl font-semibold">In person</h1>
          <p className="text-sm text-brand-text-dim">
            Local events and career fairs from found to followed up. Nothing is signed up for, paid or sent from here.
            {view.thisMonth.goal != null && <> This month: {view.thisMonth.going} of {view.thisMonth.goal} events.</>}
          </p>
        </div>
        {error && <p role="alert" className="rounded border border-brand-red p-3 text-sm">{error}</p>}
        {saved && <p role="status" className="rounded border border-brand-border p-3 text-sm">{saved}</p>}

        <details className={card}>
          <summary className="cursor-pointer font-semibold">+ Add an event</summary>
          <p className="mt-2 text-sm text-brand-text-dim">Paste the link and fill in what the page says. The same event added twice stays one row.</p>
          <form action={addEventAction} className="mt-3 grid gap-3 sm:grid-cols-2">
            <EventFields zone={zone} />
            <button className={`${primary} sm:col-span-2 sm:justify-self-start`}>Add event</button>
          </form>
        </details>

        <details className={card}>
          <summary className="cursor-pointer font-semibold">+ Import from a calendar feed or event page</summary>
          <p className="mt-2 text-sm text-brand-text-dim">
            Paste a community calendar feed (.ics text), or the page source of an event page you have open. gigradar fetches nothing and signs up for nothing.
          </p>
          <form action={importEventsAction} className="mt-3 grid gap-3">
            <fieldset className="flex flex-wrap gap-4 text-sm">
              <legend className="sr-only">What you are pasting</legend>
              <label className="flex items-center gap-2"><input type="radio" name="format" value="ics" defaultChecked /> Calendar feed (.ics)</label>
              <label className="flex items-center gap-2"><input type="radio" name="format" value="page" /> Event page source</label>
            </fieldset>
            <label className="text-sm">Feed or page address
              <input name="sourceUrl" required maxLength={2000} placeholder="https://" className={control} />
            </label>
            <label className="text-sm">Pasted text
              <textarea name="text" required rows={6} className={`${control} font-mono text-xs`} />
            </label>
            <button className={`${primary} justify-self-start`}>Import events</button>
          </form>
        </details>

        <section aria-labelledby="next-up" className="space-y-2">
          <h2 id="next-up" className="text-xl font-semibold">Next up</h2>
          {view.nextUp ? (
            <EventCard event={view.nextUp} zone={zone} employers={employers}>
              <p className="mt-3 rounded bg-brand-accent/10 p-2 text-sm"><strong>Now:</strong> {view.nextUp.nextAction}</p>
            </EventCard>
          ) : <p className="text-sm text-brand-text-dim">Nothing coming up. Add an event above.</p>}
        </section>

        <section aria-labelledby="coming-up" className="space-y-3">
          <h2 id="coming-up" className="text-xl font-semibold">Coming up</h2>
          {!view.comingUp.length && <p className="text-sm text-brand-text-dim">No events with a date and place ahead.</p>}
          {[...byDay].map(([label, events]) => (
            <div key={label} className="space-y-2">
              <h3 className="text-sm font-semibold uppercase tracking-wide text-brand-text-dim">{label}</h3>
              {events.map((event) => (
                <EventCard key={event.id} event={event} zone={zone} employers={employers}>
                  {event.placeLabel && <p className="mt-2 text-xs text-brand-text-dim">In {event.placeLabel}</p>}
                </EventCard>
              ))}
            </div>
          ))}
          <p className="text-xs text-brand-text-dim">Clashes are checked against your other Going events, interview rounds and GigRadar calendar holds. Your full calendar is not read yet.</p>
          {view.elsewhere.length > 0 && (
            <details className={card}>
              <summary className="cursor-pointer font-semibold">Elsewhere ({view.elsewhere.length}): {settings.radiusMiles !== undefined ? `beyond your ${settings.radiusMiles} mi radius, or ` : ""}not in your area or travel cities</summary>
              <div className="mt-3 space-y-2">{view.elsewhere.map((event) => <EventCard key={event.id} event={event} zone={zone} employers={employers} />)}</div>
            </details>
          )}
        </section>

        <section aria-labelledby="after" className="space-y-2">
          <h2 id="after" className="text-xl font-semibold">After</h2>
          {!view.after.length && <p className="text-sm text-brand-text-dim">No events waiting for who you met.</p>}
          {view.after.map((event) => (
            <EventCard key={event.id} event={event} zone={zone} employers={employers}><AfterForm event={event} zone={zone} /></EventCard>
          ))}
        </section>

        {view.check.length > 0 && (
          <section aria-labelledby="check" className="space-y-2">
            <h2 id="check" className="text-xl font-semibold">Check this ({view.check.length})</h2>
            <p className="text-sm text-brand-text-dim">An event needs a date and a place. These came without one; fill them in under Edit details, or pass.</p>
            {view.check.map((event) => <EventCard key={event.id} event={event} zone={zone} employers={employers} />)}
          </section>
        )}

        <section aria-labelledby="groups" className="space-y-2">
          <h2 id="groups" className="text-xl font-semibold">Groups</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            {groups.map((group) => (
              <div key={group.id} className={card}>
                <h3 className="font-semibold">{group.url ? <a className="underline" href={group.url} target="_blank" rel="noreferrer">{group.name}</a> : group.name}</h3>
                <p className="text-sm">{group.schedule ?? "No usual schedule noted"}</p>
                <p className="text-sm text-brand-text-dim">
                  Last attended: {group.lastAttended ? `${group.lastAttended.title}, ${formatInZone(group.lastAttended.startsAt, zone)}` : "none yet"}
                </p>
                {group.next && <p className="text-sm text-brand-text-dim">Next: {group.next.title}, {formatInZone(group.next.startsAt, zone)}</p>}
                <details className="mt-2">
                  <summary className="cursor-pointer text-sm underline">Edit group</summary>
                  <form action={saveGroupAction} className="mt-2 grid gap-2">
                    <input type="hidden" name="id" value={group.id} />
                    <label className="text-sm">Name<input required name="name" maxLength={200} defaultValue={group.name} className={control} /></label>
                    <label className="text-sm">Link<input name="url" type="url" defaultValue={group.url ?? undefined} className={control} /></label>
                    <label className="text-sm">Usual schedule<input name="schedule" maxLength={300} defaultValue={group.schedule ?? undefined} className={control} /></label>
                    <label className="text-sm">Notes<textarea name="notes" maxLength={2000} defaultValue={group.notes ?? undefined} className={control} /></label>
                    <button className={`${button} justify-self-start`}>Save group</button>
                  </form>
                  <form action={deleteGroupAction} className="mt-2">
                    <input type="hidden" name="id" value={group.id} />
                    <button className="text-sm underline">Remove group</button>
                  </form>
                </details>
              </div>
            ))}
          </div>
          <details className={card}>
            <summary className="cursor-pointer font-semibold">+ Add a group</summary>
            <form action={saveGroupAction} className="mt-2 grid gap-2 sm:grid-cols-2">
              <label className="text-sm">Name<input required name="name" maxLength={200} className={control} /></label>
              <label className="text-sm">Link<input name="url" type="url" className={control} placeholder="https://" /></label>
              <label className="text-sm">Usual schedule<input name="schedule" maxLength={300} className={control} placeholder="First Tuesday, 18:30" /></label>
              <label className="text-sm">Notes<input name="notes" maxLength={2000} className={control} /></label>
              <button className={`${button} sm:col-span-2 sm:justify-self-start`}>Add group</button>
            </form>
            <p className="mt-2 text-xs text-brand-text-dim">Set an event&apos;s Group to the same name to count it as attended here.</p>
          </details>
        </section>

        <section aria-labelledby="results" className="space-y-2">
          <h2 id="results" className="text-xl font-semibold">Results</h2>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {([["Events attended", results.attended], ["People met", results.peopleMet], ["Follow-ups done", results.followUpsDone],
              ["Follow-ups due", results.followUpsDue]] as const).map(([label, value]) => (
              <div key={label} className={card}><dt className="text-sm text-brand-text-dim">{label}</dt><dd className="text-2xl font-semibold">{value}</dd></div>
            ))}
          </dl>
          {results.leads.length > 0 ? (
            <ul className="list-inside list-disc text-sm">
              {results.leads.map((lead) => (
                <li key={lead.id}>{lead.title}: {lead.outcome === "lead" ? "a call or client" : "an application"}
                  {lead.gigKey && <> · <Link className="underline" href={`/gigs/${encodeURIComponent(lead.gigKey)}`}>gig</Link></>}</li>
              ))}
            </ul>
          ) : <p className="text-sm text-brand-text-dim">No call, gig or client from an event yet.</p>}
          {view.past.length > 0 && (
            <details className={card}>
              <summary className="cursor-pointer font-semibold">Past and passed ({view.past.length})</summary>
              <div className="mt-3 space-y-2">{view.past.map((event) => <EventCard key={event.id} event={event} zone={zone} employers={employers} />)}</div>
            </details>
          )}
        </section>

        <section aria-labelledby="settings" className={card}>
          <h2 id="settings" className="text-xl font-semibold">Settings</h2>
          <form action={saveSettingsAction} className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="text-sm">Your area<input name="area" maxLength={200} defaultValue={settings.area} className={control} placeholder="City or region" /></label>
            <label className="text-sm">Travel cities (comma separated)<input name="travelCities" defaultValue={settings.travelCities?.join(", ")} className={control} /></label>
            <label className="text-sm">Topics (comma separated)<input name="topics" defaultValue={settings.topics?.join(", ")} className={control} /></label>
            <label className="text-sm">Events per month<input name="eventsPerMonth" type="number" min={0} max={60} defaultValue={settings.eventsPerMonth} className={control} /></label>
            <label className="text-sm">Radius in miles (blank: your groups&apos; widest radius{settings.radiusSource === "groups" ? `, now ${settings.radiusMiles} mi` : ""})
              <input name="radiusMiles" type="number" min={1} max={500} defaultValue={settings.radiusSource === "in-person" ? settings.radiusMiles : undefined} className={control} />
            </label>
            {!settings.home && <p className="text-xs text-brand-text-dim sm:col-span-2">Set a home base in your profile to measure how far events are.</p>}
            <button className={`${button} sm:col-span-2 sm:justify-self-start`}>Save settings</button>
          </form>
        </section>
      </main>
    </>
  );
}
