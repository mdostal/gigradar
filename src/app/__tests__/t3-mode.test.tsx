// PANT-3053: inside the T3 side tab, links that open a new T3 thread in the
// browser are hidden, and the draft editor's dirty check follows the stored
// wording rather than the first render.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { isDirty } from "../drafts/draft-editor";
import { OpenInT3Link } from "../open-in-t3-link";
import { InsideT3, OutsideT3, T3ModeContext, t3ModeFromParams } from "../t3-mode";

const render = (t3: boolean, child: React.ReactElement) =>
  renderToStaticMarkup(createElement(T3ModeContext.Provider, { value: t3 }, child));

describe("T3 mode", () => {
  it("starts only from the embed query T3 opens", () => {
    expect(t3ModeFromParams(new URLSearchParams("embed=janus&t3=1"))).toBe(true);
    expect(t3ModeFromParams(new URLSearchParams("embed=janus"))).toBe(false);
    expect(t3ModeFromParams(new URLSearchParams("t3=1"))).toBe(false);
    expect(t3ModeFromParams(null)).toBe(false);
  });

  it("hides open-in-T3 links inside the side tab", () => {
    const link = createElement(OpenInT3Link, { kind: "gig", itemKey: "src:1", label: "Invented gig" });
    expect(render(false, link)).toContain("https://app.t3.codes/new");
    expect(render(true, link)).toBe("");
  });

  it("switches copy between the browser and the side tab", () => {
    const copy = createElement("p", null,
      createElement(OutsideT3, null, "browser"), createElement(InsideT3, null, "side tab"));
    expect(render(false, copy)).toBe("<p>browser</p>");
    expect(render(true, copy)).toBe("<p>side tab</p>");
  });
});

describe("draft editor dirty check", () => {
  const saved = { coverText: "Hello there.", answers: { "Availability?": "Mondays" } };

  it("is clean once the editor adopts the stored, normalized wording", () => {
    expect(isDirty(saved, { coverText: "Hello there.", answers: saved.answers })).toBe(true);
    expect(isDirty(saved, { ...saved })).toBe(false);
    expect(isDirty(saved, { coverText: saved.coverText, answers: { "Availability?": "Tuesdays" } })).toBe(true);
  });
});
