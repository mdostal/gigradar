// Contracts for signature while outreach approval is on (PANT-3743). Votum can't
// show the document to the owner yet, so sending one is refused, unless the
// owner allowed it for all contracts.
import { currentApproval } from "./marker.js";

/** Throws when a contract may not be sent. Called right before every e-sign send. */
export function requireContractSending(): void {
  const { on, setting } = currentApproval();
  if (!on || setting?.contractsWithoutApproval) return;
  throw new Error("The contract was not sent: outreach approval is on, and contracts can't be approved through Votum yet. "
    + "The owner can send it from DocuSeal, or allow contracts without approval with `npm run outreach:approval -- on --contracts send`.");
}
