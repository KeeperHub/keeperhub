import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendSecurityAlertEmail, sendWalletEmailCode } from "@/lib/email";

type Sent = {
  personalizations: { subject: string }[];
  content: { type: string; value: string }[];
};

// Right-to-left override, written as a code so the source shows no hidden text.
const RLO = String.fromCharCode(0x20_2e);
const fetchMock = vi.fn();

function lastSent(): { subject: string; text: string; html: string } {
  const body = JSON.parse(fetchMock.mock.calls.at(-1)?.[1].body) as Sent;
  const part = (type: string): string =>
    body.content.find((c) => c.type === type)?.value ?? "";
  return {
    subject: body.personalizations[0].subject,
    text: part("text/plain"),
    html: part("text/html"),
  };
}

beforeEach(() => {
  vi.stubEnv("SENDGRID_API_KEY", "test-key");
  fetchMock.mockReset().mockResolvedValue(new Response("", { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("sendWalletEmailCode", () => {
  it("strips hidden characters from names and warns not to pass the code on", async () => {
    await sendWalletEmailCode({
      email: "ops@example.com",
      code: "123456",
      organizationName: "Acme\nBcc: x@evil.test",
      walletLabel: "Ops",
      requestedBy: `Ada${RLO}evil`,
      expiresInMinutes: 10,
    });
    const sent = lastSent();
    expect(sent.subject).toBe(
      "Confirm the wallet email for Acme Bcc: x@evil.test - KeeperHub"
    );
    expect(sent.text).not.toContain(RLO);
    expect(sent.text).toContain("Ada evil is adding a wallet");
    expect(sent.text).toContain("Your code is: 123456");
    expect(sent.text).toContain(
      "Only share this code with the person adding the wallet"
    );
    expect(sent.text).toContain("It expires in 10 minutes.");
    expect(sent.html).toContain("123456");
  });
});

describe("sendSecurityAlertEmail", () => {
  it("lists the detail lines, escaped in the HTML part", async () => {
    await sendSecurityAlertEmail({
      email: "owner@example.com",
      actionPhrase: "added an org wallet",
      actorLabel: "<i>Ada</i>",
      when: new Date(0),
      resourceType: "org_wallet",
      details: ["Wallet: <b>Ops</b> (0xabc)"],
    });
    const sent = lastSent();
    expect(sent.text).toContain("Wallet: <b>Ops</b> (0xabc)");
    expect(sent.html).toContain("Wallet: &lt;b&gt;Ops&lt;/b&gt; (0xabc)");
    // The detail lines replace the raw resource type.
    expect(sent.text).not.toContain("Resource:");
    expect(sent.html).toContain("&lt;i&gt;Ada&lt;/i&gt; added an org wallet");
  });
});
