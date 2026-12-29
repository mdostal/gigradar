import { profileNameKey, type ProfileTree, type ProfileNode } from "../profile-ingestion/tree.js";
import type { Config } from "../types.js";
import type { ProfileFields, ProfileSnapshot } from "./profile-snapshot.js";

type Field = "jobTypes" | "headline" | "location" | "summary" | "availability" | "rate" | "titles" | "employment";
type Value = string | number | null | readonly unknown[] | object;
type SnapshotSource = Omit<ProfileSnapshot, "fields">;
export type Reference = {
  value: Value;
  source: SnapshotSource | { config: string } | { citations: string[] } | { checkedAt: string };
};
export interface ProfileFinding {
  kind: "exposure" | "missing" | "mismatch" | "stale" | "cross-view" | "cross-platform";
  field: Field;
  observed: Reference;
  expected?: Reference;
  editUrl?: string;
  guidance?: string;
}

export type AuditConfig = Partial<Pick<Config, "profile" | "applicationTerms" | "groups" | "sources">>;
const key = (text: string) => text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";
const contains = (text: string, phrase: string) => ` ${key(text)} `.includes(` ${key(phrase)} `);
const configRef = (config: string, value: Value): Reference => ({ value, source: { config } });
const careerRef = (node: ProfileNode, value: Value): Reference => ({
  value, source: { citations: [...new Set([...node.evidence.map(({ source }) => source), ...(node.overrides ?? []).map(({ topic }) => `profile-rule:${topic}`)])] },
});
const snapshotRef = ({ fields: _, ...source }: ProfileSnapshot, value: Value): Reference => ({ value, source });

function rateUnit(text: string) {
  if (/\b(hour(?:ly)?|hrs?)\b|\/h\b/i.test(text)) return "hour";
  if (/\b(year(?:ly)?|annual(?:ly)?|yrs?|annum)\b|\/y\b/i.test(text)) return "year";
}
function numbers(text: string) {
  return Array.from(text.matchAll(/\d[\d,]*(?:\.\d+)?\s*k?/gi), ([part]) =>
    Number(part.replace(/[,\sk]/gi, "")) * (/k$/i.test(part) ? 1000 : 1));
}

function dateMatches(left: string | null, right: string | null) {
  if (left === null || right === null) return left === right;
  const precision = Math.min(left.length, right.length);
  return left.slice(0, precision) === right.slice(0, precision);
}

function employmentFindings(snapshot: ProfileSnapshot, tree: ProfileTree): ProfileFinding[] {
  return (snapshot.fields.employment ?? []).flatMap<ProfileFinding>((entry) => {
    const observed = snapshotRef(snapshot, entry);
    const employer = tree.employers.find((node) =>
      profileNameKey("employer", node.name) === profileNameKey("employer", entry.employer));
    if (!employer) return tree.employers.length ? [{
      kind: "mismatch" as const, field: "employment" as const, observed,
      expected: { value: tree.employers.map(({ name }) => name), source: {
        citations: [...new Set(tree.employers.flatMap((node) => node.evidence.map(({ source }) => source)))],
      } },
    }] : [];
    const roles = employer.children.filter(({ kind }) => kind === "role");
    const role = entry.title ? roles.find(({ name }) => key(name) === key(entry.title!)) : undefined;
    if (entry.title && !role && roles.length) {
      return [{
        kind: "mismatch" as const, field: "employment" as const, observed,
        expected: { value: roles.map(({ name }) => name), source: {
          citations: [...new Set(roles.flatMap((node) => node.evidence.map(({ source }) => source)))],
        } },
      }];
    }
    const node = role ?? employer;
    if (!node.dates.length) return [];
    const matchingDates = node.dates.filter(({ start, end }) =>
      (entry.start === undefined || start === null || dateMatches(entry.start, start)) &&
      (entry.end === undefined || dateMatches(entry.end, end)));
    const unknownDates = matchingDates.length > 0 && matchingDates.every(({ start, end }) =>
      (entry.start === undefined && start !== null) || (entry.end === undefined && end !== null));
    if (matchingDates.length && !unknownDates) return [];
    const stale = entry.end === null && node.dates.every(({ end }) => end !== null);
    return [{
      kind: unknownDates ? "missing" : stale ? "stale" : "mismatch",
      field: "employment" as const, observed,
      expected: {
        value: node.dates.map(({ start, end }) => ({ start, end })),
        source: { citations: [...new Set(node.dates.flatMap(({ evidence, override }) =>
          override ? [`profile-rule:${override}`] : evidence.map(({ source }) => source)))] },
      },
    }];
  });
}

export function checkProfile(snapshot: ProfileSnapshot, config: AuditConfig, tree: ProfileTree | undefined, checkedAt: string, sourceIds: readonly string[] = []): ProfileFinding[] {
  const fields = snapshot.fields;
  const findings: ProfileFinding[] = [];
  const add = (kind: ProfileFinding["kind"], field: Field, expected?: Reference, value: Value = fields[field] ?? null) =>
    findings.push({ kind, field, observed: snapshotRef(snapshot, value), expected });

  const city = config.profile?.homeBase?.city?.trim();
  const locationRef = city ? configRef("profile.homeBase.city", city) : undefined;
  for (const field of ["headline", "location"] as const) {
    if (!fields[field]) add("missing", field, field === "location" ? locationRef : undefined);
  }
  if (city && fields.location && !contains(fields.location, city) && !contains(city, fields.location)) {
    add("mismatch", "location", locationRef);
    const formerCity = fields.location.split(",", 1)[0]?.trim();
    if (formerCity && fields.headline && contains(fields.headline, formerCity) && !contains(city, formerCity)) {
      add("mismatch", "headline", locationRef);
    }
  }

  const hours = config.applicationTerms?.availableWeeklyHours;
  const availabilityRef = hours === undefined ? undefined : configRef("applicationTerms.availableWeeklyHours", hours);
  if (!fields.availability && availabilityRef) add("missing", "availability", availabilityRef);
  if (fields.availability) {
    const weekly = fields.availability.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\s*(?:\/|per\s+|a\s+)?(?:week|wk)\b/i);
    if (hours !== undefined && ((weekly && Number(weekly[1]) !== hours) || /^(?:unavailable|not available)[.!]?$/i.test(fields.availability))) {
      add("mismatch", "availability", availabilityRef);
    }
    const until = fields.availability.match(/\b(?:until|through|ends?|expires?)\s+(\d{4}-\d{2}-\d{2})\b/i)?.[1];
    if (until && Number.isFinite(Date.parse(until)) && until < checkedAt.slice(0, 10)) {
      add("stale", "availability", { value: checkedAt.slice(0, 10), source: { checkedAt } });
    }
  }

  const linkedSources = config.sources?.filter(({ id }) => sourceIds.includes(id)) ?? [];
  const linkedGroups = new Set(linkedSources.some(({ groupIds }) => groupIds === undefined)
    ? [] : linkedSources.flatMap(({ groupIds }) => groupIds ?? []));
  const rateBands = (config.groups ?? []).flatMap((group, groupIndex) =>
    linkedGroups.size > 0 && !linkedGroups.has(group.id) ? [] : group.needs.engagementProfiles.map((profile, index) => ({
      min: profile.minRate, max: profile.highRate, unit: profile.rateUnit,
      path: `groups[${groupIndex}].needs.engagementProfiles[${index}]`,
    })));
  const terms = config.applicationTerms;
  const rate = fields.rate;
  if (!rate && (rateBands.length || terms?.hourlyAsk || terms?.annualAsk)) add("missing", "rate");
  const unsupportedUnit = /\b(?:daily|weekly|monthly|per (?:day|week|month|project))\b|\/(?:day|week|month|project|mo|wk)\b/i;
  if (rate && !unsupportedUnit.test(rate) && !/\b(?:CAD|AUD|NZD|EUR|GBP|CHF|JPY|INR|CNY)\b|[€£¥]|(?:CA|AU|NZ|C|A)\$/i.test(rate)) {
    const amounts = numbers(rate);
    const units = new Set(rateBands.map((band) => band.unit));
    if (!units.size && terms?.hourlyAsk) units.add("hour");
    if (!rateBands.length && terms?.annualAsk) units.add("year");
    const unit = rateUnit(rate) ?? (units.size === 1 ? [...units][0] : undefined);
    const bands = rateBands.filter((band) => band.unit === unit);
    const ask = unit === "hour" ? terms?.hourlyAsk : unit === "year" ? terms?.annualAsk : undefined;
    if (amounts.length > 0 && amounts.length <= 2) {
      if (bands.length && !bands.some(({ min, max }) => amounts.every((amount) => amount >= min && amount <= max))) {
        add("mismatch", "rate", configRef(
          bands.map(({ path }) => `${path}.minRate/highRate`).join(", "),
          bands.map(({ min, max, unit }) => ({ min, max, unit })),
        ));
      } else if (!bands.length && ask !== undefined && !amounts.includes(ask)) {
        add("mismatch", "rate", configRef(unit === "hour" ? "applicationTerms.hourlyAsk" : "applicationTerms.annualAsk", ask));
      }
    }
  }

  const configuredRoles = config.profile?.roles.filter((role) => role.trim()) ?? [];
  const citedRoles = tree ? [...tree.other, ...tree.employers.flatMap(({ children }) => children)].filter(({ kind }) => kind === "role") : [];
  const titles = [...new Set([...(fields.titles ?? []), ...(fields.employment ?? []).flatMap(({ title }) => title ? [title] : [])])];
  const titleRefs = [
    ...(configuredRoles.length ? [configRef("profile.roles", configuredRoles)] : []),
    ...citedRoles.map((node) => careerRef(node, node.name)),
  ];
  if (titleRefs.length && !titles.length) add("missing", "titles", titleRefs[0]);
  for (const title of titles) {
    if (!titleRefs.length || [...configuredRoles, ...citedRoles.map(({ name }) => name)].some((name) => key(name) === key(title))) continue;
    add("mismatch", "titles", {
      value: titleRefs.flatMap(({ value }) => value),
      source: { citations: titleRefs.flatMap(({ source }) => "citations" in source ? source.citations : "config" in source ? [source.config] : []) },
    }, title);
  }
  if (tree) {
    const [employer] = tree.employers;
    if (employer && !fields.employment?.length) add("missing", "employment", careerRef(employer, employer.name));
    findings.push(...employmentFindings(snapshot, tree));
  }
  return findings;
}

const comparableFields: Field[] = ["jobTypes", "headline", "location", "summary", "availability", "rate", "titles", "employment"];

function comparable(field: Field, value: ProfileFields[Field]): string {
  if (typeof value === "string") {
    // Keep currency and date punctuation significant in rates and availability.
    if (field === "rate" || field === "availability") return value.trim().toLowerCase().replace(/\s+/g, " ");
    return key(value);
  }
  if (field === "employment") return JSON.stringify((value as ProfileFields["employment"] ?? []).map((entry) =>
    JSON.stringify([profileNameKey("employer", entry.employer), entry.title && key(entry.title), entry.start, entry.end === null ? "present" : entry.end]),
  ).sort());
  return JSON.stringify([...new Set((value as string[] | undefined)?.map(key))].sort());
}

export function compareProfiles(snapshots: readonly ProfileSnapshot[]): ProfileFinding[] {
  return snapshots.flatMap((left, index) => snapshots.slice(index + 1).flatMap((right) => {
    const kind = left.platform !== right.platform ? "cross-platform" : left.accountId === right.accountId ? "cross-view" : undefined;
    if (!kind) return [];
    return comparableFields.flatMap<ProfileFinding>((field) => {
      const before = left.fields[field];
      const after = right.fields[field];
      if (before == null || after == null || comparable(field, before) === comparable(field, after)) return [];
      if (kind === "cross-view" && left.platform === "gofractional" &&
          (field === "headline" || field === "summary") && (left.view === "editor" || right.view === "editor")) {
        const [editor, card] = left.view === "editor" ? [left, right] : [right, left];
        return [{
          kind: "stale" as const, field, observed: snapshotRef(card, card.fields[field]!),
          expected: snapshotRef(editor, editor.fields[field]!),
          editUrl: "https://app.gofractional.com/profile",
          guidance: "Check the profile editor against this card. No separate card edit is known.",
        }];
      }
      return [{ kind, field, observed: snapshotRef(left, before), expected: snapshotRef(right, after) }];
    });
  }));
}
