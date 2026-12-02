import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import { ifMatchSatisfied } from "@/lib/workflow/preconditions";

describe("ifMatchSatisfied", () => {
  const etag = '"abc-1"';

  it("matches the current ETag", () => {
    expect(ifMatchSatisfied(etag, etag)).toBe(true);
  });

  it("matches any listed ETag and tolerates spaces", () => {
    expect(ifMatchSatisfied(`"x-1" , ${etag}`, etag)).toBe(true);
  });

  it("treats * as any existing workflow", () => {
    expect(ifMatchSatisfied("*", etag)).toBe(true);
  });

  it("rejects a different ETag", () => {
    expect(ifMatchSatisfied('"abc-2"', etag)).toBe(false);
  });

  it("never matches a weak ETag", () => {
    expect(ifMatchSatisfied(`W/${etag}`, etag)).toBe(false);
  });
});
