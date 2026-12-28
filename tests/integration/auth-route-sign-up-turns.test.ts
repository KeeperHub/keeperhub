import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockHandlerPost } = vi.hoisted(() => ({ mockHandlerPost: vi.fn() }));

vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("better-auth/next-js", () => ({
  toNextJsHandler: () => ({ GET: vi.fn(), POST: mockHandlerPost }),
}));

import { POST } from "@/app/api/auth/[...all]/route";

it("lets three password sign-ups reach Better Auth at once", async () => {
  const answers: (() => void)[] = [];
  mockHandlerPost.mockImplementation(
    () =>
      new Promise<Response>((resolve) => {
        answers.push(() => resolve(Response.json({ ok: true })));
      })
  );
  const signUps = Array.from({ length: 4 }, () =>
    POST(
      new Request("http://localhost:3000/api/auth/sign-up/email", {
        method: "POST",
      })
    )
  );
  await vi.waitFor(() => expect(answers).toHaveLength(3));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(answers).toHaveLength(3);

  answers[0]();
  await vi.waitFor(() => expect(answers).toHaveLength(4));
  for (const answer of answers) {
    answer();
  }
  const done = await Promise.all(signUps);
  expect(done.map((response) => response.status)).toEqual([200, 200, 200, 200]);
});
