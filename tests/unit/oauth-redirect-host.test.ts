import { describe, expect, it } from "vitest";
import { getRedirectDisplayHost } from "@/app/oauth/authorize/_lib/redirect-host";
import { oauthRegisterSchema } from "@/lib/schemas/oauth";

describe("getRedirectDisplayHost", () => {
  it("returns the host of an https redirect URI", () => {
    expect(getRedirectDisplayHost("https://app.example.com/cb?x=1")).toBe(
      "app.example.com"
    );
  });

  it("keeps the port", () => {
    expect(getRedirectDisplayHost("http://localhost:8080/callback")).toBe(
      "localhost:8080"
    );
  });

  it("falls back to the scheme for custom-scheme URIs without a host", () => {
    expect(getRedirectDisplayHost("myapp:/cb")).toBe("myapp:");
  });

  it("returns the raw value when it cannot be parsed", () => {
    expect(getRedirectDisplayHost("not a url")).toBe("not a url");
  });
});

describe("oauthRegisterSchema client_name cap", () => {
  const base = { redirect_uris: ["https://app.example.com/cb"] };

  it("accepts 100 characters", () => {
    const r = oauthRegisterSchema.safeParse({
      ...base,
      client_name: "a".repeat(100),
    });
    expect(r.success).toBe(true);
  });

  it("truncates names longer than 100 characters", () => {
    const r = oauthRegisterSchema.safeParse({
      ...base,
      client_name: "a".repeat(150),
    });
    expect(r.success && r.data.client_name).toBe("a".repeat(100));
  });

  it("trims surrounding whitespace", () => {
    const r = oauthRegisterSchema.safeParse({
      ...base,
      client_name: "  App  ",
    });
    expect(r.success && r.data.client_name).toBe("App");
  });
});
