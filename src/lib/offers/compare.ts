// Four-year value of each offer (#725). One function, offerFourYears(),
// totals every offer and every scenario, so all rows use the same formula.
// Nothing here reads the network or the store: prices come in as Figures.
import type { Figure, FigureSource, Grant, Offer } from "./schema.js";
import { addMonths, offerMonth, vestEvents } from "./vesting.js";

export const SCENARIOS = ["no-growth", "expected", "equity-zero"] as const;
export type Scenario = (typeof SCENARIOS)[number];

export const YEARS = 4;

export const FORMULA =
  "Each year = base + guaranteed bonus + target bonus above the guarantee + sign-on paid that year + benefits " +
  "+ for each grant, shares vesting that year x value per share (RSU: share price; option: share price minus strike, never below 0). " +
  "no-growth: base and share price stay as today. expected: base (and the target bonus) rise by the raise rate and the share price " +
  "by the growth rate, compounded from the start date. equity-zero: no-growth with every grant worth 0. " +
  "Public equity counts in the total; private equity is shown apart and cannot be sold today. " +
  "Refresh grants count only when in writing.";

/** Differences between the offer's share price and the market price up to this share are rounding, not a warning. */
export const DEFAULT_PRICE_TOLERANCE_PCT = 0.5;

export interface Assumptions {
  baseRaisePct: Figure;
  sharePriceGrowthPct: Figure;
  priceTolerancePct?: number;
}

export const DEFAULT_ASSUMPTIONS: Assumptions = {
  baseRaisePct: { value: 3, source: "estimate", note: "default; set growth on the offer or the comparison to change it" },
  sharePriceGrowthPct: { value: 5, source: "estimate", note: "default; set growth on the offer or the comparison to change it" },
};

export type RowKind = "cash" | "public-equity" | "private-equity";

export interface Row {
  key: string;
  label: string;
  kind: RowKind;
  years: number[];
  total: number;
  /** Where the inputs of this row came from. */
  sources: FigureSource[];
  note?: string;
}

export interface ScenarioResult {
  scenario: Scenario;
  rows: Row[];
  /** Cash plus public equity, per offer year. */
  years: number[];
  totals: { cash: number; publicEquity: number; privateEquity: number; total: number };
}

export interface AssumptionLine {
  name: string;
  value: number;
  source: FigureSource;
  lookedUpFrom?: string;
  asOf?: string;
  note?: string;
}

export interface OfferResult {
  label: string;
  currency: string;
  sideWork: Offer["sideWork"];
  scenarios: Record<Scenario, ScenarioResult>;
  assumptions: AssumptionLine[];
  warnings: string[];
  excluded: { grant: string; reason: string }[];
}

export interface Comparison {
  formula: string;
  scenarios: readonly Scenario[];
  offers: OfferResult[];
  /** Offers by total (cash plus public equity), highest first, per scenario. */
  ranking: Record<Scenario, { label: string; total: number; privateEquity: number }[]>;
  warnings: string[];
}

const round = (n: number) => Math.round(n * 100) / 100;
const zeros = () => Array.from({ length: YEARS }, () => 0);
const fmt = (n: number) => round(n).toLocaleString("en-US", { maximumFractionDigits: 2 });

function sourcesOf(...figures: (Figure | undefined)[]): FigureSource[] {
  const set = new Set<FigureSource>();
  for (const f of figures) if (f) set.add(f.source);
  return [...set].sort();
}

function line(name: string, f: Figure): AssumptionLine {
  return { name, value: f.value, source: f.source, lookedUpFrom: f.lookedUpFrom, asOf: f.asOf, note: f.note };
}

export function grantName(g: Grant, index: number): string {
  return g.label ?? `${g.company} ${g.kind === "rsu" ? "RSU" : "option"} grant ${index + 1}`;
}

/** Whether a grant counts at all: a refresh grant only when it is in writing. */
function excludedReason(g: Grant): string | null {
  if (g.refresh && g.inWriting !== true) return "refresh grant not in writing";
  return null;
}

/** The price a grant is valued at today, and the checks on it. */
export function referencePrice(
  g: Grant,
  name: string,
  tolerancePct: number,
): { price: Figure | null; warnings: string[] } {
  const warnings: string[] = [];
  if (g.company === "private") {
    if (g.preferredPrice) {
      warnings.push(
        `${name}: the preferred price (${fmt(g.preferredPrice.value)}/share) is what investors paid; it is not counted as value.`,
      );
    }
    if (!g.commonPrice) {
      warnings.push(`${name}: no estimate of a common share's value, so the grant counts as 0.`);
      return { price: null, warnings };
    }
    return { price: g.commonPrice, warnings };
  }

  if (!g.marketPrice) {
    if (!g.offerPrice) {
      warnings.push(`${name}: no market price and no offer price, so the grant counts as 0.`);
      return { price: null, warnings };
    }
    warnings.push(`${name}: no market price looked up; valued at the offer's price, unchecked.`);
    return { price: g.offerPrice, warnings };
  }
  if (g.marketPrice.source !== "looked-up") {
    warnings.push(`${name}: the market price is labelled ${g.marketPrice.source}, not looked up.`);
  }
  if (g.offerDate && g.marketPrice.asOf && g.marketPrice.asOf !== g.offerDate) {
    warnings.push(`${name}: the market price is for ${g.marketPrice.asOf}, not the offer day ${g.offerDate}.`);
  }
  if (g.offerPrice && g.marketPrice.value > 0) {
    const diffPct = ((g.offerPrice.value - g.marketPrice.value) / g.marketPrice.value) * 100;
    if (Math.abs(diffPct) > tolerancePct) {
      const shares = g.shares.value;
      const direction = diffPct > 0 ? "above" : "below";
      warnings.push(
        `${name}: the offer uses ${fmt(g.offerPrice.value)}/share, ${fmt(Math.abs(diffPct))}% ${direction} the market price ` +
          `${fmt(g.marketPrice.value)}${g.marketPrice.asOf ? ` on ${g.marketPrice.asOf}` : ""}. ` +
          `At the offer's price the grant is ${fmt(shares * g.offerPrice.value)}; at market it is ${fmt(shares * g.marketPrice.value)}. ` +
          "Valued at the market price.",
      );
    }
  }
  return { price: g.marketPrice, warnings };
}

/** The four-year rows of one offer in every scenario. The same formula for every offer. */
export function offerFourYears(
  offer: Offer,
  defaults: Assumptions = DEFAULT_ASSUMPTIONS,
): OfferResult {
  const raise = offer.growth?.baseRaisePct ?? defaults.baseRaisePct;
  const priceGrowth = offer.growth?.sharePriceGrowthPct ?? defaults.sharePriceGrowthPct;
  const tolerance = defaults.priceTolerancePct ?? DEFAULT_PRICE_TOLERANCE_PCT;
  const warnings: string[] = [];
  const excluded: OfferResult["excluded"] = [];
  const assumptions: AssumptionLine[] = [line("yearly raise of base, % (expected case)", raise)];

  type PricedGrant = { grant: Grant; name: string; price: Figure | null };
  const priced: PricedGrant[] = [];
  offer.grants.forEach((g, i) => {
    const name = grantName(g, i);
    const reason = excludedReason(g);
    if (reason) {
      excluded.push({ grant: name, reason });
      return;
    }
    const ref = referencePrice(g, name, tolerance);
    warnings.push(...ref.warnings);
    if (ref.price) assumptions.push(line(`${name}: share price today`, ref.price));
    if (g.kind === "option" && g.strikePrice) {
      assumptions.push(line(`${name}: strike price`, g.strikePrice));
      if (ref.price && ref.price.value <= g.strikePrice.value) {
        warnings.push(`${name}: the strike price is at or above today's share price; the options are worth 0 today.`);
      }
    }
    const vestFrom = g.vestStart ?? offer.startDate;
    const after = vestEvents(g.vesting)
      .filter((e) => offerMonth(offer.startDate, addMonths(vestFrom, e.month)) > YEARS * 12)
      .reduce((a, e) => a + e.fraction, 0);
    if (after > 1e-9) warnings.push(`${name}: ${fmt(after * 100)}% of the grant vests after year ${YEARS} and is not counted.`);
    priced.push({ grant: g, name, price: ref.price });
  });
  if (priced.length > 0) assumptions.push(line("yearly share price growth, % (expected case)", priceGrowth));

  const scenarios = {} as Record<Scenario, ScenarioResult>;
  for (const scenario of SCENARIOS) {
    const r = scenario === "expected" ? raise.value / 100 : 0;
    const g = scenario === "expected" ? priceGrowth.value / 100 : 0;
    const growthSources = scenario === "expected" ? [raise] : [];
    const rows: Row[] = [];

    const base = zeros().map((_, y) => offer.base.value * (1 + r) ** y);
    rows.push(row("base", "Base salary", "cash", base, sourcesOf(offer.base, ...growthSources)));

    const guaranteed = zeros();
    for (const b of offer.bonusGuaranteed) guaranteed[b.year - 1] = (guaranteed[b.year - 1] ?? 0) + b.amount.value;
    if (offer.bonusGuaranteed.length > 0) {
      rows.push(row("bonus-guaranteed", "Bonus, guaranteed", "cash", guaranteed, sourcesOf(...offer.bonusGuaranteed.map((b) => b.amount))));
    }
    if (offer.bonusTarget) {
      const target = offer.bonusTarget.value;
      const aboveGuarantee = zeros().map((_, y) => Math.max(0, target * (1 + r) ** y - (guaranteed[y] ?? 0)));
      rows.push(
        row("bonus-target", "Bonus, target above the guarantee", "cash", aboveGuarantee, sourcesOf(offer.bonusTarget, ...growthSources), "not guaranteed"),
      );
    }

    if (offer.signOn.length > 0) {
      const signOn = zeros();
      for (const s of offer.signOn) signOn[s.year - 1] = (signOn[s.year - 1] ?? 0) + s.amount.value;
      rows.push(row("sign-on", "Sign-on", "cash", signOn, sourcesOf(...offer.signOn.map((s) => s.amount))));
    }

    if (offer.benefits) {
      rows.push(row("benefits", "Benefits", "cash", zeros().map(() => offer.benefits!.value), sourcesOf(offer.benefits)));
    }

    for (const { grant, name, price } of priced) {
      const years = zeros();
      const vestFrom = grant.vestStart ?? offer.startDate;
      if (scenario !== "equity-zero" && price) {
        for (const e of vestEvents(grant.vesting)) {
          const month = offerMonth(offer.startDate, addMonths(vestFrom, e.month));
          if (month > YEARS * 12) continue;
          const year = Math.max(1, Math.ceil(month / 12));
          const priceThen = price.value * (1 + g) ** (Math.max(0, month) / 12);
          const perShare = grant.kind === "rsu" ? priceThen : Math.max(0, priceThen - grant.strikePrice!.value);
          years[year - 1] = (years[year - 1] ?? 0) + grant.shares.value * e.fraction * perShare;
        }
      }
      const kind: RowKind = grant.company === "private" ? "private-equity" : "public-equity";
      const sources =
        scenario === "equity-zero"
          ? []
          : sourcesOf(grant.shares, price ?? undefined, grant.strikePrice, ...(scenario === "expected" ? [priceGrowth] : []));
      const note = [
        grant.company === "private" ? "cannot be sold today" : undefined,
        scenario === "equity-zero" ? "counted as worth 0 in this case" : undefined,
      ]
        .filter(Boolean)
        .join("; ");
      rows.push(row(`grant-${name}`, name, kind, years, sources, note || undefined));
    }

    const liquidYears = zeros();
    let cash = 0, publicEquity = 0, privateEquity = 0;
    for (const rw of rows) {
      if (rw.kind === "private-equity") {
        privateEquity += rw.total;
        continue;
      }
      rw.years.forEach((v, y) => (liquidYears[y] = (liquidYears[y] ?? 0) + v));
      if (rw.kind === "cash") cash += rw.total;
      else publicEquity += rw.total;
    }
    scenarios[scenario] = {
      scenario,
      rows,
      years: liquidYears.map(round),
      totals: {
        cash: round(cash),
        publicEquity: round(publicEquity),
        privateEquity: round(privateEquity),
        total: round(cash + publicEquity),
      },
    };
  }

  return { label: offer.label, currency: offer.currency, sideWork: offer.sideWork, scenarios, assumptions, warnings, excluded };
}

function row(key: string, label: string, kind: RowKind, years: number[], sources: FigureSource[], note?: string): Row {
  const total = years.reduce((a, b) => a + b, 0);
  return { key, label, kind, years: years.map(round), total: round(total), sources, ...(note ? { note } : {}) };
}

/** Compares two or more offers with the same formula and assumptions. */
export function compareOffers(offers: Offer[], defaults: Partial<Assumptions> = {}): Comparison {
  if (offers.length < 2) throw new Error("compareOffers: needs at least two offers");
  const assumptions: Assumptions = { ...DEFAULT_ASSUMPTIONS, ...defaults };
  const results = offers.map((o) => offerFourYears(o, assumptions));
  const warnings: string[] = [];
  const currencies = new Set(offers.map((o) => o.currency));
  if (currencies.size > 1) {
    warnings.push(`The offers are in different currencies (${[...currencies].join(", ")}); totals are not converted.`);
  }
  const ranking = {} as Comparison["ranking"];
  for (const s of SCENARIOS) {
    ranking[s] = results
      .map((r) => ({ label: r.label, total: r.scenarios[s].totals.total, privateEquity: r.scenarios[s].totals.privateEquity }))
      .sort((a, b) => b.total - a.total);
  }
  return { formula: FORMULA, scenarios: SCENARIOS, offers: results, ranking, warnings };
}
