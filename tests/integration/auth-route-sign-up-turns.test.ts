import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockHandlerPost } = vi.hoisted(() => ({ mockHandlerPost: vi.fn() }));

vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("better-auth/next-js", () => ({
  toNextJsHandler: () => ({ GET: vi.fn(), POST: mockHandlerPost }),
}));

import { POST } from "@/app/api/auth/[...all]/route";
import { withSignUpTurn } from "@/lib/auth/sign-up-gate";

it.each([
  ["/sign-up/email", 3],
  ["/siwe/verify", 4],
])("%s: %i of 4 transactions run at once", async (path, atOnce) => {
  const ends: (() => void)[] = [];
  mockHandlerPost.mockImplementation(() =>
    withSignUpTurn(
      () =>
        new Promise<Response>((resolve) => {
          ends.push(() => resolve(Response.json({ ok: true })));
        })
    )
  );
  const answers = Array.from({ length: 4 }, () =>
    POST(
      new Request(`http://localhost:3000/api/auth${path}`, { method: "POST" })
    )
  );
  await vi.waitFor(() => expect(ends).toHaveLength(atOnce));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(ends).toHaveLength(atOnce);

  ends[0]();
  await vi.waitFor(() => expect(ends).toHaveLength(4));
  for (const end of ends) {
    end();
  }
  const done = await Promise.all(answers);
  expect(done.map((response) => response.status)).toEqual([200, 200, 200, 200]);
});
