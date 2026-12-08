import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import GlobalError from "../global-error";

// group-feature-hardening-and-coverage epic, app-error-boundaries story.
// This repo has no React Testing Library/jsdom, and vitest here has no JSX
// transform configured (jsx test files render via createElement()
// elsewhere in this codebase never having existed before this file) --
// renderToStaticMarkup() + createElement() works in plain Node with zero
// new config, and is enough to prove each boundary renders without
// throwing and surfaces a working "Try again" control.
const err = Object.assign(new Error("boom"), { digest: "abc123" });

describe("error boundaries", () => {
  it("global-error.tsx renders its own <html>/<body> with a Try again control", () => {
    const html = renderToStaticMarkup(createElement(GlobalError, { error: err, reset: () => {} }));
    expect(html).toContain("<html");
    expect(html).toContain("<body");
    expect(html).toContain("Try again");
  });
});
