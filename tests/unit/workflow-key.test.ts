import { describe, expect, it } from "vitest";
import {
  isWorkflowKeyConflict,
  workflowKeyConflictResponse,
} from "@/lib/workflow/key";
import { isValidWorkflowKey } from "@/lib/workflow/key-format";

describe("isValidWorkflowKey", () => {
  it.each(["a", "0", "acme/payments.daily-sweep_v2", "a".repeat(128)])(
    "accepts %s",
    (key) => {
      expect(isValidWorkflowKey(key)).toBe(true);
    }
  );

  it.each([
    "",
    "-a",
    ".a",
    "/a",
    "_a",
    "A",
    "a b",
    "a\nb",
    "a:b",
    "é",
    "a".repeat(129),
    "a//b",
    "a/./b",
    "a/../b",
    "a/",
    "a/.",
    "a/..",
    "a/b/",
    1,
    null,
    undefined,
  ])("rejects %s", (key) => {
    expect(isValidWorkflowKey(key)).toBe(false);
  });
});

describe("isWorkflowKeyConflict", () => {
  const pgError = (constraint: string) =>
    Object.assign(new Error("duplicate"), {
      code: "23505",
      constraint_name: constraint,
    });

  it("matches the key index through a wrapper", () => {
    const wrapped = new Error("query failed", {
      cause: pgError("idx_workflows_org_key"),
    });
    expect(isWorkflowKeyConflict(wrapped)).toBe(true);
  });

  it("matches the node-postgres constraint field", () => {
    const err = Object.assign(new Error("x"), {
      code: "23505",
      constraint: "idx_workflows_org_key",
    });
    expect(isWorkflowKeyConflict(err)).toBe(true);
  });

  it("needs the code and the key index on the same link", () => {
    const wrapped = Object.assign(new Error("wrapper"), {
      constraint_name: "idx_workflows_org_key",
      cause: pgError("idx_workflows_listed_slug"),
    });
    expect(isWorkflowKeyConflict(wrapped)).toBe(false);
  });

  it("ignores other unique violations and other codes", () => {
    expect(isWorkflowKeyConflict(pgError("idx_workflows_listed_slug"))).toBe(
      false
    );
    expect(
      isWorkflowKeyConflict(
        Object.assign(new Error("x"), {
          code: "23503",
          constraint_name: "idx_workflows_org_key",
        })
      )
    ).toBe(false);
    expect(isWorkflowKeyConflict("nope")).toBe(false);
  });
});

describe("workflowKeyConflictResponse", () => {
  it("is a 409 KEY_CONFLICT", async () => {
    const res = workflowKeyConflictResponse();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("KEY_CONFLICT");
  });
});
