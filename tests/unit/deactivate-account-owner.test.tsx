// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ push: vi.fn(), signOut: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push }),
}));
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/components/overlays/overlay-provider", () => ({
  useOverlay: () => ({ closeAll: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { signOut: mocks.signOut },
  useSession: () => ({ data: { user: { twoFactorEnabled: true } } }),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { DeactivateAccountSection } from "@/components/settings/delete-account-section";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();

const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function buttonNamed(name: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name
  );
  if (!found) {
    throw new Error(`no ${name} button`);
  }
  return found;
}

async function typeAndContinue(): Promise<void> {
  act(() => buttonNamed("Deactivate Account").click());
  const input = document.body.querySelector<HTMLInputElement>(
    "#deactivateConfirmation"
  );
  if (!input) {
    throw new Error("no confirmation input");
  }
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    setValue?.call(input, "DEACTIVATE");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    buttonNamed("Continue").click();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<DeactivateAccountSection />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("Deactivate account: an Owner with others in the organization", () => {
  it("stops before the codes and points to the organization's Users page", async () => {
    fetchMock.mockResolvedValue(
      answer(409, {
        error: "You are the Owner of Acme Ops. Transfer ownership first.",
        code: "owner_must_transfer",
        organizations: [{ id: "org-1", name: "Acme Ops" }],
      })
    );

    await typeAndContinue();

    const alert = document.body.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(
      "You are the Owner of Acme Ops. Transfer ownership first."
    );
    const link = alert?.querySelector("a");
    expect(link?.textContent).toBe("Transfer ownership of Acme Ops");
    expect(link?.getAttribute("href")).toBe(
      "/settings/org-1/users?highlight=members"
    );
    expect(buttonNamed("Continue").disabled).toBe(true);
    expect(document.body.textContent).not.toContain("Deactivate account");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("goes on to the codes when the server asks for them", async () => {
    fetchMock.mockResolvedValue(answer(401, { code: "factors_required" }));

    await typeAndContinue();

    expect(document.body.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.querySelector("#deactivateConfirmation")).toBeNull();
    // One call: the codes step does not email a second code.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
