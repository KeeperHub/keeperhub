import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("ioredis", () => ({ Redis: class {} }));

import { auth } from "@/lib/auth";

type Hook = (data: { user: Record<string, unknown> }) => Promise<void>;

describe("signing up again with an address that is already known", () => {
  const send = vi.spyOn(auth.api, "sendVerificationOTP");
  const signUpAgain = (emailVerified: boolean): Promise<void> => {
    const hook = auth.options.emailAndPassword.onExistingUserSignUp;
    return (hook as unknown as Hook)({
      user: { id: "user-1", email: "ada@example.com", emailVerified },
    });
  };

  beforeEach(() => {
    send.mockReset();
    send.mockResolvedValue({ success: true });
  });

  it("sends a code when nobody confirmed the address", async () => {
    await signUpAgain(false);

    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        body: { email: "ada@example.com", type: "email-verification" },
      })
    );
  });

  it("sends nothing to a confirmed address", async () => {
    await signUpAgain(true);

    expect(send).not.toHaveBeenCalled();
  });
});
