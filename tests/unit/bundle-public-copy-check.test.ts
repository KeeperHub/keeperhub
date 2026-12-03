import { describe, expect, it } from "vitest";
import type { BundlePublicCopy } from "@/lib/db/schema-extensions";
import {
  copyAnswer,
  PUBLIC_COPY_MISSES_TO_DROP,
  USER_COPY_MISS_AFTER_BLOCKS,
  USER_COPY_MISS_GAP_MS,
  USER_COPY_UNCLEAR_MS,
  USER_COPY_UNSEEN_MAX_MS,
  userCopyExpired,
} from "@/lib/web3/bundles/bundle-history";

const HASH = `0x${"ab".repeat(32)}`;

describe("copyAnswer: what a node's getTransaction says of a public copy", () => {
  it.each([
    ["null", null, false],
    ["the transaction", { hash: HASH }, true],
    [
      "the transaction in other case",
      { hash: HASH.toUpperCase().replace("0X", "0x") },
      true,
    ],
    ["another transaction", { hash: `0x${"cd".repeat(32)}` }, undefined],
    ["an object with no hash", {}, undefined],
    ["a null hash", { hash: null }, undefined],
  ] as const)("reads %s as %s", (_name, answer, expected) => {
    expect(copyAnswer(answer, HASH)).toBe(expected);
  });
});

describe("userCopyExpired", () => {
  const AT = 1_800_000_000_000;
  const copy = (fields: Partial<BundlePublicCopy>): BundlePublicCopy => ({
    hash: HASH,
    kind: "with-bundle",
    at: AT,
    ...fields,
  });

  it("pins the public copy limits", () => {
    expect(USER_COPY_UNCLEAR_MS).toBe(600_000);
    expect(USER_COPY_UNSEEN_MAX_MS).toBe(3_600_000);
    expect(USER_COPY_MISS_GAP_MS).toBe(60_000);
    expect(USER_COPY_MISS_AFTER_BLOCKS).toBe(30);
    expect(PUBLIC_COPY_MISSES_TO_DROP).toBe(3);
  });

  it("expires a user-RPC copy no platform saw: unclear from USER_COPY_UNCLEAR_MS, seen only by the user's RPC from USER_COPY_UNSEEN_MAX_MS", () => {
    // Oracle over every combination of where it was sent, its answer, a platform sighting and its age.
    const ages = [
      0,
      USER_COPY_UNCLEAR_MS - 1,
      USER_COPY_UNCLEAR_MS,
      USER_COPY_UNSEEN_MAX_MS - 1,
      USER_COPY_UNSEEN_MAX_MS,
    ];
    for (const via of [undefined, "user", "platform"] as const) {
      for (const accepted of [undefined, true, false] as const) {
        for (const platformSeen of [undefined, true] as const) {
          for (const age of ages) {
            const limit =
              accepted === true
                ? USER_COPY_UNSEEN_MAX_MS
                : USER_COPY_UNCLEAR_MS;
            const expected =
              via === "user" && platformSeen !== true && age >= limit;
            expect(
              userCopyExpired(
                copy({
                  ...(via && { via }),
                  ...(accepted !== undefined && { accepted }),
                  ...(platformSeen && { platformSeen }),
                }),
                AT + age
              )
            ).toBe(expected);
          }
        }
      }
    }
  });
});
