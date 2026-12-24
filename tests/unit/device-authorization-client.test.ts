import { afterEach, describe, expect, it, vi } from "vitest";
import { approveCliLogin } from "@/lib/device-authorization-client";

describe("approveCliLogin", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the code and the factors to our own endpoint", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response("{}")));
    vi.stubGlobal("fetch", fetchMock);
    await approveCliLogin("ABCD1234", "org_1", { code: "123456" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/api/user/cli-login");
    expect(init).toMatchObject({ method: "POST", credentials: "include" });
    expect(JSON.parse(init.body as string)).toEqual({
      userCode: "ABCD1234",
      organizationId: "org_1",
      code: "123456",
    });
  });
});
