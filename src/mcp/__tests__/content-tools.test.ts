import { expect, it } from "vitest";
import { callTool, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

it("stores pasted content idempotently and returns local metadata and ranked excerpts through MCP", async () => {
  const input = {
    title: "Synthetic field log",
    source: "observatory notes",
    kind: "note",
    text: "We calibrated the telescope before sunrise.",
  };
  const added = parseJsonResult(await callTool("add_content", input));
  expect(parseJsonResult(await callTool("add_content", input))).toEqual(added);
  expect(added).toMatchObject({ id: expect.any(String), source: input.source });
  expect(added).not.toHaveProperty("text");
  expect(parseJsonResult(await callTool("list_content"))).toEqual({ items: [added], total: 1, nextCursor: null });
  expect(parseJsonResult(await callTool("search_content", { query: "telescope" }))).toEqual([
    expect.objectContaining({ text: input.text, purpose: "evidence" }),
  ]);
});
