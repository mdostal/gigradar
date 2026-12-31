// Two for today (PANT-4817, docs/two-for-today.md): the people to write to
// first today, who to write to next, and who is waiting. Every action is a
// visible button posting a plain form; nothing here sends a message.
import type { ReactNode } from "react";
import Link from "next/link";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";
import { utcToZonedTime } from "@/lib/apply/zoned-time";
import { listApplications } from "@/lib/store/applications";
import { getGig } from "@/lib/store/gigs";
import { listPeople } from "@/lib/store/people";
import { getEvent, heldBy, listRequests, listRunnersUp } from "@/lib/store/two-today";
import { twoTodayContext } from "@/lib/two-today/context";
import { givenContacts, nextContacts, type DoorContact } from "@/lib/two-today/door";
import { waitsForAnswer } from "@/lib/two-today/flow";
import { results, type ResultRow } from "@/lib/two-today/results";
import { weeklyRoom, type TwoContext } from "@/lib/two-today/room";
import { addDays, localDay } from "@/lib/two-today/working-days";
import { addForApplicationAction, otherSenderAction, pickAction, sayNoAction, takeBackAction } from "./actions";
import { button, card, check, control, dayWords, FirstCard, heading, link, NextCard, primary, WaitingRow } from "./parts";
import { SettingsForm } from "./settings";

export const dynamic = "force-dynamic";

const part = "rounded-lg border border-brand-border bg-brand-bg-elevated";
const summary = "cursor-pointer p-4 font-medium";
/** How long somebody who got the last message stays in the waiting list. */
const SHOW_DAYS = 60;

function Room({ ctx }: { ctx: TwoContext }) {
  const room = weeklyRoom(ctx);
  const names = { daily: "Daily two", application: "Applications", held: "Held back" } as const;
  return (
    <details className={part}>
      <summary className={summary}>Requests this week: {room.used} of {room.total} used</summary>
      <div className="space-y-4 px-4 pb-4 text-sm">
        <table className="w-full max-w-md text-left">
          <thead><tr className="text-brand-text-dim"><th className="py-1 font-normal">For</th><th className="font-normal">Share</th><th className="font-normal">Used</th><th className="font-normal">Left</th></tr></thead>
          <tbody>{(Object.keys(names) as Array<keyof typeof names>).map((key) => (
            <tr key={key} className="border-t border-brand-border tabular-nums"><th className="py-1 font-normal">{names[key]}</th><td>{room.shares[key].share}</td><td>{room.shares[key].used}</td><td>{room.shares[key].left}</td></tr>
          ))}</tbody>
        </table>
        {room.others.length > 0 && <p>Other senders on this account: {room.others.map((other) => `${other.sender} ${other.requests}`).join(", ")}.</p>}
        <form action={otherSenderAction} className="flex flex-wrap items-end gap-2">
          <label>Another sender<input className={control} name="sender" maxLength={120} required /></label>
          <label>Requests it sent this week<input className={control} type="number" name="requests" min={0} max={500} required /></label>
          <button className={button}>Count these</button>
        </form>
      </div>
    </details>
  );
}

function ForApplication({ ctx }: { ctx: TwoContext }) {
  const people = listPeople({}, ctx);
  const applications = listApplications(ctx).flatMap(({ gigKey }) => {
    const gig = getGig(gigKey, ctx);
    return gig ? [{ gigKey, label: `${gig.title}${gig.company ? `, ${gig.company}` : ""}` }] : [];
  });
  return (
    <details className={part}>
      <summary className={summary}>Connect with somebody for an application</summary>
      <div className="px-4 pb-4 text-sm">
        {people.length === 0 || applications.length === 0
          ? <p>{people.length === 0 ? "No people are saved yet." : "No applications are saved yet."}</p>
          : <form action={addForApplicationAction} className="grid gap-3 sm:grid-cols-2">
              <label>Person<select className={control} name="personId" required defaultValue=""><option value="" disabled>Choose a person</option>
                {people.map((person) => <option key={person.id} value={person.id}>{[person.name, person.role, person.company?.name].filter(Boolean).join(", ")}</option>)}</select></label>
              <label>Application<select className={control} name="gigKey" required defaultValue=""><option value="" disabled>Choose an application</option>
                {applications.map((item) => <option key={item.gigKey} value={item.gigKey}>{item.label}</option>)}</select></label>
              <label className="flex items-center gap-2 max-sm:min-h-11 sm:col-span-2"><input className={check} type="checkbox" name="held" /> Use the requests held back, not the share for applications</label>
              <div><button className={button}>Add this person</button></div>
            </form>}
      </div>
    </details>
  );
}

function ContactLine({ contact, note, children }: { contact: DoorContact; note?: string; children?: ReactNode }) {
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3">
      <div className="min-w-0 flex-1 basis-64">
        <p className="font-medium">{contact.name}</p>
        <p className="text-brand-text-dim">{[contact.role, contact.company].filter(Boolean).join(" at ")}</p>
        <p>{contact.whyTheyFit}</p>
        <p>{contact.howTheOwnerKnowsThem}</p>
        {note && <p className="mt-1">{note}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {children}
        <form action={sayNoAction}>
          <input type="hidden" name="personId" value={contact.personId} />
          <button className={button} aria-label={`Nobody may write to ${contact.name}`}>Nobody may write</button>
        </form>
      </div>
    </li>
  );
}

/** What each other agent was given, and who it would get next. An agent that is removed keeps its people until they are taken back. */
function Contacts({ ctx }: { ctx: TwoContext }) {
  const known = new Map(ctx.settings.agents.map((agent) => [agent.id, agent.label]));
  const taken = heldBy("taken", undefined, ctx);
  const ids = new Set([...known.keys(), ...taken.map((hold) => hold.holder)]);
  return [...ids].map((id) => {
    const label = known.get(id) ?? id;
    const total = taken.filter((hold) => hold.holder === id).length;
    const given = givenContacts(id, ctx, 50);
    const next = known.has(id) ? nextContacts(id, ctx) : [];
    return (
      <details key={id} className={part}>
        <summary className={summary}>People for {label}: {total} given</summary>
        <div className="px-4 pb-4 text-sm">
          <p className="text-brand-text-dim">{known.has(id)
            ? `${label} writes in its own name. When it asks, it gets the name, email address, role and how you know them. They are then marked as taken, so your own picks pass them by.`
            : `${label} is no longer set up. These people stay taken until you take them back.`}</p>
          {given.length > 0 && <ul aria-label={`Given to ${label}`} className="mt-3 divide-y divide-brand-border">{given.map((contact) => (
            <ContactLine key={contact.personId} contact={contact} note={`Given on ${dayWords(localDay(contact.givenAt, ctx.zone))}. ${contact.state !== "free" ? "Not to be written to now." : contact.email ? "It has their email address." : "It did not get an email address here."}`}>
              <form action={takeBackAction}>
                <input type="hidden" name="agent" value={id} /><input type="hidden" name="personId" value={contact.personId} />
                <button className={button} aria-label={`Take back ${contact.name} from ${label}`}>Take back</button>
              </form>
            </ContactLine>
          ))}</ul>}
          {total > given.length && <p className="mt-2 text-brand-text-dim">The newest {given.length} of {total} are shown.</p>}
          {known.has(id) && <>
            <h3 className="mt-4 font-medium">Next when it asks</h3>
            {next.length === 0 ? <p className="mt-1">Nobody who may be written to fits it now.</p>
              : <ul aria-label={`Next for ${label}`} className="divide-y divide-brand-border">{next.map((contact) => <ContactLine key={contact.personId} contact={contact} />)}</ul>}
          </>}
        </div>
      </details>
    );
  });
}

function Numbers({ groups }: { groups: { title: string; rows: ResultRow[] }[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-xl text-left text-sm">
        <thead><tr className="text-brand-text-dim">{["What", "Sent", "Accepted", "Answered", "Said no", "Call", "Work"].map((name) => <th key={name} scope="col" className="py-1 pr-3 font-normal">{name}</th>)}</tr></thead>
        {groups.filter((group) => group.rows.length > 0).map((group) => (
          <tbody key={group.title}>
            <tr><th colSpan={7} scope="rowgroup" className="pt-4 pb-1 font-medium">{group.title}</th></tr>
            {group.rows.map((row) => (
              <tr key={row.name} className="border-t border-brand-border tabular-nums">
                <th scope="row" className="py-1 pr-3 font-normal">{row.name}{row.tooFew && <span className="block text-xs text-brand-text-dim">{row.tooFew}</span>}</th>
                {[row.sent, row.accepted, row.answered, row.saidNo, row.calls, row.work].map((value, i) => <td key={i} className="py-1 pr-3 align-top">{value}</td>)}
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

export default async function TwoForTodayPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const said = (key: string) => (typeof query[key] === "string" ? query[key] : null);
  const now = new Date().toISOString();
  const ctx = twoTodayContext(now);
  const today = utcToZonedTime(now, ctx.zone).slice(0, 10);
  const tomorrow = addDays(today, 1);
  const recent = new Date(Date.parse(now) - SHOW_DAYS * 86_400_000).toISOString();

  const first = listRequests({ statuses: ["suggested", "approved"] }, ctx);
  const todays = first.filter((request) => request.purpose === "daily" && request.day === today);
  const others = first.filter((request) => !todays.includes(request));
  const later = listRequests({ statuses: ["sent", "accepted", "welcome-ready", "welcome-approved", "welcomed", "replied", "later"] }, ctx);
  const next = later.filter((request) => request.status.startsWith("welcome-") || waitsForAnswer(request, ctx));
  const waiting = later.filter((request) => !next.includes(request) && (!["welcomed", "replied"].includes(request.status) || request.updatedAt >= recent));
  const runnersUp = listRunnersUp(today, ctx);
  const result = results(ctx);
  const noOffer = ctx.settings.offers.length === 0;
  const error = said("error");
  const saved = said("saved");

  return (
    <>
      <RenderedProfileMarker />
      <main className="native-in-mode mx-auto max-w-6xl space-y-8 p-4 text-brand-text sm:p-6">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-theme-heading text-3xl font-bold tracking-tight">Two for today</h1>
            <p className="mt-1 max-w-[68ch] text-sm text-brand-text-dim">{dayWords(today)}. People at companies where something just happened that you can help with. You approve each text and send it yourself.</p>
          </div>
          {!noOffer && <form action={pickAction}><button className={todays.length === 0 ? primary : button}>{todays.length === 0 ? "Pick today’s two" : "Look again"}</button></form>}
        </header>
        {error && <p role="alert" className="rounded border border-brand-red p-3 text-sm text-brand-red">{error}</p>}
        {saved && <p role="status" className="rounded border border-brand-border bg-brand-bg-elevated p-3 text-sm">{saved}</p>}

        <section aria-label="Two for today">
          {todays.length > 0
            ? <div className="grid items-start gap-4 lg:grid-cols-2">{todays.map((request) => <FirstCard key={request.id} request={request} ctx={ctx} />)}</div>
            : <p className={`${card} text-sm`}>{noOffer
                ? <>First say what you can help with, under <a className={link} href="#settings">Settings</a>. Without that, nobody is picked.</>
                : "Nobody is picked today. When no event is strong enough, this stays empty."}</p>}
          {runnersUp.length > 0 && (
            <details className={`${part} mt-4`}>
              <summary className={summary}>Not picked today ({runnersUp.length})</summary>
              <ul className="divide-y divide-brand-border px-4 pb-2 text-sm">{runnersUp.map((item) => {
                const event = getEvent(item.eventId, ctx);
                return event && <li key={item.eventId} className="py-2">
                  <p><span className="font-medium">{event.company}</span>: {event.sourceUrl ? <a className="py-1.5 underline" href={event.sourceUrl} target="_blank" rel="noreferrer">{event.headline}</a> : event.headline} <span className="text-brand-text-dim">({event.occurredOn ? dayWords(event.occurredOn) : "no date"}{item.score === null ? "" : `, score ${item.score}`})</span></p>
                  <p className="text-brand-text-dim">{item.whyNot}</p>
                </li>;
              })}</ul>
            </details>
          )}
        </section>

        {others.length > 0 && (
          <section aria-labelledby="others">
            <h2 id="others" className={heading}>Still to decide</h2>
            <p className="text-sm text-brand-text-dim">From an earlier day, or added for an application.</p>
            <div className="mt-3 grid items-start gap-4 lg:grid-cols-2">{others.map((request) => <FirstCard key={request.id} request={request} ctx={ctx} />)}</div>
          </section>
        )}

        {next.length > 0 && (
          <section aria-labelledby="next">
            <h2 id="next" className={heading}>Write next</h2>
            <div className="mt-3 grid items-start gap-4 lg:grid-cols-2">{next.map((request) => <NextCard key={request.id} request={request} ctx={ctx} tomorrow={tomorrow} />)}</div>
          </section>
        )}

        {waiting.length > 0 && (
          <section aria-labelledby="waiting">
            <h2 id="waiting" className={heading}>Waiting</h2>
            <ul className="mt-3 space-y-2">{waiting.map((request) => <WaitingRow key={request.id} request={request} ctx={ctx} tomorrow={tomorrow} />)}</ul>
          </section>
        )}

        <section aria-label="More" className="space-y-2">
          <Room ctx={ctx} />
          <ForApplication ctx={ctx} />
          <Contacts ctx={ctx} />
          <details className={part}>
            <summary className={summary}>What works</summary>
            <div className="space-y-5 px-4 pb-4">
              {result.total.sent === 0 ? <p className="text-sm">Nothing was sent yet.</p> : <Numbers groups={[
                { title: "Everything", rows: [result.total] }, { title: "By event", rows: result.byEvent },
                { title: "By role", rows: result.byRole }, { title: "By wording", rows: result.byWording },
              ]} />}
            </div>
          </details>
          <details id="settings" className={`${part} scroll-mt-28`} open={noOffer}>
            <summary className={summary}>Settings</summary>
            <div className="px-4 pb-4"><SettingsForm settings={ctx.settings} /></div>
          </details>
        </section>
        <p className="text-sm text-brand-text-dim">People come from what you saved in GigRadar and from DealFrame when it is set up. See also <Link className={link} href="/in-person">In person</Link>.</p>
      </main>
    </>
  );
}
