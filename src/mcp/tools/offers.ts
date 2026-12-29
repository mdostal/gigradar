// MCP tools for the offer comparison (#725): type an offer in or read it from
// a letter, have the owner confirm it, then compare confirmed offers over four
// years or look back at an old one with real prices. The math is
// src/lib/offers/; the drafts and confirmations are src/lib/store/offers.ts.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { compareOffers, FigureSchema, lookBackOffer, MAX_LETTER_LENGTH, OfferDraftSchema, readOfferLetter } from "../../lib/offers/index.js";
import {
  confirmOffer,
  confirmedOffer,
  deleteOffer,
  getOffer,
  listOffers,
  saveOfferDraft,
} from "../../lib/store/offers.js";
import { READ_ONLY, WRITE, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";

const offerFields = OfferDraftSchema;

export function registerOfferTools(server: McpServer) {
  server.registerTool(
    "list_offers",
    {
      title: "List job offers",
      description:
        "Returns the job offers saved for comparison: drafts (typed in or read from a letter, not yet confirmed) and offers the owner confirmed.",
      inputSchema: {
        confirmedOnly: z.boolean().optional().describe("Only offers the owner confirmed."),
      },
      annotations: READ_ONLY,
    },
    ({ confirmedOnly }) =>
      runTool(() => {
        const offers = listOffers({ confirmedOnly });
        return { count: offers.length, offers };
      }),
  );

  server.registerTool(
    "save_offer",
    {
      title: "Save a typed-in job offer as a draft",
      description:
        "Saves an offer typed in by hand as a draft. Every number is a figure {value, source} with source 'letter', 'looked-up' " +
        "(also lookedUpFrom and asOf) or 'estimate'. Passing an existing id replaces that offer and makes it a draft again. " +
        "A draft counts in no comparison until the owner confirms it with confirm_offer.",
      inputSchema: {
        id: z.string().trim().min(1).optional().describe("Existing offer to replace."),
        offer: offerFields.describe("The offer: label, startDate, base, bonusTarget, bonusGuaranteed, signOn, benefits, sideWork, grants, growth."),
      },
      // Replaces the stored offer when given its id.
      annotations: { ...WRITE, destructiveHint: true },
    },
    ({ id, offer }) => runTool(() => saveOfferDraft({ id, origin: "typed", offer: offer as Record<string, unknown> })),
  );

  server.registerTool(
    "read_offer_letter",
    {
      title: "Read an offer letter into a draft offer",
      description:
        "Reads the numbers from an offer letter's text (base, start date, bonus, sign-on by year, RSUs or options with strike and vesting, " +
        "private stock, refresh and side-work clauses), labels each 'letter' with the sentence it came from, and saves a draft. " +
        "Returns what was found, what is missing (e.g. the market price on the offer day, to look up) and notes. The full letter text is not stored; the sentence each figure came from is saved with the draft (in found) until the offer is deleted.",
      inputSchema: {
        text: z.string().min(1).describe(`The offer letter as plain text. Only the first ${MAX_LETTER_LENGTH} characters are read.`),
        label: z.string().trim().min(1).optional().describe("Name for this offer, e.g. the company."),
      },
      annotations: WRITE,
    },
    ({ text, label }) =>
      runTool(() => {
        const draft = readOfferLetter(text);
        const offer: Record<string, unknown> = { ...draft.offer, ...(label ? { label } : {}) };
        const missing = label ? draft.missing.filter((m) => m !== "label") : draft.missing;
        const stored = saveOfferDraft({ origin: "letter", offer, found: draft.found });
        return { id: stored.id, offer: stored.offer, found: draft.found, missing, notes: draft.notes };
      }),
  );

  server.registerTool(
    "confirm_offer",
    {
      title: "Confirm a job offer",
      description:
        "Marks an offer as checked by the owner, with optional corrections merged over its top-level fields. Call only after the owner " +
        "has checked the numbers. Fails, listing what is wrong, when the offer is not complete; it then stays a draft.",
      inputSchema: {
        id: z.string().trim().min(1).describe("Offer ID."),
        corrections: offerFields.optional().describe("Top-level fields to replace before confirming."),
      },
      // Corrections replace the stored fields they name.
      annotations: { ...WRITE_IDEMPOTENT, destructiveHint: true },
    },
    ({ id, corrections }) => runTool(() => confirmOffer(id, corrections as Record<string, unknown> | undefined)),
  );

  server.registerTool(
    "get_offer_comparison",
    {
      title: "Compare job offers over four years",
      description:
        "Totals two or more confirmed offers over four years with one formula, in three cases: no growth, expected growth and equity worth 0. " +
        "Vests by each grant's real schedule; options count only above the strike; private equity is shown apart from cash as cannot be sold " +
        "today; refresh grants count only in writing; the offer's share price is checked against the market price on the offer day. " +
        "Every row lists where its numbers came from, and the assumptions are listed per offer.",
      inputSchema: {
        ids: z.array(z.string().trim().min(1)).min(2).optional().describe("Offers to compare; default every confirmed offer."),
        baseRaisePct: FigureSchema.optional().describe("Default yearly raise, % (an offer's own growth wins). Default 3, estimate."),
        sharePriceGrowthPct: FigureSchema.optional().describe("Default yearly share price growth, %. Default 5, estimate."),
        priceTolerancePct: z.number().min(0).max(100).optional().describe("Offer vs market price difference treated as rounding. Default 0.5."),
      },
      annotations: READ_ONLY,
    },
    ({ ids, baseRaisePct, sharePriceGrowthPct, priceTolerancePct }) =>
      runTool(() => {
        const offerIds = ids ?? listOffers({ confirmedOnly: true }).map((o) => o.id);
        if (offerIds.length < 2) throw new Error("get_offer_comparison: needs at least two confirmed offers");
        if (new Set(offerIds).size !== offerIds.length) throw new Error("get_offer_comparison: an offer is listed more than once; compare different offers");
        const offers = offerIds.map((id) => confirmedOffer(id));
        return compareOffers(offers, {
          ...(baseRaisePct ? { baseRaisePct } : {}),
          ...(sharePriceGrowthPct ? { sharePriceGrowthPct } : {}),
          ...(priceTolerancePct !== undefined ? { priceTolerancePct } : {}),
        });
      }),
  );

  server.registerTool(
    "get_offer_look_back",
    {
      title: "Look back at what an old offer was worth",
      description:
        "Values each vest of a confirmed offer's grants at the real share price on its date (the latest given price on or before it). " +
        "Prices are given by the caller as looked-up figures; vests with no price are listed, never guessed.",
      inputSchema: {
        id: z.string().trim().min(1).describe("Offer ID."),
        prices: z
          .array(
            z.object({
              grant: z.union([z.string().min(1), z.number().int().min(0)]).describe("Grant label or 0-based index."),
              date: z.iso.date(),
              price: FigureSchema,
            }),
          )
          .describe("Share prices by date."),
        asOf: z.iso.date().optional().describe("Count vests up to this day; default today."),
      },
      annotations: READ_ONLY,
    },
    ({ id, prices, asOf }) =>
      runTool(() => lookBackOffer(confirmedOffer(id), prices, asOf ?? new Date().toISOString().slice(0, 10))),
  );

  server.registerTool(
    "delete_offer",
    {
      title: "Delete a job offer",
      description: "Deletes a saved offer, draft or confirmed. It cannot be undone.",
      inputSchema: { id: z.string().trim().min(1).describe("Offer ID.") },
      annotations: { ...WRITE_IDEMPOTENT, destructiveHint: true },
    },
    ({ id }) =>
      runTool(() => {
        const existed = getOffer(id) !== null;
        deleteOffer(id);
        return { id, deleted: existed };
      }),
  );
}
