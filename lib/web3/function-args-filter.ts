function toStringArray(arr: unknown[]): string[] {
  const result: string[] = [];
  for (const v of arr) {
    result.push(typeof v === "string" ? v : String(v ?? ""));
  }
  return result;
}

/**
 * Positional argument filters from a function-args config value (a JSON array
 * string, or an array the workflow engine already parsed). Null means no
 * filter: absent, empty, all-empty entries, or not a JSON array.
 */
export function parseFunctionArgsFilter(
  functionArgs: string | unknown[] | undefined
): string[] | null {
  if (functionArgs === undefined || functionArgs === null) {
    return null;
  }

  // Already an array (workflow engine may pass parsed values)
  if (Array.isArray(functionArgs)) {
    const result = toStringArray(functionArgs);
    return result.every((v) => v === "") ? null : result;
  }

  // Empty string means no filter
  if (typeof functionArgs === "string" && functionArgs.trim() === "") {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(functionArgs);
    if (Array.isArray(parsed)) {
      const result = toStringArray(parsed);
      return result.every((v) => v === "") ? null : result;
    }
  } catch {
    // Invalid JSON - skip argument filtering
  }

  return null;
}
