import { afterEach, expect, it, vi } from "vitest";
import { verifySignupEmail } from "@/lib/auth/verify-signup-email";

const INPUT = {
  email: "ada@example.com",
  otp: "123456",
  password: "owner-pass-1",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

it("sends the typed password with the code and passes on a refusal", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValue(Response.json({ error: "Wrong code" }, { status: 400 }));
  vi.stubGlobal("fetch", fetchMock);

  expect(await verifySignupEmail(INPUT)).toEqual({
    ok: false,
    error: "Wrong code",
  });
  expect(fetchMock.mock.calls[0][1].method).toBe("POST");
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(INPUT);
});
