// Browser-safe: the editor and the server share this one rule.
const WORKFLOW_KEY_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,127}$/;

export const WORKFLOW_KEY_ERROR_MESSAGE =
  "key must start with a lowercase letter or digit, contain only lowercase letters, digits, '.', '_', '/' and '-', be at most 128 characters, and have no empty, '.' or '..' segment between slashes.";

const DOT_SEGMENTS = new Set(["", ".", ".."]);

export function isValidWorkflowKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    WORKFLOW_KEY_PATTERN.test(value) &&
    !value.split("/").some((segment) => DOT_SEGMENTS.has(segment))
  );
}
