// The settings of Two for today: what the owner can help with, the weekly
// room, and the agents that may ask for contacts.
import type { TwoSettings } from "@/lib/config/two-for-today";
import { saveSettingsAction } from "./actions";
import { button, check, control, primary } from "./parts";

const field = "text-sm";
const block = "rounded border border-brand-border p-3";

function Whole({ name, label, value, min = 0, max = 500, hint }: { name: string; label: string; value: number; min?: number; max?: number; hint?: string }) {
  return (
    <label className={field}>{label}
      <input className={control} type="number" name={name} min={min} max={max} step={1} defaultValue={value} required />
      {hint && <span className="mt-1 block text-xs text-brand-text-dim">{hint}</span>}
    </label>
  );
}

function Line({ name, label, value = "", max = 300, hint }: { name: string; label: string; value?: string; max?: number; hint?: string }) {
  return (
    <label className={field}>{label}
      <input className={control} name={name} maxLength={max} defaultValue={value} />
      {hint && <span className="mt-1 block text-xs text-brand-text-dim">{hint}</span>}
    </label>
  );
}

export function SettingsForm({ settings }: { settings: TwoSettings }) {
  const offers = [...settings.offers, null];
  const agents = [...settings.agents, null];
  const { weekly, dealframe } = settings;
  return (
    <form action={saveSettingsAction} className="mt-4 space-y-6">
      <fieldset>
        <legend className="font-medium">What you can really help with</legend>
        <p className="mt-1 text-sm text-brand-text-dim">Nobody is picked without at least one. Clear a name to remove it. Separate words and roles with commas.</p>
        <input type="hidden" name="offerCount" value={offers.length} />
        <div className="mt-3 grid gap-3 lg:grid-cols-2">
          {offers.map((offer, i) => (
            <fieldset key={offer?.id ?? "new"} className={block}>
              <legend className="px-1 text-sm font-medium">{offer?.label ?? "Add one"}</legend>
              <input type="hidden" name={`offer${i}.id`} value={offer?.id ?? ""} />
              <div className="grid gap-3">
                <Line name={`offer${i}.label`} label="Name" value={offer?.label} max={120} />
                <Line name={`offer${i}.words`} label="Words that show a company has this problem" value={offer?.words.join(", ")} max={4000} />
                <Line name={`offer${i}.help`} label="I could help with…" value={offer?.help} max={200} />
                <Line name={`offer${i}.proof`} label="Proven work, in one line (optional)" value={offer?.proof} />
                <Line name={`offer${i}.owners`} label="Roles that own this problem, best first" value={offer?.owners.join(", ")} max={4000} />
              </div>
            </fieldset>
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend className="font-medium">Picking</legend>
        <label className="mt-2 flex items-start gap-2 text-sm leading-6 max-sm:min-h-11"><input className={check} type="checkbox" name="enabled" defaultChecked={settings.enabled} /> Pick by itself on weekdays</label>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <Whole name="perDay" label="People a day" value={settings.perDay} min={1} max={2} />
          <Whole name="minimumScore" label="Lowest score to pick" value={settings.minimumScore} max={100} />
          <Whole name="maxAgeDays" label="Oldest event, in days" value={settings.maxAgeDays} min={1} max={180} />
        </div>
      </fieldset>

      <fieldset>
        <legend className="font-medium">Requests per week</legend>
        <div className="mt-2 grid gap-3 sm:grid-cols-4">
          <Whole name="weeklyTotal" label="Total" value={weekly.total} hint="All senders together." />
          <Whole name="weeklyDaily" label="Daily two" value={weekly.daily} />
          <Whole name="weeklyApplications" label="Applications" value={weekly.applications} />
          <Whole name="weeklyHeld" label="Held back" value={weekly.held} />
        </div>
      </fieldset>

      <fieldset>
        <legend className="font-medium">Messages</legend>
        <div className="mt-2 grid gap-3 sm:grid-cols-3">
          <Whole name="welcomeAfterWorkingDays" label="Working days before the welcome" value={settings.welcomeAfterWorkingDays} max={20} />
          <Whole name="noteMaxLength" label="Characters in a note" value={settings.noteMaxLength} min={50} max={300} />
          <Whole name="minimumResults" label="Sent before results say something" value={settings.minimumResults} min={1} max={1000} />
        </div>
        <div className="mt-3 grid gap-3">
          <Line name="group" label="Your group, for the welcome (optional)" value={settings.group ?? ""} hint="One line: that you are part of a group and glad to introduce somebody else." />
          <Line name="holidays" label="Holidays (optional)" value={settings.holidays.join(", ")} max={6000} hint="As 2027-01-01, separated by commas. No welcome comes on these days." />
        </div>
        <label className="mt-3 flex items-start gap-2 text-sm leading-6 max-sm:min-h-11"><input className={check} type="checkbox" name="paidDirectMessages" defaultChecked={settings.paidDirectMessages} />
          <span>Paid LinkedIn: allow direct messages to people you are not connected to<span className="block text-xs text-brand-text-dim">Turn this on when you have the paid plan. It buys nothing.</span></span>
        </label>
      </fieldset>

      <fieldset>
        <legend className="font-medium">Agents that may ask for contacts</legend>
        <p className="mt-1 text-sm text-brand-text-dim">When one asks, it gets the name, email address, role and how you know them of people who fit, and they are marked as taken. Clear a name to remove an agent. The people it was given stay taken until you take them back.</p>
        <input type="hidden" name="agentCount" value={agents.length} />
        <div className="mt-3 grid gap-3 lg:grid-cols-2">
          {agents.map((agent, i) => (
            <fieldset key={agent?.id ?? "new"} className={block}>
              <legend className="px-1 text-sm font-medium">{agent?.label ?? "Add one"}</legend>
              <input type="hidden" name={`agent${i}.id`} value={agent?.id ?? ""} />
              <div className="grid gap-3">
                <Line name={`agent${i}.label`} label="Name" value={agent?.label} max={120} hint={agent ? `It asks with the id ${agent.id}.` : undefined} />
                <Line name={`agent${i}.product`} label="What it sells" value={agent?.product} />
                <Line name={`agent${i}.roles`} label="Roles it is for" value={agent?.roles.join(", ")} max={4000} />
                <Line name={`agent${i}.words`} label="Words that show a fit (optional)" value={agent?.words?.join(", ")} max={4000} />
              </div>
            </fieldset>
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend className="font-medium">DealFrame</legend>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          <Line name="dealframeKey" label="Where the key is (optional)" value={dealframe.apiKey ?? ""} max={120} hint="A reference such as env:DEALFRAME_API_KEY. Never the key itself." />
          <Whole name="dailyActionLimit" label="Credits it may use a day" value={dealframe.dailyActionLimit} hint="0 means only what is free." />
        </div>
      </fieldset>
      <div className="flex gap-2"><button className={primary}>Save settings</button><button type="reset" className={button}>Undo changes</button></div>
    </form>
  );
}
