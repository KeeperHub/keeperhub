import { afterEach, describe, expect, it, vi } from "vitest";
import { sendVerificationOTP } from "@/lib/email";
import { organizationSubject } from "@/lib/mfa/step-up-subject";

const textFor = (name: string): string =>
  organizationSubject("Delete the organization", { id: "org_1", name }).text;

describe("what a confirmation says", () => {
  it("names the organization and its ID", () => {
    expect(textFor("Acme")).toBe("Delete the organization Acme (org_1)");
  });

  it("keeps a chosen name on one line, without hidden characters", () => {
    expect(textFor("A\nNonce: 1\u202e\u200b B\t")).toBe(
      "Delete the organization A Nonce: 1 B (org_1)"
    );
  });

  it("shortens a long name but never the ID", () => {
    expect(textFor("x".repeat(500))).toBe(
      `Delete the organization ${"x".repeat(80)}... (org_1)`
    );
  });
});

describe("the code email", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function sentBody(confirms?: string): Promise<string> {
    vi.stubEnv("SENDGRID_API_KEY", "test-key");
    const fetchMock = vi.fn(async () => new Response("", { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    await sendVerificationOTP({
      email: "ada@example.com",
      otp: "123456",
      type: "confirm-action",
      confirms,
    });
    return JSON.stringify(fetchMock.mock.calls);
  }

  it("says what the code confirms, escaped in the HTML", async () => {
    const body = await sentBody("Delete the organization <b>A</b> (org_1)");
    expect(body).toContain(
      "<strong>Delete the organization &lt;b&gt;A&lt;/b&gt; (org_1)</strong>"
    );
    expect(body).toContain(
      "It confirms: Delete the organization <b>A</b> (org_1)"
    );
  });

  it("adds nothing when the code is for no organization", async () => {
    expect(await sentBody()).not.toContain("It confirms");
  });
});
