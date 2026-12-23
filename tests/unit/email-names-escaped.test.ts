import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  sendApiKeyChangeEmail,
  sendInvitationEmail,
  sendNewDeviceEmail,
  sendSecurityAlertEmail,
} from "@/lib/email";

const NAME = '<a href="https://evil.example">Verify</a>';
const when = new Date("2026-12-23T00:00:00Z");
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubEnv("SENDGRID_API_KEY", "test-key");
  fetchMock.mockReset().mockResolvedValue(new Response("", { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const EMAILS: [string, () => Promise<unknown>, number][] = [
  [
    "security alert",
    () =>
      sendSecurityAlertEmail({
        email: "owner@example.com",
        actionPhrase: "exported a wallet private key",
        actorLabel: NAME,
        when,
        resourceType: NAME,
      }),
    2,
  ],
  [
    "invitation",
    () =>
      sendInvitationEmail({
        inviteeEmail: "sam@example.com",
        inviterName: NAME,
        organizationName: `${NAME}\r\nBcc: x@example.com`,
        role: "admin",
        inviteLink: "https://app.example/accept?a=1&b=2",
      }),
    2,
  ],
  [
    "API key",
    () =>
      sendApiKeyChangeEmail({
        email: "sam@example.com",
        action: "created",
        tokenName: NAME,
        keyPrefix: "kh_1",
        when,
      }),
    1,
  ],
  [
    "new device",
    () =>
      sendNewDeviceEmail({
        email: "sam@example.com",
        ip: null,
        country: NAME,
        device: NAME,
        when,
      }),
    2,
  ],
];

it.each(EMAILS)(
  "%s email shows names as text, never as HTML",
  async (_name, send, times) => {
    await send();
    const { content, personalizations } = JSON.parse(
      fetchMock.mock.calls[0][1].body
    ) as {
      content: { type: string; value: string }[];
      personalizations: { subject: string }[];
    };
    const html = content.find((c) => c.type === "text/html")?.value ?? "";
    expect(html).not.toContain(NAME);
    expect(
      html.split("&lt;a href=&quot;https://evil.example&quot;&gt;")
    ).toHaveLength(times + 1);
    expect(personalizations[0].subject).not.toMatch(/[\r\n]/);
  }
);
