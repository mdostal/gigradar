import {
  getRetainerBurn,
  listContracts,
  listEngagements,
  listInvoices,
  listContractObligations,
  listTimeEntries,
} from "@/lib/store/engagements";
import { detectEngagementDrift } from "@/lib/contracts/drift-detector";
import { EngagementsClient, type EngagementBundle } from "./engagements-client";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

export const dynamic = "force-dynamic";

function currentPeriodYm(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export default async function EngagementsPage({
  searchParams,
}: {
  searchParams?: Promise<{ filter?: string }>;
}) {
  const params = searchParams ? await searchParams : {};
  const periodYm = currentPeriodYm();
  const engagements = listEngagements();

  const bundles: EngagementBundle[] = engagements.map((engagement) => {
    const contracts = listContracts({ engagementId: engagement.id });
    const obligations = listContractObligations({ engagementId: engagement.id });
    const timeEntries = listTimeEntries({ engagementId: engagement.id, periodYm });
    const invoices = listInvoices({ engagementId: engagement.id });
    const burn = getRetainerBurn(engagement.id, periodYm);
    const drift = detectEngagementDrift(engagement.id, { periodYm });
    return {
      engagement,
      contracts,
      obligations,
      timeEntries,
      invoices,
      burn,
      driftFindings: drift?.findings ?? [],
      periodYm,
    };
  });

  return (
    <>
      <RenderedProfileMarker />
      <EngagementsClient
        bundles={bundles}
        initialAlertsOnly={params.filter === "alerts"}
      />
    </>
  );
}
