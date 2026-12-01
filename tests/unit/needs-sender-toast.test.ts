import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetSession, mockWarning } = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockWarning: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { warning: mockWarning } }));
vi.mock("@/lib/auth-client", () => ({
  authClient: { getSession: mockGetSession },
}));

import { toastStepsNeedingSender } from "@/lib/client/needs-sender-toast";

const COPY = { stepsNeedingSender: [{ nodeId: "swap", label: "Swap USDC" }] };
const SIGNED_IN =
  "1 step used a Safe that isn't in your organization's wallets and needs a sender: \"Swap USDC\". Pick one under Web3 Connection in that step before running.";
const SIGN_IN_FIRST =
  '1 step used the original workflow\'s Safe and needs a sender: "Swap USDC". Sign in to pick a sender for that step before running.';

// The helper returns nothing; let its session read and toast run.
async function settled(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function session(user: Record<string, unknown>) {
  return { data: { user, session: {} }, error: null };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("toastStepsNeedingSender", () => {
  // The session a Hub copy gets from signInAnonymously() just before it copies.
  it("tells an anonymous Hub copy to sign in, as the editor hides the picker", async () => {
    mockGetSession.mockResolvedValue(
      session({
        id: "u1",
        name: "Anonymous",
        email: "temp-u1@http://localhost:3000",
        isAnonymous: true,
      })
    );
    toastStepsNeedingSender(COPY);
    await settled();
    expect(mockWarning).toHaveBeenCalledWith(SIGN_IN_FIRST, {
      closeButton: true,
      duration: Number.POSITIVE_INFINITY,
    });
  });

  it("reads the plugin's flag even with a real-looking name and email", async () => {
    mockGetSession.mockResolvedValue(
      session({ name: "Ada", email: "ada@example.com", isAnonymous: true })
    );
    toastStepsNeedingSender(COPY);
    await settled();
    expect(mockWarning).toHaveBeenCalledWith(SIGN_IN_FIRST, expect.anything());
  });

  it("points a signed-in user at the Web3 Connection field", async () => {
    mockGetSession.mockResolvedValue(
      session({ name: "Ada", email: "ada@example.com", isAnonymous: false })
    );
    toastStepsNeedingSender(COPY);
    await settled();
    expect(mockWarning).toHaveBeenCalledWith(SIGNED_IN, expect.anything());
  });

  it("keeps the signed-in wording when the session cannot be read", async () => {
    mockGetSession.mockResolvedValue({ data: null, error: { status: 500 } });
    toastStepsNeedingSender(COPY);
    await settled();
    expect(mockWarning).toHaveBeenCalledWith(SIGNED_IN, expect.anything());

    mockWarning.mockClear();
    mockGetSession.mockRejectedValue(new Error("offline"));
    toastStepsNeedingSender(COPY);
    await settled();
    expect(mockWarning).toHaveBeenCalledWith(SIGNED_IN, expect.anything());
  });

  it("swallows a toast that throws, so nothing goes unhandled", async () => {
    mockGetSession.mockResolvedValue(
      session({ name: "Ada", email: "ada@example.com", isAnonymous: false })
    );
    mockWarning.mockImplementationOnce(() => {
      throw new Error("toaster gone");
    });
    toastStepsNeedingSender(COPY);
    await settled();
    expect(mockWarning).toHaveBeenCalledTimes(1);
  });

  it("shows nothing, and reads no session, when no step needs a sender", async () => {
    toastStepsNeedingSender({ stepsNeedingSender: [] });
    toastStepsNeedingSender({});
    await settled();
    expect(mockWarning).not.toHaveBeenCalled();
    expect(mockGetSession).not.toHaveBeenCalled();
  });
});
