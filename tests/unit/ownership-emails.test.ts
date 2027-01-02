import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DigestOutcome,
  sendDigestOffEmail,
  sendOwnershipDeclinedEmail,
  sendOwnershipHandedOverEmail,
  sendOwnershipRequestEmail,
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

const MOVED_ALL = { billing: true, wallet: true };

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

  it("asks the admin to accept, with the link and the expiry time", async () => {
    const acceptUrl = "https://app.example/ownership-transfer/tok_1";
    const ok = await sendOwnershipRequestEmail({
      email: "sam@example.com",
      organizationName: "Acme Ops",
      requesterName: "Alex Rivera",
      acceptUrl,
      expiresAt: new Date("2026-12-10T23:30:00Z"),
    });

    expect(ok).toBe(true);
    const sent = lastSent();
    expect(sent.to).toBe("sam@example.com");
    expect(sent.subject).toBe(
      "Alex Rivera wants to make you the Owner of Acme Ops"
    );
    expect(sent.text).toContain(
      "Alex Rivera asked you to become the Owner of Acme Ops on KeeperHub. Nothing changes until you accept."
    );
    expect(sent.text).toContain(
      "with an emailed code and your authenticator code. If you have not set up two-factor authentication, do it under Account security first."
    );
    // UTC time, so every reader sees the same moment.
    expect(sent.text).toContain(
      "The request expires on 10 Dec 2026, 23:30 UTC."
    );
    expect(sent.text).toContain(`Review the request: ${acceptUrl}`);
    expect(sent.html).toContain(`href="${acceptUrl}"`);
    expect(sent.text).toContain("decline the request or ignore this email");
    // Deleting is switched off.
    expect(sent.text).not.toMatch(/delet/i);
  });

  it("asks wallet admins to confirm with their wallet", async () => {
    await sendOwnershipRequestEmail({
      email: "sam@example.com",
      organizationName: "Acme Ops",
      requesterName: "Alex Rivera",
      acceptUrl: "https://app.example/ownership-transfer/tok_1",
      expiresAt: new Date("2026-12-10T00:00:00Z"),
      walletAccount: true,
    });
    const { text } = lastSent();
    expect(text).toContain(
      "confirm it is you with your wallet, plus any codes you turned on."
    );
    expect(text).not.toContain("authenticator");
    // The powers name the members' two-factor rule; no 2FA setup is asked.
    expect(text).not.toContain("two-factor authentication");
  });

  it("tells the owner the admin declined", async () => {
    await sendOwnershipDeclinedEmail({
      ...BASE,
      email: "alex@example.com",
      organizationName: "Acme Ops",
      adminName: "Sam Lee",
    });
    const sent = lastSent();
    expect(sent.to).toBe("alex@example.com");
    expect(sent.subject).toBe(
      "Sam Lee declined to become the Owner of Acme Ops"
    );
    expect(sent.text).toContain("Nothing changed: you are still the Owner.");
    expect(sent.text).toContain(BASE.settingsUrl);
  });

  it("tells the new owner who handed it over, with a settings link", async () => {
    const ok = await sendOwnershipTransferredEmail({
      ...BASE,
      organizationName: "Acme Ops",
      previousOwnerName: "Alex Rivera",
      moved: MOVED_ALL,
    });

    expect(ok).toBe(true);
    const sent = lastSent();
    expect(sent.to).toBe("sam@example.com");
    expect(sent.subject).toBe("You are now the Owner of Acme Ops on KeeperHub");
    expect(sent.text).toContain(
      "You accepted Alex Rivera's request: you are now the Owner of Acme Ops on KeeperHub. Alex Rivera is now an Admin."
    );
    // The money powers that moved, and the 2FA they ask for.
    for (const power of [
      "withdraw funds",
      "export its private key",
      "release held payments",
      "manage billing and plans",
      "require two-factor for all members",
      "export the audit trail",
    ]) {
      expect(sent.text).toContain(power);
    }
    expect(sent.text).toContain("two-factor authentication");
    expect(sent.text).toContain(
      "Failure alerts now come to you unless people are picked under Settings > Organization > Alerts > Who gets alerts."
    );
    expect(sent.text).toContain(
      "Billing receipts and the organization wallet's email now go to you."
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
      moved: MOVED_ALL,
    });

    const sent = lastSent();
    expect(sent.to).toBe("alex@example.com");
    expect(sent.subject).toBe("You are now an Admin of Acme Ops on KeeperHub");
    expect(sent.text).toContain(
      "Sam Lee accepted your request and is now the Owner of Acme Ops. You are now an Admin"
    );
    expect(sent.text).toContain(
      "and API keys you created now act as an Admin. Withdrawing funds, exporting the wallet key, held payments, billing and plans, requiring two-factor for all members, and exporting the audit trail are now up to Sam Lee."
    );
    expect(sent.text).toContain(
      "Failure alerts now go to Sam Lee unless people are picked under Settings > Organization > Alerts > Who gets alerts."
    );
    expect(sent.text).toContain(
      "Billing receipts and the organization wallet's email now go to Sam Lee."
    );
    expect(sent.text).toContain(
      `If you did not send this request, change your password, sign out your other sessions under Account security, and contact ${SUPPORT_EMAIL}.`
    );
  });

  it.each([
    [
      { billing: true, wallet: false },
      "Billing receipts now go to you.",
      "wallet's email",
    ],
    [
      { billing: false, wallet: true },
      "Billing receipts keep going to the billing email already on file. The organization wallet's email now goes to you.",
      "Billing receipts now go",
    ],
    [
      { billing: false, wallet: false },
      "Billing receipts keep going to the billing email already on file.",
      "wallet's email",
    ],
  ])("says only what moved: %o", async (moved, said, notSaid) => {
    await sendOwnershipTransferredEmail({
      ...BASE,
      organizationName: "Acme Ops",
      previousOwnerName: "Alex Rivera",
      moved,
    });

    expect(lastSent().text).toContain(said);
    expect(lastSent().text).not.toContain(notSaid);
  });

  it("speaks to wallet accounts about signing, not passwords or 2FA", async () => {
    await sendOwnershipTransferredEmail({
      ...BASE,
      organizationName: "Acme Ops",
      previousOwnerName: "Alex Rivera",
      moved: MOVED_ALL,
      walletAccount: true,
    });
    const toNew = lastSent().text;
    expect(toNew).toContain("sign with your wallet");
    expect(toNew).not.toContain("two-factor authentication");

    await sendOwnershipHandedOverEmail({
      ...BASE,
      organizationName: "Acme Ops",
      newOwnerName: "Sam Lee",
      moved: MOVED_ALL,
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
      moved: MOVED_ALL,
    });

    const sent = lastSent();
    expect(sent.subject).not.toMatch(/[\r\n]/);
    expect(sent.html).not.toContain("<img src=x");
    expect(sent.html).not.toContain("<b>Org</b>");
    expect(sent.html).toContain("&lt;b&gt;Org&lt;/b&gt;");
  });

  const DIGEST: [DigestOutcome, string, string | null][] = [
    [
      "taken_over",
      "The execution digest now comes to you instead of Alex Rivera.",
      "The execution digest now goes to Sam Lee instead of you. You can subscribe again under Settings > Organization > Notifications.",
    ],
    [
      "left_to_others",
      "You chose not to get the execution digest. Alex Rivera no longer gets it either. Its other subscribers still do.",
      "Sam Lee chose not to get the execution digest in your place, so you no longer get it. Its other subscribers still do. You can subscribe again under Settings > Organization > Notifications.",
    ],
    [
      "turned_off",
      "You chose not to get the execution digest and nobody else gets it, so it is turned off. You can turn it on under Settings > Organization > Notifications.",
      "Sam Lee chose not to get the execution digest in your place and nobody else gets it, so it is turned off. You can turn it on again under Settings > Organization > Notifications.",
    ],
    [
      "ignored",
      "Your choice about the execution digest was not used, because it no longer applied when you accepted. Check the digest under Settings > Organization > Notifications.",
      null,
    ],
  ];

  it.each(DIGEST)(
    "tells both people what happened to the digest: %s",
    async (digest, toNew, toPrevious) => {
      const shared = {
        ...BASE,
        organizationName: "Acme Ops",
        moved: MOVED_ALL,
        digest,
      };
      await sendOwnershipTransferredEmail({
        ...shared,
        previousOwnerName: "Alex Rivera",
      });
      expect(lastSent().text).toContain(toNew);
      await sendOwnershipHandedOverEmail({
        ...shared,
        newOwnerName: "Sam Lee",
      });
      if (toPrevious) {
        expect(lastSent().text).toContain(toPrevious);
      } else {
        expect(lastSent().text).not.toContain("execution digest");
      }
    }
  );

  it("does not mention the digest when there was no choice", async () => {
    const shared = { ...BASE, organizationName: "Acme Ops", moved: MOVED_ALL };
    await sendOwnershipTransferredEmail({
      ...shared,
      previousOwnerName: "Alex Rivera",
    });
    expect(lastSent().text).not.toContain("execution digest");
    await sendOwnershipHandedOverEmail({ ...shared, newOwnerName: "Sam Lee" });
    expect(lastSent().text).not.toContain("execution digest");
  });

  it("says the digest was turned off, and how to turn it on", async () => {
    await sendDigestOffEmail({
      email: "sam@example.com",
      organizationName: "Acme <Ops>",
      settingsUrl: "https://app.example/settings/org_1/notifications",
    });
    const sent = lastSent();
    expect(sent.subject).toBe("The execution digest for Acme <Ops> is off");
    expect(sent.html).toContain("Acme &lt;Ops&gt;");
    expect(sent.text).toContain("This does not stop or change your workflows.");
    expect(sent.text).toContain(
      "Open notification settings: https://app.example/settings/org_1/notifications"
    );
    expect(sent.text).toContain(
      "You get this because you are an owner or admin of Acme <Ops>."
    );
  });
});
