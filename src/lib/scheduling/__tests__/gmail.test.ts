import { afterEach, describe, expect, it, vi } from "vitest";
import { getValidAccessToken, loadTokenSet } from "../../auth/oauth2.js";
import { resolveOAuthClientCredentials } from "../../auth/oauth-credentials.js";
import { GMAIL_PROVIDER, GMAIL_SEND_PROVIDER, GMAIL_SEND_SCOPE } from "../../auth/oauth-providers/gmail.js";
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
