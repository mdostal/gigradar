import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { BUILTIN_ATS_DRIVERS } from "../register-builtin.js";
import { PAGE_HASH, createT3PreviewActuator, pageHash, revealOnHandOff, type PreviewToolCaller, type PreviewToolName } from "../t3-preview-actuator.js";

type Call = { tool: PreviewToolName; args: Record<string, unknown> };

/**
 * A fake T3: records every preview_* call and runs preview_evaluate's
 * expression against a linkedom page, the way T3 runs it in the tab.
 * No browser, no T3.
 */
function fakeT3(html = "<html><body></body></html>", opts: { url?: string; evaluateLimit?: number; relay?: (value: unknown, call: number) => unknown } = {}) {
  const page = parseHTML(html);
  const calls: Call[] = [];
  const { window, document } = page;
  const { HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement } = page as unknown as Record<string, unknown>;
  const run = (expr: string): unknown =>
    new Function("window", "document", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", `return ${expr};`)(
      window, document, HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement,
    );
  const tools: PreviewToolCaller = {
    async call(tool, args) {
      calls.push({ tool, args });
      switch (tool) {
        case "preview_open":
          return { tabId: args.tabId ?? "tab-1", url: null, visible: args.open === true };
        case "preview_status":
          return { tabId: args.tabId, url: opts.url ?? "https://jobs.example.com/apply/1?step=2" };
        case "preview_evaluate": {
          const evaluated = await run(String(args.expression));
          const value = opts.relay ? opts.relay(evaluated, calls.length) : evaluated;
          if (opts.evaluateLimit !== undefined && JSON.stringify({ value }).length > opts.evaluateLimit) throw new Error("result over the evaluate limit");
          return { value };
        }
        default:
          return {};
      }
    },
  };
  const acts = () => calls.filter((c) => c.tool === "preview_act").map((c) => c.args);
  return { tools, calls, acts, page };
}

/** Sets a live property the way a browser holds it (linkedom reflects value/checked into attributes, or lacks them). */
function live(page: ReturnType<typeof parseHTML>, selector: string, prop: string, value: unknown) {
  const el = page.document.querySelector(selector);
  if (!el) throw new Error(`no ${selector}`);
  Object.defineProperty(el, prop, { value, configurable: true, writable: true });
}

describe("createT3PreviewActuator", () => {
  it("opens a background tab, then navigates it and waits for load", async () => {
    const { tools, calls } = fakeT3();
    const actuator = createT3PreviewActuator(tools);

    await actuator.open("https://jobs.example.com/apply/1");
    await actuator.open("https://jobs.example.com/apply/1/step2");

    expect(actuator.tabId).toBe("tab-1");
    expect(calls).toEqual([
      { tool: "preview_open", args: { open: false, reuseExistingTab: false } },
      { tool: "preview_navigate", args: { tabId: "tab-1", url: "https://jobs.example.com/apply/1", readiness: "load" } },
      { tool: "preview_navigate", args: { tabId: "tab-1", url: "https://jobs.example.com/apply/1/step2", readiness: "load" } },
    ]);
  });

  it("drives a tab it was given, in the profile asked for, and passes the timeout on", async () => {
    const given = fakeT3();
    await createT3PreviewActuator(given.tools, { tabId: "tab-9", timeoutMs: 30_000 }).open("https://a.example.com");
    expect(given.calls).toEqual([{ tool: "preview_navigate", args: { tabId: "tab-9", url: "https://a.example.com", readiness: "load", timeoutMs: 30_000 } }]);

    const fresh = fakeT3();
    await createT3PreviewActuator(fresh.tools, { profileId: "work", reveal: true }).open("https://a.example.com");
    expect(fresh.calls[0]).toEqual({ tool: "preview_open", args: { open: true, reuseExistingTab: false, profileId: "work" } });
  });

  it("reveals the tab only when asked, and the handoff keeps it for the person", async () => {
    const { tools, calls } = fakeT3();
    const actuator = createT3PreviewActuator(tools);
    await actuator.open("https://jobs.example.com/apply/1");

    expect(await revealOnHandOff(actuator)()).toBe(true);
    await actuator.close();
    expect(actuator.leavesOpen).toEqual({ kind: "tab", tabId: actuator.tabId });
    expect(actuator.tabId).toBeDefined();
    expect(calls.at(-1)).toEqual({ tool: "preview_open", args: { tabId: "tab-1", open: true } });
    expect(calls.filter((c) => c.tool === "preview_open" && c.args.open === true)).toHaveLength(1);
  });

  it("refuses to act before a tab is open", async () => {
    const { tools } = fakeT3();
    await expect(createT3PreviewActuator(tools).perform({ type: "click", questionId: "", selector: "#x" })).rejects.toThrow(/no tab is open/);
  });

  it("reads the url from the tab's status", async () => {
    const { tools } = fakeT3();
    const actuator = createT3PreviewActuator(tools, { tabId: "tab-1" });
    expect(await actuator.url()).toBe("https://jobs.example.com/apply/1?step=2");
  });

  it("reads the live form state back as html and leaves nothing behind on the page", async () => {
    const { tools, page } = fakeT3(
      '<html><body><form><input id="name"><input id="agree" type="checkbox"><textarea id="why"></textarea>'
      + '<select id="auth"><option>No</option><option>Yes</option></select><input id="pw" type="password"></form></body></html>',
    );
    // Live state, as a browser keeps it: on the element, not in its attributes.
    live(page, "#name", "value", "Alex");
    live(page, "#agree", "checked", true);
    live(page, "#why", "value", "Because");
    live(page, "#auth option:nth-child(2)", "selected", true);
    live(page, "#pw", "value", "secret");

    const html = await createT3PreviewActuator(tools, { tabId: "tab-1" }).html();

    expect(html.startsWith("<!DOCTYPE html><html>")).toBe(true);
    const read = parseHTML(html).document;
    expect(read.querySelector("#name")?.getAttribute("value")).toBe("Alex");
    expect(read.querySelector("#agree")?.hasAttribute("checked")).toBe(true);
    expect(read.querySelector("#why")?.textContent).toBe("Because");
    expect(read.querySelector("#auth option:nth-child(2)")?.hasAttribute("selected")).toBe(true);
    expect(read.querySelector("#pw")?.hasAttribute("value")).toBe(false);
    expect("__gigradarDom" in (page.window as unknown as Record<string, unknown>)).toBe(false);
    expect(page.document.querySelector("#name")?.hasAttribute("value")).toBe(false);
  });

  it("reads a page larger than one evaluate result in chunks, without losing a character", async () => {
    const body = Array.from({ length: 3000 }, (_, i) => `<p data-i="${i}">"quoted" é ${i}</p>`).join("");
    const { tools, calls } = fakeT3(`<html><body>${body}</body></html>`, { evaluateLimit: 64_000 });

    const html = await createT3PreviewActuator(tools, { tabId: "tab-1" }).html();

    expect(html.length).toBeGreaterThan(64_000);
    expect(parseHTML(html).document.querySelectorAll("p")).toHaveLength(3000);
    expect(html.endsWith('<p data-i="2999">"quoted" é 2999</p></body></html>')).toBe(true);
    expect(calls.filter((c) => c.tool === "preview_evaluate").length).toBeGreaterThan(3);
  });

  it("checks every relayed chunk against the page's own hash, and the whole page too", async () => {
    const body = Array.from({ length: 2000 }, (_, i) => `<p>${i}</p>`).join("");
    const chunked = (value: unknown) => value && typeof value === "object" && "chunk" in value ? (value as { chunk: string; hash: number }) : undefined;

    // A chunk cut short on the way.
    const truncated = fakeT3(`<html><body>${body}</body></html>`, {
      relay: (value) => { const c = chunked(value); return c ? { ...c, chunk: c.chunk.slice(0, -1) } : value; },
    });
    await expect(createT3PreviewActuator(truncated.tools, { tabId: "tab-1" }).html()).rejects.toThrow(/came back altered/);

    // A chunk altered but just as long: one character changed.
    let altered = false;
    const changed = fakeT3(`<html><body>${body}</body></html>`, {
      relay: (value) => {
        const c = chunked(value);
        if (!c || altered) return value;
        altered = true;
        return { ...c, chunk: c.chunk.replace("<p>1</p>", "<p>7</p>") };
      },
    });
    await expect(createT3PreviewActuator(changed.tools, { tabId: "tab-1" }).html()).rejects.toThrow(/came back altered/);

    // The page's hash is the one this process computes.
    const sample = 'é "quoted" \u{1F600} <p>';
    expect(new Function(`return ${PAGE_HASH}`)()(sample)).toBe(pageHash(sample));
  });

  it("leaves scripts, styles and icon drawings out of what is relayed, not the page", async () => {
    const { tools, page } = fakeT3(
      '<html><head><style>.a{}</style><link rel="stylesheet" href="/a.css"><script>var big = 1;</script></head>'
      + '<body><form><label for="n">Name<svg class="req" aria-label="required"><path d="M0 0L10 10"/></svg></label><input id="n">'
      + '<iframe src="https://example.com/form"></iframe><template><input id="t"></template></form><script src="/app.js"></script></body></html>',
    );

    const read = parseHTML(await createT3PreviewActuator(tools, { tabId: "tab-1" }).html()).document;

    expect(read.querySelectorAll("script, style, link, path")).toHaveLength(0);
    expect(read.querySelector("svg.req")?.getAttribute("aria-label")).toBe("required");
    expect(read.querySelector("iframe")?.getAttribute("src")).toBe("https://example.com/form");
    expect(read.querySelector("template")).not.toBeNull();
    expect(page.document.querySelectorAll("script")).toHaveLength(2);
  });

  it("reads every driver fixture the same after trimming", async () => {
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "drivers", "__fixtures__");
    const outcome = (fn: () => unknown) => {
      try {
        return JSON.stringify(fn());
      } catch (e) {
        return `throws: ${e instanceof Error ? e.message : String(e)}`;
      }
    };
    let compared = 0;
    for (const dir of readdirSync(root)) {
      for (const file of readdirSync(path.join(root, dir)).filter((f) => f.endsWith(".html"))) {
        const original = readFileSync(path.join(root, dir, file), "utf8");
        const trimmed = await createT3PreviewActuator(fakeT3(original).tools, { tabId: "tab-1" }).html();
        // The same read on both sides, so only the trimming differs.
        const untrimmed = await createT3PreviewActuator(fakeT3(original).tools, { tabId: "tab-1", untrimmed: true }).html();
        expect(trimmed.length).toBeLessThanOrEqual(untrimmed.length);
        for (const driver of BUILTIN_ATS_DRIVERS) {
          const url = `https://${dir}.example.com/apply`;
          expect(outcome(() => driver.snapshot(trimmed, url)), `${driver.id} on ${dir}/${file}`).toBe(outcome(() => driver.snapshot(untrimmed, url)));
          compared += 1;
        }
      }
    }
    expect(compared).toBeGreaterThan(100);
  });

  it("performs each action as a real preview_act gesture", async () => {
    const { tools, acts, page } = fakeT3('<html><body><input id="agree" type="checkbox"><input id="news" type="checkbox"></body></html>');
    live(page, "#agree", "checked", true);
    live(page, "#news", "checked", false);
    const actuator = createT3PreviewActuator(tools, { tabId: "tab-1", resolveFile: (ref) => `/files/${ref}.pdf` });

    await actuator.perform({ type: "type", questionId: "a", selector: "#a", value: "Alex" });
    await actuator.perform({ type: "type-digits", questionId: "s", selector: "#salary", value: "185000" });
    await actuator.perform({ type: "select-native", questionId: "b", selector: "#b", optionText: "Yes" });
    await actuator.perform({ type: "click", questionId: "c", selector: ".select__control" });
    await actuator.perform({ type: "upload", questionId: "d", selector: "#resume", fileRef: "resume-1" });
    await actuator.perform({ type: "check", questionId: "e", selector: "#agree", checked: true });
    await actuator.perform({ type: "check", questionId: "f", selector: "#news", checked: true });

    expect(acts()).toEqual([
      { tabId: "tab-1", action: "type", selector: "#a", text: "Alex", clear: true },
      { tabId: "tab-1", action: "type", selector: "#salary", text: "185000", clear: true },
      { tabId: "tab-1", action: "select", selector: "#b", values: ["Yes"] },
      { tabId: "tab-1", action: "click", selector: ".select__control" },
      { tabId: "tab-1", action: "upload", selector: "#resume", paths: ["/files/resume-1.pdf"] },
      // #agree is already ticked: no click. #news is not: one real click.
      { tabId: "tab-1", action: "click", selector: "#news" },
    ]);
  });

  it("refuses an upload without an absolute path, and a checkbox that is not there", async () => {
    const { tools, acts } = fakeT3();
    const actuator = createT3PreviewActuator(tools, { tabId: "tab-1" });

    await expect(actuator.perform({ type: "upload", questionId: "d", selector: "#resume", fileRef: "resume.pdf" })).rejects.toThrow(/absolute/);
    await expect(actuator.perform({ type: "check", questionId: "e", selector: "#missing", checked: true })).rejects.toThrow(/nothing to check/);
    expect(acts()).toEqual([]);
  });

  it("clicks an option by its whole text, among option elements only", async () => {
    const { tools, acts, page } = fakeT3(
      '<html><body><div id="listbox"><legend>No</legend><div role="option">No, not now</div><div role="option"> No </div></div></body></html>',
    );
    const actuator = createT3PreviewActuator(tools, { tabId: "tab-1" });

    await actuator.perform({ type: "click-option", questionId: "c", selector: "#listbox", optionText: "No" });

    const picked = page.document.querySelectorAll("[data-gigradar-pick]");
    expect(picked).toHaveLength(1);
    expect(picked[0]?.textContent).toBe(" No ");
    expect(acts()).toEqual([{ tabId: "tab-1", action: "click", selector: `[data-gigradar-pick="${picked[0]?.getAttribute("data-gigradar-pick")}"]` }]);
  });

  it("fails on a missing option, and clears a typeahead that rendered no match", async () => {
    const { tools, acts, page } = fakeT3('<html><body><div id="listbox"><div role="option">Remote</div></div><input id="q"></body></html>');
    // linkedom lays nothing out; give every element a size so it counts as visible.
    const proto = Object.getPrototypeOf(page.document.createElement("div")) as { getBoundingClientRect: () => unknown };
    proto.getBoundingClientRect = () => ({ width: 10, height: 10 });
    const actuator = createT3PreviewActuator(tools, { tabId: "tab-1" });

    await expect(actuator.perform({ type: "click-option", questionId: "c", selector: "#listbox", optionText: "Onsite" })).rejects.toThrow(/no option "Onsite"/);
    expect(await actuator.perform({ type: "click-option", questionId: "c", selector: "#listbox", optionText: "Onsite", typeaheadInput: "#q" })).toBe(false);
    expect(acts()).toEqual([{ tabId: "tab-1", action: "type", selector: "#q", text: "", clear: true }]);

    expect(await actuator.perform({ type: "click-option", questionId: "c", selector: "#listbox", optionText: "Remote", typeaheadInput: "#q" })).toBeUndefined();
    expect(acts().at(-1)).toMatchObject({ action: "click", selector: '[data-gigradar-pick="p3"]' });
  }, 15_000);

  it("closes nothing: T3 has no agent tool for it, so the tab stays for the user", async () => {
    const { tools, calls } = fakeT3();
    await createT3PreviewActuator(tools, { tabId: "tab-1" }).close();
    expect(calls).toEqual([]);
  });
});
