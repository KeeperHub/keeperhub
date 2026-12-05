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

  it("matches a weakened ETag with the same validator", () => {
    expect(ifMatchSatisfied(`W/${etag}`, etag)).toBe(true);
    expect(ifMatchSatisfied(`"x-1", W/${etag}`, etag)).toBe(true);
    expect(ifMatchSatisfied(etag, `W/${etag}`)).toBe(true);
  });

  it("rejects a weakened ETag with a different validator", () => {
    expect(ifMatchSatisfied('W/"abc-2"', etag)).toBe(false);
  });

  it("does not treat a W/ inside the validator as a prefix", () => {
    expect(ifMatchSatisfied('"W/abc-1"', etag)).toBe(false);
  });
});
