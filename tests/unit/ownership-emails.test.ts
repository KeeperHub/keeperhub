import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  sendOwnershipHandedOverEmail,
  sendOwnershipTransferredEmail,
} from "@/lib/email";
import { SUPPORT_EMAIL } from "@/lib/social-links";

type Sent = {
  personalizations: { to: { email: string }[]; subject: string }[];
  content: { type: string; value: string }[];
};

const fetchMock = vi.fn();

function lastSent(): {
  subject: string;
  to: string;
  text: string;
  html: string;
} {
  const body = JSON.parse(fetchMock.mock.calls.at(-1)?.[1].body) as Sent;
  const part = (type: string): string =>
    body.content.find((c) => c.type === type)?.value ?? "";
  return {
    subject: body.personalizations[0].subject,
    to: body.personalizations[0].to[0].email,
    text: part("text/plain"),
    html: part("text/html"),
  };
}

const BASE = {
  email: "sam@example.com",
  settingsUrl: "https://app.example/settings/org_1/organization",
};

describe("ownership emails", () => {
  beforeEach(() => {
    vi.stubEnv("SENDGRID_API_KEY", "test-key");
    fetchMock.mockReset().mockResolvedValue(new Response("", { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("tells the new owner who handed it over, with a settings link", async () => {
    const ok = await sendOwnershipTransferredEmail({
      ...BASE,
      organizationName: "Acme Ops",
      previousOwnerName: "Alex Rivera",
    });

    expect(ok).toBe(true);
    const sent = lastSent();
    expect(sent.to).toBe("sam@example.com");
    expect(sent.subject).toBe("You are now the Owner of Acme Ops on KeeperHub");
    expect(sent.text).toContain(
      "Alex Rivera made you the Owner of Acme Ops on KeeperHub. Alex Rivera is now an Admin."
    );
    // The money powers that moved, and the 2FA they ask for.
    for (const power of [
      "withdraw funds",
      "export its private key",
      "release held payments",
      "manage billing and plans",
      "export the audit trail",
      "delete the organization",
    ]) {
      expect(sent.text).toContain(power);
    }
    expect(sent.text).toContain("two-factor authentication");
    expect(sent.text).toContain(
      "Failure alerts now come to you unless people are picked under Settings > Organization > Alerts > Who gets alerts."
    );
    expect(sent.text).toContain(
      "Billing receipts keep going to the billing email already on file."
    );
    expect(sent.text).toContain(BASE.settingsUrl);
    expect(sent.html).toContain(`href="${BASE.settingsUrl}"`);
    expect(sent.html).toContain("Open organization settings");
  });

  it("tells the old owner they are now an admin", async () => {
    await sendOwnershipHandedOverEmail({
      ...BASE,
      email: "alex@example.com",
      organizationName: "Acme Ops",
      newOwnerName: "Sam Lee",
    });

    const sent = lastSent();
    expect(sent.to).toBe("alex@example.com");
    expect(sent.subject).toBe("You are now an Admin of Acme Ops on KeeperHub");
    expect(sent.text).toContain(
      "You transferred ownership of Acme Ops to Sam Lee. You are now an Admin"
    );
    expect(sent.text).toContain(
      "withdrawing funds, exporting the wallet key, held payments, billing and plans, exporting the audit trail, and deleting the organization are now up to Sam Lee."
    );
    expect(sent.text).toContain(
      "Failure alerts now go to Sam Lee unless people are picked under Settings > Organization > Alerts > Who gets alerts."
    );
    expect(sent.text).toContain(
      `If you did not do this, change your password, sign out your other sessions under Account security, and contact ${SUPPORT_EMAIL}.`
    );
  });

  it("speaks to wallet accounts about signing, not passwords or 2FA", async () => {
    await sendOwnershipTransferredEmail({
      ...BASE,
      organizationName: "Acme Ops",
      previousOwnerName: "Alex Rivera",
      walletAccount: true,
    });
    const toNew = lastSent().text;
    expect(toNew).toContain("sign with your wallet");
    expect(toNew).not.toContain("two-factor");

    await sendOwnershipHandedOverEmail({
      ...BASE,
      organizationName: "Acme Ops",
      newOwnerName: "Sam Lee",
      walletAccount: true,
    });
    const toOld = lastSent().text;
    expect(toOld).not.toContain("password");
    expect(toOld).toContain(
      `sign out your other sessions under Account security and contact ${SUPPORT_EMAIL}.`
    );
  });

  it("escapes names in the HTML and keeps the subject on one line", async () => {
    await sendOwnershipTransferredEmail({
      ...BASE,
      organizationName: "Evil\r\nBcc: x@y.z <b>Org</b>",
      previousOwnerName: '<img src=x onerror="alert(1)">',
    });

    const sent = lastSent();
    expect(sent.subject).not.toMatch(/[\r\n]/);
    expect(sent.html).not.toContain("<img src=x");
    expect(sent.html).not.toContain("<b>Org</b>");
    expect(sent.html).toContain("&lt;b&gt;Org&lt;/b&gt;");
  });
});
