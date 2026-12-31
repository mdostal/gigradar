// The cards of the Two for today page. Server components: each button posts a
// plain form. Outside text (headlines, quotes, messages) is shown as text only.
import type { ReactNode } from "react";
import { formatInZone } from "@/lib/apply/zoned-time";
import { getGig } from "@/lib/store/gigs";
import { getPerson, type StoredPerson } from "@/lib/store/people";
import { getEvent, type TwoRequest } from "@/lib/store/two-today";
import { conversation, readyToSend } from "@/lib/two-today/flow";
import { companyChart } from "@/lib/two-today/company-map";
import { KIND_WORDS } from "@/lib/two-today/rank";
import type { TwoContext } from "@/lib/two-today/room";
import { approveAction, approveWelcomeAction, stepAction } from "./actions";
import { CompanyChart } from "./company-chart";
import { CopyText } from "./copy-text";

export const control = "mt-1 block w-full rounded border border-brand-border bg-brand-bg p-2 text-brand-text max-sm:min-h-11 max-sm:text-base";
export const check = "size-6 shrink-0 accent-brand-accent";
export const link = "py-1.5 underline";
/** The box grows with its text: what is approved must be in view. */
const whole = "min-h-24! [field-sizing:content]";
export const button = "rounded-md border border-brand-border bg-brand-bg-elevated px-3 py-2 text-sm font-medium max-sm:min-h-11 text-brand-text hover:border-brand-accent motion-reduce:transition-none";
export const primary = "rounded-md border border-brand-accent bg-brand-accent px-3 py-2 text-sm font-medium max-sm:min-h-11 text-theme-accent-ink hover:opacity-90 motion-reduce:transition-none";
export const card = "rounded-lg border border-brand-border bg-brand-bg-elevated p-4";
export const heading = "font-theme-heading text-xl font-semibold text-brand-text";
const messageBox = "mt-1 whitespace-pre-wrap break-words rounded border border-brand-border bg-brand-bg p-3 text-sm";

/** YYYY-MM-DD as "Wed, Jan 7, 2026", without a zone moving it to another day. */
export const dayWords = (day: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" }).format(new Date(`${day}T12:00:00Z`));

export function profileLink(person: StoredPerson | null | undefined): string | null {
  const handle = person?.handles.find((item) => item.channel === "linkedin")?.handle;
  if (!handle) return null;
  const link = /^https?:\/\//i.test(handle) ? handle : `https://${handle}`;
  try {
    const { hostname, protocol } = new URL(link);
    return protocol.startsWith("http") && /(^|\.)linkedin\.com$/i.test(hostname) ? link : null;
  } catch {
    return null;
  }
}

export const Out = ({ href, label, children }: { href: string; label: string; children: ReactNode }) => <a className={link} aria-label={label} href={href} target="_blank" rel="noreferrer">{children}</a>;

/** Which request the page showed, and in what state. A change is refused when it is no longer that one. */
const Shown = ({ request }: { request: TwoRequest }) => (
  <>
    <input type="hidden" name="id" value={request.id} />
    <input type="hidden" name="personId" value={request.personId} />
    <input type="hidden" name="channel" value={request.channel} />
    <input type="hidden" name="updatedAt" value={request.updatedAt} />
  </>
);

/** One button that records one step. */
function Step({ request, step, children, look = button }: { request: TwoRequest; step: string; children: ReactNode; look?: string }) {
  return (
    <form action={stepAction}>
      <Shown request={request} />
      <input type="hidden" name="step" value={step} />
      <button className={look}>{children}</button>
    </form>
  );
}

function Later({ request, tomorrow }: { request: TwoRequest; tomorrow: string }) {
  return (
    <form action={stepAction} className="flex flex-wrap items-end gap-2">
      <Shown request={request} />
      <input type="hidden" name="step" value="later" />
      <label className="text-sm">They asked to wait until
        <input className={control} type="date" name="until" min={tomorrow} required />
      </label>
      <button className={button}>Wait until then</button>
    </form>
  );
}

function Name({ person, id }: { person: StoredPerson | null | undefined; id: string }) {
  const profile = profileLink(person);
  return (
    <>
      <h3 id={id} className="font-theme-heading text-lg font-semibold">{person?.name ?? "This person is no longer saved"}</h3>
      <p className="text-sm text-brand-text-dim">
        {[person?.role, person?.company?.name].filter(Boolean).join(" at ") || "Role not known"}
        {profile && <> · <Out href={profile} label={`LinkedIn profile of ${person?.name}`}>LinkedIn profile</Out></>}
      </p>
    </>
  );
}

function Reason({ request, ctx }: { request: TwoRequest; ctx: TwoContext }) {
  const event = request.eventId === null ? null : getEvent(request.eventId, ctx);
  if (event) {
    return (
      <div className="mt-3">
        <p className="text-sm font-medium">{event.headline}</p>
        <blockquote className="mt-1 border-l-2 border-brand-accent pl-3 text-sm">“{event.quote}”</blockquote>
        <p className="mt-1 text-xs text-brand-text-dim">
          {KIND_WORDS[event.kind]} · {event.occurredOn ? dayWords(event.occurredOn) : "no date"} · {event.sourceUrl ? <Out href={event.sourceUrl} label={`${event.sourceName}: ${event.headline}`}>{event.sourceName}</Out> : "no source"}
        </p>
      </div>
    );
  }
  const gig = request.gigKey ? getGig(request.gigKey, ctx) : null;
  return <p className="mt-3 text-sm">{gig ? <>For your application: {gig.title}{gig.company ? ` at ${gig.company}` : ""}.</> : "The reason for this request is no longer saved."}</p>;
}

/** The approved text, and whether it may still be sent right now. */
function Approved({ request, ctx }: { request: TwoRequest; ctx: TwoContext }) {
  const ready = readyToSend(request.id, ctx);
  return (
    <div className="mt-4">
      {ready.maySend ? (
        <>
          <p className="text-sm font-medium">Approved. GigRadar does not send it.</p>
          {ready.text ? <p className={messageBox}>{ready.text}</p> : <p className="mt-1 text-sm">Send the request without a note.</p>}
          <div className="mt-3 flex flex-wrap gap-2">
            {ready.text && <CopyText text={ready.text} className={primary} />}
            <form action={stepAction}>
              <Shown request={request} />
              <input type="hidden" name="step" value="sent" />
              <input type="hidden" name="text" value={ready.text ?? ""} />
              <button className={ready.text ? button : primary}>I sent it</button>
            </form>
            <Step request={request} step="withdraw">Change the text</Step>
          </div>
        </>
      ) : (
        <>
          <p role="note" className="rounded bg-brand-yellow/20 p-2 text-sm">Do not send this now. {ready.why}</p>
          <div className="mt-3"><Step request={request} step="withdraw">Take the approval back</Step></div>
        </>
      )}
    </div>
  );
}

/** Somebody to write to first: why now, why them, and the text to approve. */
export function FirstCard({ request, ctx }: { request: TwoRequest; ctx: TwoContext }) {
  const person = getPerson(request.personId, ctx);
  const second = request.secondPersonId === null ? null : getPerson(request.secondPersonId, ctx);
  const direct = request.channel === "direct-message";
  const title = `person-${request.id}`;
  const company = (request.eventId === null ? null : getEvent(request.eventId, ctx)?.company) ?? person?.company?.name;
  const offer = ctx.settings.offers.find((item) => item.id === request.offerId);
  return (
    <article aria-labelledby={title} className={`${card} flex flex-col`}>
      <Name person={person} id={title} />
      {company && <CompanyChart chart={companyChart(company, ctx, { first: request.personId, second: request.secondPersonId, offer })} />}
      <Reason request={request} ctx={ctx} />
      <dl className="mt-3 grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
        <dt className="text-brand-text-dim">Why them</dt><dd>{request.personWhy}</dd>
        {request.sharedConnection && <><dt className="text-brand-text-dim">You both know</dt><dd>{request.sharedConnection}</dd></>}
        {request.reasons.length > 0 && <><dt className="text-brand-text-dim">Why today</dt><dd>{request.reasons.join(" ")}{request.score !== null && ` Score ${request.score} of 100.`}</dd></>}
      </dl>
      {request.status === "suggested" ? (
        <>
          <form id={`approve-${request.id}`} action={approveAction} className="mt-4">
            <Shown request={request} />
            <label className="text-sm font-medium">{direct ? "Direct message" : "Note with the connection request"}
              {/* A new draft (the second person, another channel) must replace what the box shows. */}
              <textarea key={request.note} className={`${control} ${whole} font-normal`} name="text" rows={direct ? 14 : 4} maxLength={direct ? 1900 : ctx.settings.noteMaxLength} defaultValue={request.note} required={direct} />
            </label>
            <p className="mt-1 text-xs text-brand-text-dim">{direct ? "Goes out as a paid direct message." : `At most ${ctx.settings.noteMaxLength} characters. Empty means a request without a note.`}</p>
          </form>
          <div className="mt-3 flex flex-wrap gap-2">
            <button form={`approve-${request.id}`} className={primary}>Approve this text</button>
            <Step request={request} step="skip">Skip</Step>
            {ctx.settings.paidDirectMessages && <Step request={request} step={direct ? "connect" : "direct"}>{direct ? "Connection request instead" : "Direct message instead"}</Step>}
          </div>
          {second && (
            <div className="mt-4 border-t border-brand-border pt-3 text-sm">
              <p><span className="text-brand-text-dim">Second option:</span> {second.name}{second.role ? `, ${second.role}` : ""}. {request.secondWhy}</p>
              <div className="mt-2"><Step request={request} step="second">Use {second.name} instead</Step></div>
            </div>
          )}
        </>
      ) : <Approved request={request} ctx={ctx} />}
    </article>
  );
}

function Conversation({ personId, ctx }: { personId: number; ctx: TwoContext }) {
  const messages = conversation(personId, ctx);
  if (messages.length === 0) return <p className="mt-2 text-sm text-brand-text-dim">No messages are saved. Look at the conversation where you wrote to them.</p>;
  return (
    <ol className="mt-2 max-h-80 space-y-2 overflow-y-auto" aria-label="The whole conversation" tabIndex={0}>
      {messages.map((message, index) => (
        <li key={index} className={`rounded border border-brand-border p-2 text-sm ${message.from === "you" ? "ml-6 bg-brand-bg" : "mr-6"}`}>
          <p className="text-xs text-brand-text-dim">{message.from === "you" ? "You" : "They"} · {formatInZone(message.at, ctx.zone)}</p>
          <p className="whitespace-pre-wrap break-words">{message.text}</p>
        </li>
      ))}
    </ol>
  );
}

/** Somebody to write to again: a welcome to approve or send, or a reply to answer. */
export function NextCard({ request, ctx, tomorrow }: { request: TwoRequest; ctx: TwoContext; tomorrow: string }) {
  const title = `next-${request.id}`;
  return (
    <article aria-labelledby={title} className={card}>
      <Name person={getPerson(request.personId, ctx)} id={title} />
      <p className="mt-2 text-sm font-medium">{request.status === "replied" ? "They wrote. Answer that; no other message is planned." : request.laterUntil ? "Their date is here." : "They accepted. The welcome is due."}</p>
      <Conversation personId={request.personId} ctx={ctx} />
      {request.status === "welcome-ready" && (
        <form action={approveWelcomeAction} className="mt-4">
          <Shown request={request} />
          <label className="text-sm font-medium">Message
            <textarea key={request.welcome} className={`${control} ${whole} font-normal`} name="text" rows={14} maxLength={1900} defaultValue={request.welcome ?? ""} required />
          </label>
          <label className="mt-2 flex items-center gap-2 text-sm max-sm:min-h-11"><input className={check} type="checkbox" name="read" required /> I read the whole conversation again</label>
          <button className={`${primary} mt-3`}>Approve this text</button>
        </form>
      )}
      {request.status === "welcome-approved" && <Approved request={request} ctx={ctx} />}
      <After request={request} tomorrow={tomorrow} toAnswer />
    </article>
  );
}

/** What can have happened since: only the buttons that fit the status. */
function After({ request, tomorrow, toAnswer = false }: { request: TwoRequest; tomorrow: string; toAnswer?: boolean }) {
  const { status } = request;
  return (
    <div className="mt-3 flex flex-wrap items-end gap-2">
      {status === "sent" && request.channel === "connection" && <Step request={request} step="accepted">They accepted</Step>}
      {status === "replied" && toAnswer && <Step request={request} step="answered" look={primary}>I answered them</Step>}
      {status !== "replied" && <Step request={request} step="replied">They wrote</Step>}
      {!request.callAt && <Step request={request} step="call">We had a call</Step>}
      {!request.workAt && <Step request={request} step="work">It led to work</Step>}
      <Step request={request} step="no">They said no</Step>
      <Later request={request} tomorrow={tomorrow} />
    </div>
  );
}

function waitingFor(request: TwoRequest, zone: string): string {
  const at = (value: string | null) => value ? formatInZone(value, zone) : "a date that is not known";
  if (request.status === "accepted") return `Accepted. The welcome draft comes ${at(request.welcomeDueAt)}.`;
  if (request.status === "welcomed") return `Welcome sent ${at(request.welcomedAt)}. No answer means you stop here.`;
  if (request.status === "replied") return "You answered. When they write again, they are back in the list above.";
  if (request.status === "later") return `They asked to wait. Nobody writes before ${at(request.laterUntil)}.`;
  return request.channel === "connection" ? `Request sent ${at(request.sentAt)}. No answer yet.` : `Message sent ${at(request.sentAt)}. No answer means you stop here.`;
}

export function WaitingRow({ request, ctx, tomorrow }: { request: TwoRequest; ctx: TwoContext; tomorrow: string }) {
  const person = getPerson(request.personId, ctx);
  return (
    <li>
      <details className={card}>
        <summary className="cursor-pointer py-1 text-sm"><span className="font-medium">{person?.name ?? "Unknown"}</span>{person?.company ? `, ${person.company.name}` : ""}. <span className="text-brand-text-dim">{waitingFor(request, ctx.zone)}</span></summary>
        <Reason request={request} ctx={ctx} />
        <After request={request} tomorrow={tomorrow} />
      </details>
    </li>
  );
}
