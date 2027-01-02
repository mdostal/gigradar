export type ScamAlertsMode = "warn" | "block-confirmed";

/** Mirrors `ScamAlertsConfigSchema` in src/lib/config/schema.ts. */
export interface ScamAlertsConfig {
  /** Enable counterparty verification & scam alert warnings. Default true. */
  enabled?: boolean;
  /** "warn" (default, never blocks) or "block-confirmed" (blocks only explicitly blocked entities/domains). */
  mode?: ScamAlertsMode;
  /** Query public RDAP for domain age and registrant metadata. Default true. */
  rdapEnabled?: boolean;
  /** RDAP HTTP timeout in ms. Default 4000. */
  rdapTimeoutMs?: number;
  /** Domains younger than this many days emit a caution signal. Default 180. */
  youngDomainDays?: number;
  /** Domains younger than this many days emit a high_risk signal. Default 90. */
  highRiskDomainDays?: number;
}

export type CounterpartyVerdict = "verified" | "caution" | "high_risk" | "unknown";
export type CounterpartySignalSeverity = "info" | "caution" | "high_risk";
export type CounterpartyDisposition = "dismissed" | "blocked";

export interface CounterpartySignal {
  code: string;
  severity: CounterpartySignalSeverity;
  label: string;
  detail: string;
}

export interface CounterpartyVerification {
  key: string;
  domain: string | null;
  entityName: string | null;
  verdict: CounterpartyVerdict;
  riskScore: number;
  signals: CounterpartySignal[];
  rdapCreatedAt: string | null;
  rdapCountry: string | null;
  checkedAt: string;
  userDisposition: CounterpartyDisposition | null;
  dispositionNote: string | null;
  updatedAt: string;
}

export interface ScamAlertSummary {
  key: string;
  domain: string | null;
  entityName: string | null;
  verdict: CounterpartyVerdict;
  riskScore: number;
  signals: CounterpartySignal[];
  rdapCreatedAt: string | null;
  rdapCountry: string | null;
  userDisposition: CounterpartyDisposition | null;
  dispositionNote: string | null;
  checkedAt: string;
}

