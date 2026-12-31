// Where signals, people and relationship maps come from (PANT-4817). A
// provider gives our own shape, so another one can take DealFrame's place.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { TwoSettings } from "../config/two-for-today.js";
import { readRawConfig } from "../config/save.js";
import { dealframeCalls, endpoint, mapLink, type DealFrameClient } from "../funnel/dealframe.js";
import { isRealDay, type EventKind } from "../store/two-today.js";

/** `reportsTo` is another person's `ref`, or a name when the provider lists nobody by it. */
export interface ProviderPerson { ref: string; name: string; role: string | null; profileUrl: string | null; reportsTo: string | null; reportsToGuessed?: boolean; decides?: boolean }
export interface ProviderCompany { mapUrl: string | null; people: ProviderPerson[] }
export interface ProviderSignal {
  ref: string; company: string; kind: EventKind; headline: string; quote: string;
  /** Null when the provider does not say it for this one signal. It is then kept, but never picked. */
  sourceUrl: string | null; occurredOn: string | null;
}
export interface SignalProvider {
  id: string; label: string;
  signals(): Promise<ProviderSignal[]>;
  /** Who works there and who reports to whom. */
  people(company: string): Promise<ProviderCompany>;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";

/** The one full date a text states, as YYYY-MM-DD. Null for none, or for more than one. */
export function statedDay(text: string): string | null {
  const days = new Set<string>();
  const put = (year: string, month: string, day: string) => {
    const index = /^\d+$/.test(month) ? Number(month) : MONTHS.findIndex((name) => name.startsWith(month.toLowerCase().slice(0, 3))) + 1;
    const value = `${year}-${String(index).padStart(2, "0")}-${day.padStart(2, "0")}`;
    if (isRealDay(value)) days.add(value);
  };
  for (const m of text.matchAll(/\b(20\d\d)-(\d\d)-(\d\d)\b/g)) put(m[1]!, m[2]!, m[3]!);
  for (const m of text.matchAll(new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(20\\d\\d)\\b`, "gi"))) put(m[3]!, m[1]!, m[2]!);
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH},?\\s+(20\\d\\d)\\b`, "gi"))) put(m[3]!, m[2]!, m[1]!);
  return days.size === 1 ? [...days][0]! : null;
}

export function kindOf(text: string): EventKind {
  if (/\b(rais(?:ed|es|ing)|funding|seed round|series [a-h])\b/i.test(text)) return "funding";
  if (/\b(appoint(?:s|ed)|names? new|joins? as|new (?:chief|c[a-z]o|vp|head|director)|hired as|steps? down)\b/i.test(text)) return "leadership";
  if (/\b(acquir(?:es|ed|ing)|acquisition|merg(?:er|es|ed)|restructur\w*|layoffs?|migrat\w+|replac(?:es|ed|ing))\b/i.test(text)) return "change";
  if (/\b(launch(?:es|ed|ing)?|releas(?:es|ed)|unveil(?:s|ed)?)\b/i.test(text)) return "launch";
  if (/\b(hiring|recruit(?:s|ing)|job openings?|open roles?)\b/i.test(text)) return "hiring";
  return "other";
}

/** An account signal is a JSON text; a plain text is taken as it is. */
function words(value: unknown): { headline: string; quote: string } | null {
  let item = value;
  if (typeof item === "string") {
    try { item = JSON.parse(item) as unknown; } catch { return { headline: value as string, quote: value as string }; }
  }
  if (typeof item === "string") return { headline: item, quote: item };
  const { signal, reason } = (item ?? {}) as { signal?: unknown; reason?: unknown };
  if (typeof signal !== "string" || !signal.trim()) return null;
  return { headline: signal, quote: typeof reason === "string" && reason.trim() ? `${signal}\n${reason}` : signal };
}

/** The docs don't say what a line's source can be. One that is missing or sounds worked out is shown as guessed. */
const GUESSED = /infer|guess|predict|estimat|suggest|assum|(?<![a-z])(?:ai|auto\w*|llm)(?![a-z])/i;

export function dealframeSignals(client: DealFrameClient): SignalProvider {
  const calls = dealframeCalls(client);
  return {
    id: "dealframe", label: "DealFrame",
    async signals() {
      const { account_signals } = await calls.signals();
      return account_signals.flatMap((row) => row.signals.flatMap((value): ProviderSignal[] => {
        const said = words(value);
        if (!said || !row.account?.name.trim()) return [];
        // Links belong to the whole snapshot, and its own date is when DealFrame looked. So a link
        // counts only when there is one signal and one link, and a day only when the words state it.
        const links = [...new Set(row.signal_citations ?? [])];
        return [{
          ref: `${row.id}:${said.headline.slice(0, 200)}`, company: row.account.name, kind: kindOf(said.quote), ...said,
          sourceUrl: links.length === 1 && row.signals.length === 1 ? links[0]! : null, occurredOn: statedDay(said.quote),
        }];
      }));
    },
    async people(company) {
      const account = await calls.findAccount({ name: company });
      if (!account) return { mapUrl: null, people: [] };
      const contacts = await calls.contacts(account.id);
      const lines = await calls.connections(account.id);
      const named = contacts.filter((row) => row.name.trim());
      const ids = new Set(named.map((row) => row.id));
      return {
        mapUrl: mapLink(account.id),
        people: named.map((row) => {
          const bosses = lines.filter((line) => line.relationship_type === "reports_to" && line.source_contact_id === row.id && ids.has(line.target_contact_id));
          // Two different bosses: which one is right is not for us to guess.
          const boss = new Set(bosses.map((line) => line.target_contact_id)).size === 1 ? bosses[0]! : null;
          return {
            ref: row.id, name: row.name, role: row.title?.trim() || null, profileUrl: row.linkedin_url?.trim() || null, decides: row.decision_maker === true,
            reportsTo: boss?.target_contact_id ?? null, reportsToGuessed: boss !== null && (!boss.connection_source?.trim() || GUESSED.test(boss.connection_source)),
          };
        }),
      };
    },
  };
}

/** The saved reference to DealFrame's key, never the key. */
export function dealframeReference(settings: Pick<TwoSettings, "dealframe">): string | null {
  // A caller may hold the resolved config; only the reference on disk is used here.
  try {
    const saved = (readRawConfig().twoForToday as { dealframe?: { apiKey?: unknown } } | undefined)?.dealframe?.apiKey;
    return typeof saved === "string" && saved.startsWith("env:") ? saved : null;
  } catch {
    return settings.dealframe.apiKey?.startsWith("env:") ? settings.dealframe.apiKey : null;
  }
}

/** Opens DealFrame for one piece of work and closes it again. Null when no key is set up. */
export async function withDealFrame<T>(reference: string | null, work: (client: Client) => Promise<T>, env: NodeJS.ProcessEnv = process.env): Promise<T | null> {
  const key = reference ? env[reference.slice("env:".length)]?.trim() : undefined;
  if (!key) return null;
  const client = new Client({ name: "gigradar", version: "1.0.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: { Authorization: `Bearer ${key}` }, redirect: "error" } }));
    return await work(client);
  } catch (error) {
    // Only our own words go on: a transport error can repeat the request with its key.
    throw new Error(error instanceof Error && /^DealFrame /.test(error.message) ? error.message : "DealFrame did not answer. Check the key and try again.");
  } finally {
    await client.close().catch(() => {});
  }
}
