import { describe, expect, it } from "vitest";
import { markSignUp, withSignUpTurn } from "@/lib/auth/sign-up-gate";

const request = (path: string): Request =>
  new Request(`http://localhost:3000/api/auth${path}`, { method: "POST" });

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

const signUp = <T>(work: () => Promise<T>): Promise<T> =>
  markSignUp(request("/sign-up/email"), work);

describe("turns for sign-ups", () => {
  it("runs three at once, the rest in order, also after a failure", async () => {
    const started: number[] = [];
    const ends: ((fail?: boolean) => void)[] = [];
    const signUps = Array.from({ length: 5 }, (_, n) =>
      signUp(() =>
        withSignUpTurn(() => {
          started.push(n);
          return new Promise<number>((resolve, reject) => {
            ends[n] = (fail) => (fail ? reject(new Error("no")) : resolve(n));
          });
        })
      ).catch(() => "failed")
    );
    await settle();
    expect(started).toEqual([0, 1, 2]);

    // The transactions of other requests never wait for one.
    await expect(
      markSignUp(request("/siwe/verify"), () =>
        withSignUpTurn(async () => "in")
      )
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

  it("still runs three at once after others have waited", async () => {
    const burst = async (): Promise<number> => {
      let now = 0;
      let most = 0;
      await Promise.all(
        Array.from({ length: 7 }, () =>
          signUp(() =>
            withSignUpTurn(async () => {
              now += 1;
              most = Math.max(most, now);
              await settle();
              now -= 1;
            })
          )
        )
      );
      return most;
    };
    expect(await burst()).toBe(3);
    expect(await burst()).toBe(3);
  });

  it("holds no turn before or after the transaction", async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A body that never ends, and an email that does not go out.
    const stuck = Array.from({ length: 6 }, (_, n) =>
      signUp(async () => {
        if (n % 2) {
          await slow;
        }
        await withSignUpTurn(async () => undefined);
        await slow;
      })
    );
    await settle();
    await expect(signUp(() => withSignUpTurn(async () => "in"))).resolves.toBe(
      "in"
    );
    release();
    await Promise.all(stuck);
  });
});
