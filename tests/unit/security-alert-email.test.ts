import { afterEach, expect, it, vi } from "vitest";
import { sendSecurityAlertEmail } from "@/lib/email";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("shows a person's name as text, never as HTML", async () => {
  vi.stubEnv("SENDGRID_API_KEY", "test-key");
  const fetchMock = vi
    .fn()
    .mockResolvedValue(new Response("", { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);

  await sendSecurityAlertEmail({
    email: "owner@example.com",
    actionPhrase: "exported a wallet private key",
    actorLabel: '<a href="https://evil.example">Verify</a>',
    when: new Date("2026-12-23T00:00:00Z"),
    resourceType: "<b>wallet</b>",
  });

  const { content } = JSON.parse(fetchMock.mock.calls[0][1].body) as {
    content: { type: string; value: string }[];
  };
  const html = content.find((c) => c.type === "text/html")?.value ?? "";
  expect(html).toContain("&lt;a href=&quot;https://evil.example&quot;&gt;");
  expect(html).not.toContain('<a href="https://evil.example"');
  expect(html).not.toContain("<b>wallet</b>");
});
