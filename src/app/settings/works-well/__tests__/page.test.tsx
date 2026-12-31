import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// "Works well with GigRadar" rendered with invented answers (PANT-4914).
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../plugins/actions", () => ({}));
const state = vi.hoisted(() => ({ raw: {} as Record<string, unknown>, all: false, throws: false }));
vi.mock("@/lib/config/save", () => ({ peekRawConfig: () => state.raw, readRawConfig: () => state.raw }));
vi.mock("@/lib/plugins/manager", async (original) => {
  const real = await original<typeof import("@/lib/plugins/manager")>();
  const on = <T,>(yes: T, no: T) => () => { if (state.throws) throw new Error("boom"); return state.all ? yes : no; };
  const app = { url: "http://127.0.0.1:4555", version: null, id: "s1", name: "x", connect: "http://127.0.0.1:4555/connect" };
  const tools = ["get_action_balance", "list_icps", "list_accounts", "create_account", "update_account", "pull_icp_contacts", "list_contacts", "create_contact", "list_connections", "generate_nurture_sequence_ai", "get_nurture_sequence"];
  return { ...real, checkPlugin: (entry: Parameters<typeof real.checkPlugin>[0], raw: Record<string, unknown>) => real.checkPlugin(entry, raw, { env: {}, probes: {
    cli: async () => ({ ok: false, output: "" }),
    http: async () => ({ reached: true, status: 200, body: { service: entry.id.split(".").at(-1), version: entry.pinned } }),
    running: on(app, null), runningById: async () => null, readConnection: () => null, present: () => false,
    readKey: on("invented-key-123", undefined), mcp: async () => ({ outcome: "tools" as const, version: entry.pinned ?? null, tools }),
  } }) };
});

import fs from "node:fs";
import WorksWellPage from "../page";
import * as client from "../../plugins/plugins-client";
import * as ownClient from "../works-well-client";

const render = async () => renderToStaticMarkup(await WorksWellPage());
beforeEach(() => { state.raw = {}; state.all = false; state.throws = false; });

describe("Works well with GigRadar", () => {
  it("shows the four and one main button each on a clean install", async () => {
    const html = await render();
    expect(html.match(/data-partner="/g)).toHaveLength(4);
    expect(html.match(/bg-theme-accent /g)).toHaveLength(4);
    for (const text of ["Get Sosia", "Sign up or sign in", "Copy install command", "GigRadar works fully without them", "0 of 4 connected"]) expect(html).toContain(text);
  });

  it("shows all four connected with no button left, never a key, and what lessons still need", async () => {
    state.all = true;
    const html = await render();
    expect(html.match(/data-state="Connected"/g)).toHaveLength(4);
    expect(html).not.toContain("bg-theme-accent ");
    expect(html).not.toContain("invented-key-123");
    expect(html).toContain("Not ready for lessons yet");
  });

  // A text exported from a "use client" file is not text in a server page: the button loses its look.
  it("takes only components from the client files", () => {
    for (const value of [...Object.values(client), ...Object.values(ownClient)]) expect(typeof value).toBe("function");
  });

  it("links only to pages that exist", async () => {
    const source = fs.readFileSync(new URL("../page.tsx", import.meta.url), "utf8");
    const routes = [...source.matchAll(/href=[{]?["`](\/[^"`#]*)/g)].map((m) => m[1]);
    expect(routes.length).toBeGreaterThan(2);
    for (const route of routes) expect(fs.existsSync(new URL(`../../..${route}/page.tsx`, import.meta.url)), route).toBe(true);
  });

  it("still renders when every check breaks", async () => {
    state.throws = true;
    expect((await render()).match(/data-state="Needs attention"/g)).toHaveLength(4);
  });
});
