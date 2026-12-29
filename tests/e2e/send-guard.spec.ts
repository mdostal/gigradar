// The guard's read of a Gmail compose box (guard/send_guard.py, PANT-3743), in a real browser on made-up pages that
// never leave this machine. They copy the parts of Gmail that the read looks at, as far as those are known.
import { expect, test, type Page } from "@playwright/test";
import { CLICK, READ } from "../../guard/__tests__/harness";

const chip = (email: string) => `<div role="option" data-hovercard-id="${email}"><span email="${email}">${email.split("@")[0]}</span></div>`;
const compose = (more: { to?: string; cc?: string; bcc?: string; body?: string; extra?: string; before?: string } = {}) => `
  <div class="compose">
    <div name="to">${more.to ?? chip("Priya@example.com")}</div><div name="cc">${more.cc ?? ""}</div><div name="bcc">${more.bcc ?? ""}</div>
    <input name="subjectbox" value="Re: The menu">
    ${more.before ?? ""}
    <div role="textbox" contenteditable="true">${more.body ?? "<div>Hi Priya,</div><div><br></div><div>See <a href=\"https://menu.example/\">https://menu.example</a></div>"}</div>
    ${more.extra ?? ""}
    <div role="button" data-tooltip="Send (Ctrl-Enter)">Send</div><div role="button" data-tooltip="More send options">v</div>
  </div>`;
const account = `<a href="https://accounts.google.com/SignOutOptions?x=1" aria-label="Google Account: Alice (alice@example.com)">A</a>`;
const thread = `<h2 data-legacy-thread-id="18c2f">The menu</h2><span email="someone.else@example.com">Someone in the thread</span>`;

async function read(page: Page, body: string) {
  await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><body>${account}<main>${body}</main></body>` }));
  await page.goto("https://mail.google.com/mail/u/0/");
  return page.evaluate(READ) as Promise<Record<string, unknown>>;
}

test("reads a reply, and the click finds only its Send button", async ({ page }) => {
  expect(await read(page, thread + compose())).toEqual({
    gigradarCompose: 1, site: "mail.google.com", top: true, sends: 1, boxes: 1,
    to: ["priya@example.com"], cc: [], bcc: [], everyone: ["priya@example.com"], typed: 0,
    subject: "Re: The menu", body: "Hi Priya,\n\nSee https://menu.example\n", media: 0, hidden: false, files: 0,
    account: "google account: alice (alice@example.com)", dialog: false, threads: ["18c2f"],
  });
  await expect(page.locator(CLICK.selector)).toHaveText("Send");
});

test("reads a new message in its own window", async ({ page }) => {
  expect(await read(page, `<div role="dialog">${compose()}</div>`)).toMatchObject({ dialog: true, threads: [], to: ["priya@example.com"] });
});

test("reads lines as they look", async ({ page }) => {
  for (const [body, text] of [
    ["Hi Priya,<div><br></div><div>One<br></div><div>Two</div>", "Hi Priya,\n\nOne\nTwo\n"], ["One<br><br>Two", "One\n\nTwo"],
    ["<div><div>One</div></div><div>Two</div>", "One\nTwo\n"],
  ] as const) {
    expect(await read(page, compose({ body }))).toMatchObject({ body: text, media: 0, hidden: false });
  }
});

test("shows what the owner did not approve", async ({ page }) => {
  expect(await read(page, compose({ bcc: chip("eve@example.com") }))).toMatchObject({ bcc: ["eve@example.com"] });
  expect(await read(page, compose({ extra: chip("eve@example.com") }))).toMatchObject({ everyone: ["eve@example.com", "priya@example.com"] });
  expect(await read(page, compose({ before: `<input aria-label="To" value="eve@example.com">` }))).toMatchObject({ typed: 1 });
  expect(await read(page, compose({ body: `Hi<span style="display:none"> 10% off</span>` }))).toMatchObject({ hidden: true });
  expect(await read(page, compose({ body: `<a href="https://evil.example">https://menu.example</a>` }))).toMatchObject({ media: 1 });
  expect(await read(page, compose({ body: `Hi <img src="x">` }))).toMatchObject({ media: 1 });
  expect(await read(page, compose({ body: `<ul><li>One</li></ul>` }))).toMatchObject({ media: 2 });
  expect(await read(page, compose({ extra: `<div aria-label="Attachment: offer.pdf"></div>` }))).toMatchObject({ files: 1 });
  expect(await read(page, compose() + compose())).toEqual({ gigradarCompose: 1, site: "mail.google.com", top: true, sends: 2, boxes: 2 });
  expect(await read(page, "")).toMatchObject({ sends: 0 });
});
