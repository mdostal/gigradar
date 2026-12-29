// Contracts while outreach approval is on (PANT-3743). DocuSeal is a fake here, and everyone is invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { peekRawConfig } from "../../config/save.js";
import { DocuSealESignProvider, ManualESignProvider, sendContractForSignature } from "../../contracts/esign.js";
import { closeDb } from "../../store/db.js";
import { createContract, getContract, upsertEngagement } from "../../store/engagements.js";
import { fakeVotum, type FakeVotum } from "../../votum/testing/fake-votum.js";
import { outreachApprovalCommand as run } from "../switch.js";

const EXAMPLE = { ...JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../../config.example.json"), "utf8")) as Record<string, unknown>, sources: [] };
const signers = [{ name: "Priya Example", email: "priya@example.com" }];
let votum: FakeVotum;
let dataHome: string;
let contractId: string;
const docuseal = vi.fn(async () => new Response(JSON.stringify({ id: 7, status: "sent" }), { status: 200 }));
const provider = () => new DocuSealESignProvider({ baseUrl: "https://sign.example.com", apiKey: "fake-key", fetch: docuseal });
const configFile = () => path.join(dataHome, "gigradar", "config.json");
const on = (...more: string[]) => run(["on", "--person", "alice@example.com", "--socket", votum.settings.socket, "--opener-file", votum.settings.openerFile, ...more]);
const send = (via = provider()) => sendContractForSignature(contractId, via, { signers, message: "Please sign", outputDir: path.join(dataHome, "out") });

beforeEach(async () => {
  dataHome = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-contracts-"));
  vi.stubEnv("XDG_DATA_HOME", dataHome);
  fs.mkdirSync(path.join(dataHome, "gigradar"));
  fs.writeFileSync(configFile(), JSON.stringify(EXAMPLE));
  votum = await fakeVotum();
  docuseal.mockClear();
  contractId = createContract({ engagementId: upsertEngagement({ clientName: "Northwind", status: "active" }).id, kind: "sow", title: "Northwind SOW", sourceMd: "# SOW", brackets: {} }).id;
});
afterEach(async () => {
  closeDb();
  await votum.close();
  vi.unstubAllEnvs();
  fs.rmSync(dataHome, { recursive: true, force: true });
});

it("sends a contract as before while approval is off", async () => {
  expect((await send()).envelope.envelopeId).toBe("7");
  expect(docuseal).toHaveBeenCalledOnce();
});

it("refuses while approval is on, for every caller, and leaves the contract as it was", async () => {
  await on();
  const direct = provider().sendForSignature({ contractId, title: "SOW", pdfBuffer: Buffer.from("%PDF"), pdfFilename: "sow.pdf", signers });
  for (const refused of [send(), direct]) await expect(refused).rejects.toThrow("can send it from DocuSeal");
  expect(docuseal).not.toHaveBeenCalled();
  expect(getContract(contractId)).toMatchObject({ status: "draft", esignEnvelopeId: null });
  // This one only records that the owner sent it by hand.
  expect((await sendContractForSignature(contractId, new ManualESignProvider(), { signers, outputDir: path.join(dataHome, "out") })).envelope.provider).toBe("manual");
});

it("sends when the owner allowed it, until they take that back", async () => {
  expect(await on("--contracts", "send")).toContain("sent without approval");
  await send();
  expect(docuseal).toHaveBeenCalledOnce();
  expect(await run(["on"])).toContain("sent without approval");
  expect(await run(["on", "--contracts", "refuse"])).toContain("not sent");
  await expect(send()).rejects.toThrow("The contract was not sent");
  expect(docuseal).toHaveBeenCalledOnce();
});

it("refuses when the setting vanished or is not valid", async () => {
  await on("--contracts", "send");
  const config = peekRawConfig();
  for (const outreachApproval of [undefined, { enabled: "yes" }]) {
    fs.writeFileSync(configFile(), JSON.stringify({ ...config, outreachApproval }));
    await expect(send()).rejects.toThrow("Nothing is sent");
  }
  expect(docuseal).not.toHaveBeenCalled();
});
