import { CONTROL_PLANE_ROUTES } from "./manifest";
import { HttpMutation, type RouteMatch } from "./types";

export function isMutation(method: string): method is HttpMutation {
  return method in HttpMutation;
}

/**
 * Match one concrete path against one pattern, returning its dynamic segments.
 *
 * A `[...rest]` segment consumes the remainder, so a catch-all matches only
 * when no exact pattern does. Callers rank exact patterns first.
 */
function matchPattern(
  pattern: string,
  segments: readonly string[]
): Record<string, string> | null {
  const patternSegments = pattern.split("/").filter(Boolean);
  const params: Record<string, string> = {};

  for (let i = 0; i < patternSegments.length; i++) {
    const expected = patternSegments[i];
    if (expected.startsWith("[...") && expected.endsWith("]")) {
      params[expected.slice(4, -1)] = segments.slice(i).join("/");
      return params;
    }
    const actual = segments[i];
    if (actual === undefined) {
      return null;
    }
    if (expected.startsWith("[") && expected.endsWith("]")) {
      params[expected.slice(1, -1)] = decodeURIComponent(actual);
      continue;
    }
    if (expected !== actual) {
      return null;
    }
  }

  return patternSegments.length === segments.length ? params : null;
}

/**
 * What policy makes of this request, or null when the method mutates nothing.
 *
 * Returns undefined governance for a path no pattern covers. That is the case
 * `middleware.ts` refuses: an unlisted mutating route is a route nobody
 * classified, and guessing on its behalf is how a gap becomes permanent.
 */
export function matchControlPlaneRoute(
  method: string,
  pathname: string
): RouteMatch | null {
  if (!isMutation(method)) {
    return null;
  }

  const segments = pathname.split("?")[0].split("/").filter(Boolean);
  const patterns = Object.keys(CONTROL_PLANE_ROUTES);
  // Exact patterns win over catch-alls, so `/api/execute/transfer` never
  // resolves through `/api/execute/[...slug]`.
  const ranked = [...patterns].sort(
    (a, b) => Number(a.includes("[...")) - Number(b.includes("[..."))
  );

  for (const pattern of ranked) {
    const params = matchPattern(pattern, segments);
    if (params === null) {
      continue;
    }
    const governance = CONTROL_PLANE_ROUTES[pattern][method];
    if (governance === undefined || governance.kind === "unroutable") {
      continue;
    }
    return { pattern, governance, params };
  }

  return null;
}
