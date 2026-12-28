import { describe, expect, it } from "vitest";
import { withSignUpTurn } from "@/lib/auth/sign-up-gate";

const request = (path: string): Request =>
  new Request(`http://localhost:3000/api/auth${path}`, { method: "POST" });

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

describe("turns for sign-ups", () => {
  it("runs three at once, the rest in order, also after a failure", async () => {
    const started: number[] = [];
    const ends: ((fail?: boolean) => void)[] = [];
    const signUps = Array.from({ length: 5 }, (_, n) =>
      withSignUpTurn(request("/sign-up/email"), () => {
        started.push(n);
        return new Promise<number>((resolve, reject) => {
          ends[n] = (fail) => (fail ? reject(new Error("no")) : resolve(n));
        });
      }).catch(() => "failed")
    );
    await settle();
    expect(started).toEqual([0, 1, 2]);

    // Other requests never wait for one.
    await expect(
      withSignUpTurn(request("/siwe/verify"), async () => "in")
    ).resolves.toBe("in");

    ends[1](true);
    await settle();
    expect(started).toEqual([0, 1, 2, 3]);
    ends[0]();
    await settle();
    expect(started).toEqual([0, 1, 2, 3, 4]);
    for (const n of [2, 3, 4]) {
      ends[n]();
    }
    expect(await Promise.all(signUps)).toEqual([0, "failed", 2, 3, 4]);
  });
});
