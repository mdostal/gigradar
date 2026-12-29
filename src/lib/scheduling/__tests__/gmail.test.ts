import { afterEach, describe, expect, it, vi } from "vitest";
import { getValidAccessToken, loadTokenSet } from "../../auth/oauth2.js";
import { resolveOAuthClientCredentials } from "../../auth/oauth-credentials.js";
import { GMAIL_PROVIDER, GMAIL_SEND_PROVIDER, GMAIL_SEND_SCOPE } from "../../auth/oauth-providers/gmail.js";
import { gmailMime } from "../../outbound/mime.js";
import { prepareGmailDelivery, readGmailSchedulingThread } from "../gmail.js";
import type { SchedulingRequest } from "../requests.js";

vi.mock("../../auth/oauth2.js", () => ({ getValidAccessToken: vi.fn(), loadTokenSet: vi.fn() }));
vi.mock("../../auth/oauth-credentials.js", () => ({ resolveOAuthClientCredentials: vi.fn() }));

const request: SchedulingRequest = {
  id: 1, account: "owner@example.test", sourceId: "mail", channel: "mail", messageId: "first", threadId: "thread",
  gigKey: null, sender: "Recruiter <recruiter@example.test>", receivedAt: 1700000000000,
  meetingType: "technical", state: "drafted", draft: "https://booking.example/technical",
};
const original = {
  id: "first", payload: { headers: [
    { name: "From", value: request.sender },
    { name: "Message-Id", value: "<first@example.test>" },
    { name: "Subject", value: "Technical interview" },
  ] },
};
const credentials = { gmailClientId: "client", gmailClientSecret: "invented" };
const source = { id: "mail", enabled: true, settings: credentials };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("Gmail scheduling transport", () => {
  it("reads the exact thread with the separate read token", async () => {
    vi.mocked(getValidAccessToken).mockResolvedValue("read-token");
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ emailAddress: request.account }))
      .mockResolvedValueOnce(Response.json({ messages: [original, { id: "reply", labelIds: ["SENT"], internalDate: String(request.receivedAt + 1) }] }));
    vi.stubGlobal("fetch", fetch);
    expect(await readGmailSchedulingThread(source, request, AbortSignal.timeout(1000))).toMatchObject({ replied: true });
    expect(getValidAccessToken).toHaveBeenCalledWith(GMAIL_PROVIDER, "mail", "local", "client", "invented");
    expect(fetch.mock.calls[1]).toEqual([
      "https://gmail.googleapis.com/gmail/v1/users/me/threads/thread?format=metadata",
      expect.objectContaining({ headers: { Authorization: "Bearer read-token" } }),
    ]);
  });

  it("checks the write identity and sends a threaded MIME reply with only the write token", async () => {
    vi.mocked(loadTokenSet).mockResolvedValue({ accessToken: "write-token", refreshToken: "refresh", expiresAt: 1, scope: GMAIL_SEND_SCOPE });
    vi.mocked(resolveOAuthClientCredentials).mockReturnValue({ clientId: "client", clientSecret: "invented" });
    vi.mocked(getValidAccessToken).mockResolvedValue("write-token");
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ email: request.account, verified_email: true }))
      .mockResolvedValueOnce(Response.json({ id: "outgoing" }));
    vi.stubGlobal("fetch", fetch);
    const send = await prepareGmailDelivery(source, request, original, AbortSignal.timeout(1000));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await send()).toBe("outgoing");
    expect(getValidAccessToken).toHaveBeenCalledWith(GMAIL_SEND_PROVIDER, "mail", "local", "client", "invented");
    const [url, posted] = fetch.mock.calls[1]!;
    expect(url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    expect(posted).toMatchObject({ method: "POST", headers: { Authorization: "Bearer write-token" } });
    const body = JSON.parse(posted.body);
    expect(body.threadId).toBe("thread");
    expect(Buffer.from(body.raw, "base64url").toString()).toContain('charset="UTF-8"\r\nContent-Transfer-Encoding: base64');
    expect(Buffer.from(body.raw, "base64url").toString()).toContain("In-Reply-To: <first@example.test>");
  });

  it("refuses a read-only grant or consent by another account", async () => {
    const stored = { accessToken: "token", refreshToken: "refresh", expiresAt: 1, scope: GMAIL_PROVIDER.scope };
    vi.mocked(loadTokenSet).mockResolvedValue(stored);
    await expect(prepareGmailDelivery(source, request, original, AbortSignal.timeout(1000))).rejects.toThrow("Enable Gmail sending");
    expect(getValidAccessToken).not.toHaveBeenCalled();

    vi.mocked(loadTokenSet).mockResolvedValue({ ...stored, scope: GMAIL_SEND_SCOPE });
    vi.mocked(resolveOAuthClientCredentials).mockReturnValue({ clientId: "client", clientSecret: "invented" });
    vi.mocked(getValidAccessToken).mockResolvedValue("other-token");
    const fetch = vi.fn().mockResolvedValue(Response.json({ email: "other@example.test", verified_email: true }));
    vi.stubGlobal("fetch", fetch);
    await expect(prepareGmailDelivery(source, request, original, AbortSignal.timeout(1000))).rejects.toThrow("another mailbox");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

it.each(["founder@remail.wellfound.com", "person@relay.test"])("sends pure 7bit including quoted history to %s", async sender => {
  vi.mocked(loadTokenSet).mockResolvedValue({ accessToken: "token", refreshToken: "refresh", expiresAt: 1, scope: GMAIL_SEND_SCOPE });
  vi.mocked(resolveOAuthClientCredentials).mockReturnValue({ clientId: "client", clientSecret: "invented" });
  vi.mocked(getValidAccessToken).mockResolvedValue("token");
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ email: request.account, verified_email: true }))
    .mockResolvedValueOnce(Response.json({ id: "sent" }));
  vi.stubGlobal("fetch", fetch);
  const headers = [{ name: "From", value: sender }, { name: "Message-ID", value: "<first@example.test>" },
    { name: "Subject", value: "Re: “Meet” — Thu" }];
  const draft = "I’m free—thanks…\nOn Thu at 1:20\u202fAM:\n> “Hello”";
  const send = await prepareGmailDelivery(source, { ...request, sender, draft }, { id: "first", payload: { headers } },
    AbortSignal.timeout(1000), ["relay.test"]);
  await send();
  const raw = Buffer.from(JSON.parse(fetch.mock.calls[1]![1].body).raw, "base64url").toString();
  expect(raw).not.toMatch(/[^\t\r\n -~]|\?{3}/);
  expect(raw).toContain('Subject: Re: "Meet" -- Thu');
  expect(raw).toContain('charset="us-ascii"\r\nContent-Transfer-Encoding: 7bit');
  expect(raw.split("\r\n\r\n")[1]).toBe("I'm free--thanks...\r\nOn Thu at 1:20 AM:\r\n> \"Hello\"");
});

it.each(["{{name}}", "â€”", "�", "a\u200bb", "café"])("blocks %j before Gmail access", async draft => {
  const sender = "a@remail.wellfound.com";
  const headers = [{ name: "From", value: sender }, { name: "Message-ID", value: "<first@example.test>" }];
  vi.stubGlobal("fetch", vi.fn());
  await expect(prepareGmailDelivery(source, { ...request, sender, draft }, { id: "first", payload: { headers } },
    AbortSignal.timeout(1000))).rejects.toThrow("Outbound verification failed");
  expect(fetch).not.toHaveBeenCalled();
});

describe("the one address a reply goes to", () => {
  const prepare = (from: string[], sender = from[0]!) => prepareGmailDelivery(source, { ...request, sender },
    { id: "first", payload: { headers: [...from.map((value) => ({ name: "From", value })), { name: "Message-ID", value: "<first@example.test>" }] } }, AbortSignal.timeout(1000));

  it.each([
    ["Kim <kim@example.com> <priya@example.com>"], ["kim@example.com, priya@example.com"], ["Kim <kim@example.com>, Priya <priya@example.com>"],
    ["Team: kim@example.com;"], ["kim@example.com\r\nBcc: priya@example.com"], ["Kim\r\nBcc: priya@example.com\r\nX: <kim@example.com>"],
    ["kim@example.com", "priya@example.com"],
  ])("refuses %j before Gmail access", async (...from) => {
    vi.stubGlobal("fetch", vi.fn());
    await expect(prepare(from)).rejects.toThrow("headers required to reply");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends to the address alone, without the name", async () => {
    vi.mocked(loadTokenSet).mockResolvedValue({ accessToken: "token", refreshToken: "refresh", expiresAt: 1, scope: GMAIL_SEND_SCOPE });
    vi.mocked(resolveOAuthClientCredentials).mockReturnValue({ clientId: "client", clientSecret: "invented" });
    vi.mocked(getValidAccessToken).mockResolvedValue("token");
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ email: request.account, verified_email: true })).mockResolvedValueOnce(Response.json({ id: "sent" }));
    vi.stubGlobal("fetch", fetch);
    await (await prepare(['"Doe, Jane" <jane@example.com>']))();
    expect(Buffer.from(JSON.parse(fetch.mock.calls[1]![1].body).raw, "base64url").toString()).toMatch(/\r\nTo: jane@example\.com\r\n/);
  });

  it("builds no mail for more than one recipient", () => {
    const mail = { from: "owner@example.test", subject: "Hi", body: "Hi" };
    for (const recipient of ["kim@example.com, priya@example.com", "kim@example.com\r\nBcc: priya@example.com", "Kim <kim@example.com> <priya@example.com>", ""]) {
      expect(() => gmailMime({ ...mail, recipient }), recipient).toThrow("exactly one");
    }
    expect(() => gmailMime({ ...mail, from: "owner@example.test\r\nBcc: priya@example.com", recipient: "kim@example.com" })).toThrow("exactly one");
  });
});
